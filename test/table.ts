import assert from 'node:assert/strict';
import { z } from 'zod';
import { defineConversation, type AgentProfile, type Circle, type ConversationState, type Quoted } from '../src/conversation/conversation.ts';
import type { Block } from '../src/conversation/events.ts';
import type { LlmAnswer } from '../src/conversation/llm/llm.ts';
import { defineTool, Toolbox } from '../src/conversation/tools.ts';
import { requestFor } from '../src/conversation/transcript.ts';
import { derivedId, type DecideContext, type Draft, type Rejection, type StoredEvent } from '../src/core/index.ts';

const nothing = async () => ({ outcome: 'ok', output: '' }) as const;
export const toolbox = new Toolbox([
  defineTool({ name: 'look', description: '', input: z.object({}), kind: 'look', repeatable: true, describe: () => 'Look', run: nothing }),
  defineTool({ name: 'refund', description: '', input: z.object({ amount: z.number() }), kind: 'effect', repeatable: true, describe: (i) => `Refund ${i.amount}`, run: nothing }),
  defineTool({ name: 'mail', description: '', input: z.object({}), kind: 'effect', repeatable: false, describe: () => 'Mail', run: nothing }),
]);
export const profile: AgentProfile = { id: 'assistant', name: 'Assistant', about: 'For customers', model: 'test', effort: 'low', system: 'Be nice.', tools: toolbox, writes: true, maxSteps: 4, maxRunsPerHour: 1_000, contextMessages: 40 };
export const billing: AgentProfile = { ...profile, id: 'billing', name: 'Billing', about: 'Knows about money' };
export const card = (id: string, kind: 'hosted' | 'remote' = 'hosted') => ({ id, name: id[0]!.toUpperCase() + id.slice(1), kind, about: `The ${id}` });

/** A conversation without a database: commands in, events out. */
export class Table {
  readonly entity;
  state: ConversationState;
  log: StoredEvent[] = [];
  clock = Date.UTC(2026, 0, 1);

  constructor(overrides: Partial<AgentProfile> = {}, agents = [card('assistant')], guests: string[] = []) {
    this.entity = defineConversation([{ ...profile, ...overrides }, billing]);
    this.state = this.entity.initial();
    const members = [{ id: 'ava', name: 'Ava', role: 'customer' }, { id: 'omar', name: 'Omar', role: 'operator' }, ...guests.map((id) => ({ id, name: id, role: 'member' }))];
    this.do('user/ava', 'create', { title: 'Help', agents, members });
  }

  /** What the assistant is working on. */
  get run() {
    return this.state.agents.assistant?.run ?? null;
  }
  get asked() {
    return this.state.agents.assistant!.asked.map((q) => q.seq);
  }

  do(actor: string, command: string, input: unknown): StoredEvent[] {
    this.clock += 1_000;
    const seq = this.log.length;
    const ctx: DecideContext = { entityId: 'c', now: new Date(this.clock), actor, seq, newId: (label) => derivedId(seq, label) };
    const decide = (this.entity.commands as unknown as Record<string, (s: ConversationState, i: unknown, c: DecideContext) => Draft[]>)[command]!;
    const events = decide(structuredClone(this.state), input, ctx).map((d, i) => ({ ...d, data: JSON.parse(JSON.stringify(d.data)) as unknown, seq: seq + i + 1, at: new Date(this.clock), stream: 'conversation/c' }) as StoredEvent);
    for (const e of events) this.state = this.entity.evolve(this.state, e as never);
    this.log.push(...events);
    // What the log does with an event that `scrubs` another one: the words are gone from the past.
    for (const e of events) if (e.type === 'message.deleted') Object.assign(this.log[(e.data as { seq: number }).seq - 1]!.data as object, { text: null });
    return events;
  }

  say = (text: string, who = 'ava') => this.do(`user/${who}`, 'post', { text, key: String(this.log.length), disappearsAfterMs: null });
  answer = (answer: Partial<LlmAnswer>) => this.do('agent/assistant', 'completeStep', { runId: this.run?.id ?? 'none', step: this.run?.step ?? 0, answer: { stopReason: 'end_turn', content: [], model: 'test', usage: { input: 1, output: 1 }, ...answer } });
  reply = (text: string) => this.answer({ content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text }] });
  call = (...uses: [name: string, input: unknown][]) => this.answer({ stopReason: 'tool_use', content: uses.map(([name, input], i) => ({ type: 'tool_use', id: `toolu_${this.log.length}_${i}`, name, input })) });
  finish = (callId: string, result: unknown) => this.do('agent/assistant', 'finishTool', { callId, result });
  open = () => Object.entries(this.state.calls);
  types = () => this.log.map((e) => e.type);
  last = (type: string) => this.log.findLast((e) => e.type === type)?.data as never;
  request = (agent = 'assistant') => {
    const run = this.state.agents[agent]!.run!;
    return requestFor(this.log.filter((e) => e.seq >= run.contextFrom && e.seq <= run.seen), run.id);
  };
  /** What a message looks like to somebody who answers it. */
  quote = (seq: number): Quoted => {
    const { author, to, asks } = this.log[seq - 1]!.data as { author: { id: string }; to: Circle; asks: string[] };
    return { seq, author: author.id, to, asks };
  };
  /** An agent's model answers. */
  think = (agent: string, answer: Partial<LlmAnswer>) => {
    const run = this.state.agents[agent]!.run!;
    return this.do(`agent/${agent}`, 'completeStep', { runId: run.id, step: run.step, answer: { stopReason: 'end_turn', content: [], model: 'test', usage: { input: 1, output: 1 }, ...answer } });
  };
  says = (agent: string, text: string) => this.think(agent, { content: [{ type: 'text', text }] });
  writes = (agent: string, to: string[], text: string, more: object = {}) => this.think(agent, { stopReason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${this.log.length}`, name: 'send_message', input: { to, text, ...more } }] });
  /** A session that runs elsewhere speaks. */
  remote = (id: string, to: Circle, text: string, quoted: Quoted | null = null, options: string[] | null = null) => this.do(`agent/${id}`, 'agentSay', { text, to, options, quoted });
  posts = (id: string, text: string, more: { to?: Circle; quoted?: Quoted | null } = {}) => this.do(`user/${id}`, 'post', { text, key: String(this.log.length), disappearsAfterMs: null, ...more });
  messages = () => this.log.filter((e) => e.type === 'message.posted').map((e) => ({ seq: e.seq, ...(e.data as { author: { kind: string; id: string }; text: string; to: Circle; asks: string[]; replyTo: number | null; run: { id: string } | null; role: string | null }) }));
  lastMessage = () => this.messages().at(-1)!;
}

export const refused = (work: () => unknown, code: string) => assert.throws(work, (e: Rejection) => e.code === code);

/** The rules of the Messages API for a list of messages. */
export function assertValid(messages: { role: string; content?: unknown }[]): void {
  assert.equal(messages[0]!.role, 'user');
  for (const [i, m] of messages.entries()) {
    assert.equal(m.role, i % 2 === 0 ? 'user' : 'assistant');
    assert.ok((m.content as { length: number }).length > 0, 'no empty turns');
    if (m.role !== 'assistant') continue;
    const asked = (m.content as Block[]).filter((b) => b.type === 'tool_use').map((b) => b.id);
    const given = (messages[i + 1]!.content as unknown as Block[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    assert.deepEqual(given, asked, 'each call has its result, in order, in the very next message');
  }
}
