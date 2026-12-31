import { defineProjection, defineReactor, defineTask, GiveUp, on, Rejection, timer, type Db } from '../core/index.ts';
import { customerOf, runner, type AgentProfile, type Conversation } from './conversation.ts';
import {
  agentAdded,
  agentRemoved,
  conversationClosed,
  conversationCreated,
  memberAdded,
  memberRemoved,
  messagePosted,
  runFinished,
  stepRequested,
  toolCalled,
  toolDecided,
  toolHeld,
} from './events.ts';
import type { Llm, LlmAnswer } from './llm/llm.ts';
import type { ToolResult } from './tools.ts';
import { requestFor } from './transcript.ts';

export interface AgentLimits {
  /** Calls to the model per day, everybody together. The last line of defence against an expensive mistake. */
  modelCallsPerDay: number;
  /** The same for one customer, so that nobody can use up what is there for all. */
  modelCallsPerPerson: number;
  /** How long a request waits for a person before it is dropped. */
  approvalMs: number;
  /** After how long an agent is told that nobody has answered it. */
  answerMs: number;
}

const id = (stream: string) => stream.slice('conversation/'.length);
const runScope = (runId: string) => `run/${runId}`;

/** Everything that happens around a conversation: the agents' thinking and acting, timers, and the list of chats. */
export function defineConversationWork({ conversation, agents, llm, limits }: { conversation: Conversation; agents: readonly AgentProfile[]; llm: (model: string) => Llm; limits: AgentLimits }) {
  const toolOf = (call: { agent: string; tool: string }) => agents.find((a) => a.id === call.agent)?.tools.get(call.tool);

  const think = defineTask<{ conversationId: string; runId: string; step: number }, LlmAnswer | null>({
    kind: 'agent.think',
    concurrency: 16,
    attempts: 4,
    backoff: { firstMs: 1_000, maxMs: 30_000 },
    timeoutMs: 10 * 60_000,
    // Thinking twice costs money, but does no harm.
    whenLost: 'retry',
    async run({ conversationId, runId, step }, ctx) {
      const stream = conversation.stream(conversationId);
      const state = await ctx.state(conversation, conversationId);
      const run = runner(state, runId)?.run;
      if (run?.step !== step) return null;
      const customer = customerOf(state);
      await countCall(ctx.db, customer ? `customer/${customer.id}` : `conversation/${conversationId}`, limits.modelCallsPerPerson);
      await countCall(ctx.db, 'everybody', limits.modelCallsPerDay);
      const request = requestFor(await ctx.events(stream, run.contextFrom, run.seen), runId);
      // Everybody who follows the conversation gets these, so an answer in private is not shown while it is written.
      const draft = new DraftWriter((data) => run.circle === null && ctx.say({ stream, kind: 'draft', data: { runId, step, ...data } }));
      try {
        return await llm(request.model).generate(request, { signal: ctx.signal, onText: (piece) => draft.write(piece) });
      } finally {
        draft.stop();
      }
    },
    done: ({ conversationId, runId, step }, answer) => (answer ? conversation.cmd(conversationId, 'completeStep', { runId, step, answer }) : undefined),
    failed: ({ conversationId, runId, step }, failure) => conversation.cmd(conversationId, 'failStep', { runId, step, why: failure.message }),
  });

  const act = (kind: string, whenLost: 'retry' | 'report') =>
    defineTask<{ conversationId: string; callId: string }, ToolResult | null>({
      kind,
      concurrency: 16,
      attempts: 5,
      backoff: { firstMs: 500, maxMs: 20_000 },
      timeoutMs: 60_000,
      whenLost,
      async run({ conversationId, callId }, ctx) {
        const state = await ctx.state(conversation, conversationId);
        const call = state.calls[callId];
        if (!call) return null;
        const tool = toolOf(call);
        // Asked for by an earlier version, approved after a deployment. Say so, instead of keeping quiet about it.
        if (!tool) return { outcome: 'error', output: `The tool ${call.tool} does not exist any more.` };
        if (call.effect) {
          try {
            await ctx.execute(conversation.cmd(conversationId, 'startTool', { callId }), 'start');
          } catch (error) {
            if (error instanceof Rejection) return null;
            throw error;
          }
        }
        return tool.run(call.input, {
          callId,
          conversationId,
          customer: customerOf(state, call.approvedBy !== null),
          approvedBy: call.approvedBy,
          db: ctx.db,
          signal: ctx.signal,
          state: ctx.state,
          execute: (command) => ctx.execute(command, 'effect'),
        });
      },
      done: ({ conversationId, callId }, result) => (result ? conversation.cmd(conversationId, 'finishTool', { callId, result }) : undefined),
      failed: ({ conversationId, callId }, failure) =>
        conversation.cmd(conversationId, 'finishTool', { callId, result: { outcome: failure.reason === 'lost' ? 'unknown' : 'error', output: `The tool failed: ${failure.message}` } }),
    });
  const actAgain = act('agent.act', 'retry');
  const actOnce = act('agent.act_once', 'report');

  const agent = defineReactor({
    name: 'agent',
    handlers: [
      on(stepRequested, (e) => [think.with({ conversationId: id(e.stream), ...e.data }, { scope: runScope(e.data.runId) })]),
      on([toolCalled, toolDecided], async (e, ctx) => {
        if (e.type === 'tool.called' ? !e.data.ready : e.data.decision !== 'approved') return [];
        const input = { conversationId: id(e.stream), callId: e.data.callId };
        const call = (await ctx.state(conversation, input.conversationId)).calls[input.callId];
        if (!call) return [];
        const task = toolOf(call)?.repeatable === false ? actOnce : actAgain;
        // Looking things up is part of the run and ends with it. An effect is not: once begun, it has to be heard out.
        return [task.with(input, call.effect ? {} : { scope: runScope(call.runId) })];
      }),
      on(toolHeld, (e) => [timer(conversation.cmd(id(e.stream), 'expireTool', { callId: e.data.callId }), limits.approvalMs)]),
      on(runFinished, (e) => [{ cancel: runScope(e.data.runId) }]),
      on(messagePosted, async (e, ctx) => {
        if (e.data.author.kind !== 'agent' || e.data.to === null || e.data.replyTo !== null) return [];
        const { open } = await ctx.state(conversation, id(e.stream));
        return open[e.seq] ? [timer(conversation.cmd(id(e.stream), 'remind', { seq: e.seq }), limits.answerMs)] : [];
      }),
    ],
  });

  const disappearing = defineReactor({
    name: 'disappearing',
    handlers: [
      on(messagePosted, (e) =>
        e.data.expiresAt ? [timer(conversation.cmd(id(e.stream), 'expireMessage', { messageId: e.data.messageId, seq: e.seq }), Math.max(0, Date.parse(e.data.expiresAt) - e.at.getTime()))] : [],
      ),
    ],
  });

  /**
   * Who is in which conversation, newest first. The words of the last message are not copied, only where they stand.
   * Agents are listed as `agent/<id>`: a person somewhere else may have the same id.
   */
  const inbox = defineProjection({
    name: 'inbox',
    revision: 3,
    tables: ['inbox', 'inbox_members'],
    handlers: [
      on(conversationCreated, async (e, { db }) => {
        await db.query('insert into inbox (conversation_id, title, last_seq, last_at) values ($1, $2, $3, $4)', [id(e.stream), e.data.title, e.seq, e.at]);
        for (const m of e.data.members) await join(db, id(e.stream), m.id, m.role);
        for (const a of e.data.agents) await join(db, id(e.stream), `agent/${a.id}`, 'agent');
      }),
      on(memberAdded, (e, { db }) => join(db, id(e.stream), e.data.id, e.data.role)),
      on(agentAdded, (e, { db }) => join(db, id(e.stream), `agent/${e.data.id}`, 'agent')),
      on([memberRemoved, agentRemoved], async (e, { db }) => {
        await db.query('delete from inbox_members where conversation_id = $1 and user_id = $2', [id(e.stream), e.type === 'conversation.agent_removed' ? `agent/${e.data.id}` : e.data.id]);
      }),
      on(conversationClosed, async (e, { db }) => {
        await db.query('update inbox set closed = true where conversation_id = $1', [id(e.stream)]);
        // An agent that runs elsewhere may still be waiting for an answer here.
        await db.query(`update inbox_members set last_seq = $2, last_at = $3 where conversation_id = $1 and role = 'agent' and user_id <> $4`, [id(e.stream), e.seq, e.at, `agent/${e.data.by}`]);
      }),
      on(messagePosted, async (e, { db }) => {
        const { to, author } = e.data;
        if (to === null) await db.query('update inbox set last_seq = $2, last_at = $3 where conversation_id = $1', [id(e.stream), e.seq, e.at]);
        // Said in private: news only for those who may hear it.
        else await db.query('update inbox_members set last_seq = $2, last_at = $3 where conversation_id = $1 and user_id = any ($4)', [id(e.stream), e.seq, e.at, [...to, author.id].flatMap((x) => [x, `agent/${x}`])]);
      }),
    ],
  });

  return {
    tasks: [think, actAgain, actOnce],
    consumers: [agent, disappearing, inbox],
    migrations: [
      { name: 'conversation/001', sql: SQL },
      { name: 'conversation/002', sql: SQL_2 },
    ],
  };
}

async function join(db: Db, conversationId: string, userId: string, role: string): Promise<void> {
  await db.query('insert into inbox_members (conversation_id, user_id, role) values ($1, $2, $3) on conflict (conversation_id, user_id) do update set role = excluded.role', [conversationId, userId, role]);
}

/** Counts before calling, so that attempts that crash or get lost are counted as well: they are paid for too. */
async function countCall(db: Db, who: string, limit: number): Promise<void> {
  const { rows } = await db.query<{ calls: number }>('insert into model_calls (day, who, calls) values (current_date, $1, 1) on conflict (day, who) do update set calls = model_calls.calls + 1 returning calls', [who]);
  if (rows[0]!.calls > limit) throw new GiveUp(`the daily limit of ${limit} model calls for ${who} is reached`);
}

/**
 * Shows an answer while it is being written, a few times a second. Each update starts where the one before the last
 * ended, so every piece is sent at least twice: one lost update leaves no hole.
 */
class DraftWriter {
  readonly #send: (data: { from: number; text: string }) => void;
  #text = '';
  #mark = 0;
  #sent = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(send: (data: { from: number; text: string }) => void) {
    this.#send = send;
  }

  write(piece: string): void {
    this.#text += piece;
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.#send({ from: this.#mark, text: this.#text.slice(this.#mark) });
      if (this.#text.length - this.#mark > 1_500) this.#mark = this.#sent;
      this.#sent = this.#text.length;
    }, 60);
  }

  stop(): void {
    clearTimeout(this.#timer);
  }
}

const SQL = `
create table inbox (
  conversation_id text        primary key,
  title           text        not null,
  last_seq        bigint      not null,
  last_at         timestamptz not null
);
create table inbox_members (
  conversation_id text not null,
  user_id         text not null,
  role            text not null,
  primary key (conversation_id, user_id)
);
create index inbox_members_user on inbox_members (user_id);

-- How far each person has read. Not events: only the latest value matters, and nobody needs the history of it.
create table read_positions (
  conversation_id text   not null,
  user_id         text   not null,
  seq             bigint not null,
  primary key (conversation_id, user_id)
);

create table model_calls (
  day   date not null,
  who   text not null,
  calls int  not null,
  primary key (day, who)
);
`;

/** Several agents, private messages, and conversations that come to an end. */
const SQL_2 = `
alter table inbox         add column closed   boolean     not null default false;
alter table inbox_members add column last_seq bigint      not null default 0;
alter table inbox_members add column last_at  timestamptz not null default '-infinity';
`;
