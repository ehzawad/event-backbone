import { isDeepStrictEqual } from 'node:util';
import { defineEntity, reject, type DecideContext, type DraftOf, type StoredOf } from '../core/index.ts';
import {
  agentPaused,
  conversationCreated,
  conversationEvents,
  memberAdded,
  memberRemoved,
  messageDeleted,
  messagePosted,
  runFinished,
  runStarted,
  stepCompleted,
  stepDiscarded,
  stepRequested,
  toolCalled,
  toolDecided,
  toolFinished,
  toolHeld,
  toolStarted,
  type Role,
} from './events.ts';
import { judge, type LlmAnswer } from './llm/llm.ts';
import type { Toolbox, ToolResult } from './tools.ts';

export interface Member {
  name: string;
  role: Role;
  /** When this person was here, as positions in the stream. `to: null`: still is. */
  spans: { from: number; to: number | null }[];
}

export interface Call {
  runId: string;
  tool: string;
  input: unknown;
  summary: string;
  effect: boolean;
  status: 'open' | 'held' | 'approved' | 'started' | 'unknown';
  /** Why a person has to decide. */
  why: string | null;
  approvedBy: string | null;
}

export interface Run {
  id: string;
  contextFrom: number;
  maxSteps: number;
  step: number;
  /** Position of the latest `agent.step_requested`: the agent has seen everything before it. */
  seen: number;
  /** Calls of the current step whose results the agent is waiting for. */
  waiting: string[];
}

/**
 * Only what is needed to decide the next command. The words are not here: this is read and written back on every
 * event, so it must not grow with the conversation, and it would be another place to delete them from.
 */
export interface ConversationState {
  title: string;
  members: Record<string, Member>;
  agent: { id: string; name: string } | null;
  run: Run | null;
  calls: Record<string, Call>;
  /** Side effects so far and how they ended, newest last. */
  done: string[];
  /** Positions of the newest messages, for choosing how far back the agent looks. */
  recent: number[];
  /** Positions of messages that want an answer from the agent and have not got one yet. */
  asked: number[];
  /** How far the agent had read when its last run ended. */
  read: number;
  withheld: number[];
  runStarts: number[];
  pausedUntil: string | null;
}

export interface AgentProfile {
  id: string;
  name: string;
  model: string;
  effort: 'low' | 'medium' | 'high';
  system: string;
  /** Longest chain of question and tool result. Every run ends, one way or another. */
  maxSteps: number;
  maxRunsPerHour: number;
  /** How many messages back the agent looks. */
  contextMessages: number;
}

export type ConversationEvent = DraftOf<(typeof conversationEvents)[number]>;
type Stored = StoredOf<(typeof conversationEvents)[number]>;

const HOUR = 3_600_000;
const REMEMBER = 20;

export function isMember(state: ConversationState, id: string): boolean {
  return state.members[id]?.spans.at(-1)?.to === null;
}

/** Was this person here when it happened? People who join later do not see what was said before, except operators. */
function wasThere(member: Member | undefined, seq: number): boolean {
  return member?.spans.some((s) => s.from <= seq && (s.to === null || seq <= s.to)) ?? false;
}

/**
 * On whose behalf the agent acts. Nobody, once the customer has left. `evenIfGone` is for what the customer had asked
 * for before leaving and a person has approved since.
 */
export function customerOf(state: ConversationState, evenIfGone = false): { id: string; name: string } | undefined {
  const found = Object.entries(state.members).find(([id, m]) => m.role === 'customer' && (evenIfGone || isMember(state, id)));
  return found && { id: found[0], name: found[1].name };
}

function evolveConversation(state: ConversationState, event: Stored): ConversationState {
  const run = (change: Partial<Run>): ConversationState => ({ ...state, run: state.run && { ...state.run, ...change } });
  const call = (id: string, change: Partial<Call>) => ({ ...state.calls, [id]: { ...state.calls[id]!, ...change } });
  const without = (id: string) => Object.fromEntries(Object.entries(state.calls).filter(([key]) => key !== id));
  const notWaitingFor = (id: string) => state.run && { ...state.run, waiting: state.run.waiting.filter((w) => w !== id) };
  const arrive = (m: { id: string; name: string; role: Role }, from: number): Record<string, Member> => ({
    [m.id]: { name: m.name, role: m.role, spans: [...(state.members[m.id]?.spans ?? []), { from: m.role === 'operator' ? 0 : from, to: null }] },
  });

  switch (event.type) {
    case 'conversation.created':
      return { ...state, title: event.data.title, agent: event.data.agent, members: Object.assign({}, ...event.data.members.map((m) => arrive(m, event.seq))) };
    case 'conversation.member_added':
      return { ...state, members: { ...state.members, ...arrive(event.data, event.seq) } };
    case 'conversation.member_removed': {
      const member = state.members[event.data.id]!;
      return { ...state, members: { ...state.members, [event.data.id]: { ...member, spans: member.spans.map((s) => (s.to === null ? { ...s, to: event.seq } : s)) } } };
    }
    case 'message.posted':
      return { ...state, recent: [...state.recent, event.seq].slice(-100), asked: event.data.asksAgent ? [...state.asked, event.seq].slice(-REMEMBER) : state.asked };
    case 'message.deleted':
      return { ...state, recent: state.recent.filter((seq) => seq !== event.data.seq), asked: state.asked.filter((seq) => seq !== event.data.seq) };

    case 'agent.run_started':
      return {
        ...state,
        run: { id: event.data.runId, contextFrom: event.data.contextFrom, maxSteps: event.data.maxSteps, step: 0, seen: 0, waiting: [] },
        runStarts: [...state.runStarts.filter((at) => at > event.at.getTime() - HOUR), event.at.getTime()],
      };
    case 'agent.step_requested':
      return run({ step: event.data.step, seen: event.seq, waiting: [] });
    case 'agent.step_completed':
    case 'agent.step_discarded':
      return state;
    case 'agent.run_finished': {
      const { outcome } = event.data;
      const seen = state.run!.seen;
      return {
        ...state,
        run: null,
        // Calls that have not begun are off. One that has begun, or that a person is deciding on, has a life of its own.
        calls: Object.fromEntries(Object.entries(state.calls).filter(([, c]) => c.status !== 'open')),
        // An interrupted run has not answered anything. Every other one has dealt with what it had seen.
        asked: outcome === 'interrupted' ? state.asked : state.asked.filter((seq) => seq > seen),
        read: seen,
        withheld: outcome === 'refused' ? [...state.withheld, ...state.recent.filter((seq) => seq > state.read && seq <= seen)].slice(-100) : state.withheld,
      };
    }
    case 'agent.paused':
      return { ...state, pausedUntil: event.data.until };

    case 'tool.called': {
      const { callId, runId, tool, input, summary, effect } = event.data;
      return { ...run({ waiting: [...(state.run?.waiting ?? []), callId] }), calls: { ...state.calls, [callId]: { runId, tool, input, summary, effect, status: 'open', why: null, approvedBy: null } } };
    }
    case 'tool.held':
      return { ...state, calls: call(event.data.callId, { status: 'held', summary: event.data.summary, why: event.data.why }), run: notWaitingFor(event.data.callId) };
    case 'tool.decided':
      return { ...state, calls: event.data.decision === 'approved' ? call(event.data.callId, { status: 'approved', approvedBy: event.data.by }) : without(event.data.callId) };
    case 'tool.started':
      return { ...state, calls: call(event.data.callId, { status: 'started' }) };
    case 'tool.finished': {
      const { callId, outcome, summary } = event.data;
      const { effect, status, summary: before } = state.calls[callId]!;
      // The truth, when it comes after all, takes the place of the doubt.
      const doubt = status === 'unknown' ? state.done.lastIndexOf(`unclear whether it was done: ${before}`) : -1;
      const done = state.done.filter((_, i) => i !== doubt);
      const note = outcome === 'ok' ? `done: ${summary}` : outcome === 'unknown' ? `unclear whether it was done: ${summary}` : undefined;
      return {
        ...state,
        run: notWaitingFor(callId),
        calls: outcome === 'unknown' ? call(callId, { status: 'unknown', summary }) : without(callId),
        done: effect && note ? [...done, note].slice(-REMEMBER) : done,
      };
    }
  }
}

/** Collects the events of one decision, and keeps the state as it will be after each of them. */
class Story {
  readonly events: ConversationEvent[] = [];
  readonly ctx: DecideContext;
  state: ConversationState;

  constructor(state: ConversationState, ctx: DecideContext) {
    this.state = state;
    this.ctx = ctx;
  }

  add(event: ConversationEvent): this {
    this.events.push(event);
    this.state = evolveConversation(this.state, { ...event, seq: this.ctx.seq + this.events.length, at: this.ctx.now } as Stored);
    return this;
  }

  say(author: { kind: 'agent' | 'system'; id: string; name: string }, text: string, run: { id: string; step: number } | null = null): this {
    return this.add(messagePosted({ messageId: this.ctx.newId(`message/${this.events.length}`), author, role: null, text: text.slice(0, 20_000), key: null, run, asksAgent: false, expiresAt: null }));
  }

  note(text: string): this {
    return this.say({ kind: 'system', id: 'system', name: 'System' }, text);
  }
}

export function defineConversation(profile: AgentProfile, toolbox: Toolbox) {
  /** The person behind a command, who has to be here. */
  function person(state: ConversationState, ctx: DecideContext): { id: string } & Member {
    const id = ctx.actor.replace(/^user\//, '');
    if (!isMember(state, id)) reject('not_a_member', 'You are not part of this conversation.', 403);
    return { id, ...state.members[id]! };
  }

  /** Starts a run if a message is waiting for an answer and nobody is working on one. */
  function answerIfAsked(story: Story): Story {
    const { state, ctx } = story;
    const now = ctx.now.getTime();
    if (!state.agent || state.run || state.asked.length === 0) return story;
    if (state.pausedUntil && Date.parse(state.pausedUntil) > now) return story;
    const lastHour = state.runStarts.filter((at) => at > now - HOUR);
    if (lastHour.length >= profile.maxRunsPerHour) {
      return story.add(agentPaused({ until: new Date(lastHour[0]! + HOUR).toISOString() })).note(`${state.agent.name} has answered a lot in the past hour and is taking a break. A person will read this.`);
    }
    const runId = ctx.newId(`run/${story.events.length}`);
    // Also what is still open, or the agent would ask for the same thing again.
    const open = Object.values(state.calls).flatMap((c) => (c.effect && c.status !== 'unknown' ? [`NOT done yet, ${c.status === 'held' ? 'a person has to approve it first' : 'still under way'}: ${c.summary}`] : []));
    return story
      .add({
        fresh: true,
        ...runStarted({
          runId,
          contextFrom: state.recent.at(-profile.contextMessages) ?? state.recent[0] ?? 1,
          model: profile.model,
          effort: profile.effort,
          system: profile.system,
          tools: toolbox.specs,
          maxSteps: profile.maxSteps,
          earlier: [...state.done, ...open],
          withheld: state.withheld,
        }),
      })
      .add(stepRequested({ runId, step: 1 }));
  }

  function finishRun(story: Story, outcome: 'answered' | 'cancelled' | 'interrupted' | 'refused' | 'failed' | 'too_long', detail: string | null = null): Story {
    story.add(runFinished({ runId: story.state.run!.id, outcome, detail }));
    // Something may have been said while the agent was busy with the last step.
    return answerIfAsked(story);
  }

  /** Goes on with the next step once every result of this one is there. */
  function advance(story: Story): Story {
    const { run } = story.state;
    if (!run || run.waiting.length > 0) return story;
    if (run.step < run.maxSteps) return story.add(stepRequested({ runId: run.id, step: run.step + 1 }));
    story.note('This took more steps than expected, so I stopped. A person will take a look.');
    return finishRun(story, 'too_long');
  }

  /**
   * Removes a message. If the agent has read it in this run, the run has to end, because the model would notice that
   * its past has changed. Questions that are still open are then taken up by a new run.
   */
  function remove(state: ConversationState, ctx: DecideContext, message: { messageId: string; seq: number; why: 'deleted' | 'expired' }): ConversationEvent[] {
    const { run } = state;
    const read = run && message.seq >= run.contextFrom && message.seq < run.seen && state.recent.includes(message.seq);
    const story = new Story(state, ctx).add(messageDeleted(message));
    return (read ? finishRun(story, 'interrupted', 'a message it was reading is gone') : story).events;
  }

  return defineEntity({
    name: 'conversation',
    events: conversationEvents,
    initial: (): ConversationState => ({ title: '', members: {}, agent: null, run: null, calls: {}, done: [], recent: [], asked: [], read: 0, withheld: [], runStarts: [], pausedUntil: null }),
    evolve: evolveConversation,

    commands: {
      create(state, input: { title: string; members: { id: string; name: string; role: Role }[]; withAgent: boolean }) {
        if (Object.keys(state.members).length > 0) reject('conversation_exists', 'This conversation already exists.');
        return [conversationCreated({ title: input.title, members: input.members, agent: input.withAgent ? { id: profile.id, name: profile.name } : null })];
      },

      addMember(state, input: { id: string; name: string; role: Role }, ctx) {
        const by = person(state, ctx);
        if (input.role === 'operator' && by.role !== 'operator') reject('not_allowed', 'Only an operator can add an operator.', 403);
        // Whoever comes back as the customer still is the customer: open requests are made in that person's name.
        const role = state.members[input.id]?.role === 'customer' ? 'customer' : input.role;
        return isMember(state, input.id) ? [] : [memberAdded({ ...input, role })];
      },

      removeMember(state, input: { id: string }, ctx) {
        const by = person(state, ctx);
        if (by.id !== input.id && by.role !== 'operator') reject('not_allowed', 'Only an operator can remove somebody else.', 403);
        return isMember(state, input.id) ? [memberRemoved(input)] : [];
      },

      post(state, input: { text: string; key: string; disappearsAfterMs: number | null }, ctx) {
        const { id, name, role } = person(state, ctx);
        // Its tools act for the customer, so it answers the customer, and operators who call it by name. If it answered
        // everybody, a guest could ask for the customer's payments.
        const asksAgent = state.agent !== null && (role === 'customer' || (role === 'operator' && input.text.toLowerCase().includes(`@${state.agent.id}`)));
        const expiresAt = input.disappearsAfterMs === null ? null : new Date(ctx.now.getTime() + input.disappearsAfterMs).toISOString();
        const story = new Story(state, ctx).add(
          messagePosted({ messageId: ctx.newId('message'), author: { kind: 'person', id, name }, role, text: input.text, key: input.key, run: null, asksAgent, expiresAt }),
        );
        return answerIfAsked(story).events;
      },

      /** Something the system wants everybody here to know. */
      notify(state, input: { text: string }, ctx) {
        if (Object.keys(state.members).length === 0) reject('unknown_conversation', 'There is no such conversation.', 404);
        return new Story(state, ctx).note(input.text).events;
      },

      /** `authorId` comes from the log, not from the person asking. */
      deleteMessage(state, input: { messageId: string; seq: number; authorId: string }, ctx) {
        const by = person(state, ctx);
        if (by.id !== input.authorId && by.role !== 'operator') reject('not_allowed', 'You can only delete your own messages.', 403);
        return remove(state, ctx, { messageId: input.messageId, seq: input.seq, why: 'deleted' });
      },

      expireMessage: (state, input: { messageId: string; seq: number }, ctx) => remove(state, ctx, { ...input, why: 'expired' }),

      // --- The agent ---------------------------------------------------------------------------------------------

      /** The model has answered. */
      completeStep(state, input: { runId: string; step: number; answer: LlmAnswer }, ctx) {
        const { runId, step, answer } = input;
        // The run was cancelled in the meantime, or has long moved on.
        if (state.run?.id !== runId || state.run.step !== step) return [];
        const { agent } = state;
        const verdict = judge(answer);
        const story = new Story(state, ctx);
        const discard = (why: string) => story.add(stepDiscarded({ runId, step, why, usage: answer.usage }));

        if (verdict.kind === 'refused') {
          discard('refused').note(`${agent!.name} could not help with that request.`);
          return finishRun(story, 'refused').events;
        }
        if (verdict.kind === 'failed') {
          discard(verdict.why).note('Something went wrong with the answer. Please try again, or wait for a person.');
          return finishRun(story, 'failed', verdict.why).events;
        }

        story.add(stepCompleted({ runId, step, content: answer.content, model: answer.model, usage: answer.usage }));
        if (verdict.text) story.say({ kind: 'agent', ...agent! }, verdict.text, { id: runId, step });
        if (verdict.kind === 'answer') return finishRun(story, 'answered').events;

        for (const [i, use] of verdict.calls.entries()) {
          const callId = ctx.newId(`call/${i}`);
          const tool = toolbox.get(use.name);
          const parsed = tool?.input.safeParse(use.input);
          const input = parsed?.success ? (parsed.data as unknown) : use.input;
          const others = Object.values(story.state.calls).filter((c) => c.effect && c.tool === use.name);
          const problem = !tool
            ? `There is no tool called ${use.name}.`
            : !parsed!.success
              ? `The input does not fit: ${parsed!.error.message}`
              : others.some((c) => c.status !== 'unknown' && isDeepStrictEqual(c.input, input))
                ? 'Exactly this has already been asked for and is not finished yet. Do not ask for it again.'
                : undefined;
          const uncertain = tool?.repeatable === false && others.some((c) => c.status === 'unknown');
          const summary = problem ? use.name : tool!.describe(input);
          story.add(
            toolCalled({
              callId,
              runId,
              step,
              toolUseId: use.id,
              tool: use.name,
              input,
              summary,
              effect: tool?.kind === 'effect',
              ready: !problem && !uncertain,
            }),
          );
          if (problem) story.add(toolFinished({ callId, outcome: 'error', output: problem, summary }));
          else if (uncertain) story.add(toolHeld({ callId, why: 'An earlier attempt may already have gone through.', summary }));
        }
        return advance(story).events;
      },

      /** The model could not be reached, or we have reached our own limit. */
      failStep(state, input: { runId: string; step: number; why: string }, ctx) {
        if (state.run?.id !== input.runId || state.run.step !== input.step) return [];
        const story = new Story(state, ctx).note(`${state.agent!.name} is not available right now. A person will read this.`);
        return finishRun(story, 'failed', input.why).events;
      },

      /** Asked right before an effect. Stop and start stand in one line here, so nothing starts after it was stopped. */
      startTool(state, input: { callId: string }) {
        const call = state.calls[input.callId];
        if (call?.status === 'started') return [];
        const allowed = call?.status === 'approved' || (call?.status === 'open' && state.run?.id === call.runId);
        return allowed ? [toolStarted(input)] : reject('no_longer_wanted', 'This was called off before it began.');
      },

      finishTool(state, input: { callId: string; result: ToolResult | { outcome: 'unknown'; output: string; summary?: string } }, ctx) {
        const { callId, result } = input;
        const call = state.calls[callId];
        if (!call) return [];
        const story = new Story(state, ctx);
        const inRun = state.run?.waiting.includes(callId) ?? false;
        const summary = result.summary ?? call.summary;
        if ('hold' in result && !call.approvedBy) {
          story.add(toolHeld({ callId, why: result.hold, summary }));
          // Only if the run was waiting for this. A late answer must not push it on while the model is still thinking.
          return (inRun ? advance(story) : story).events;
        }
        if ('hold' in result) {
          story.add(toolFinished({ callId, outcome: 'error', output: result.hold, summary }));
        } else {
          story.add(toolFinished({ callId, outcome: result.outcome, output: result.output.slice(0, 20_000), summary }));
        }
        if (inRun) return advance(story).events;
        // Nobody is waiting for this result any more, but people should know what became of it.
        const outcome = 'hold' in result ? 'error' : result.outcome;
        const late = call.status === 'unknown';
        if (outcome === 'ok') story.note(`${late ? 'It did go through after all' : call.approvedBy ? 'Approved and done' : 'Already under way when it was stopped, and done'}: ${summary}.`);
        else if (outcome === 'error') story.note(`${late ? 'It did not go through after all' : 'This did not work'}: ${summary}.`);
        else story.note(`It is not clear whether this went through: ${summary}. A person will check.`);
        return story.events;
      },

      /** An operator approves or denies, or the customer takes the request back. */
      decideTool(state, input: { callId: string; decision: 'approved' | 'denied' | 'withdrawn'; note: string | null }, ctx) {
        const by = person(state, ctx);
        if (by.role !== (input.decision === 'withdrawn' ? 'customer' : 'operator')) reject('not_allowed', input.decision === 'withdrawn' ? 'Only the customer can take this back.' : 'Only an operator can approve or deny this.', 403);
        const call = state.calls[input.callId];
        if (call?.status !== 'held') reject('nothing_to_decide', 'This has already been decided.');
        const story = new Story(state, ctx).add(toolDecided({ callId: input.callId, decision: input.decision, by: by.id, note: input.note }));
        if (input.decision === 'denied') story.note(`${by.name} did not approve this: ${call!.summary}.${input.note ? ` ${input.note}` : ''}`);
        if (input.decision === 'withdrawn') story.note(`${by.name} took this back: ${call!.summary}.`);
        return story.events;
      },

      expireTool(state, input: { callId: string }, ctx) {
        const call = state.calls[input.callId];
        if (call?.status !== 'held') return [];
        return new Story(state, ctx).add(toolDecided({ callId: input.callId, decision: 'expired', by: null, note: null })).note(`Nobody decided in time, so this was not done: ${call.summary}.`).events;
      },

      /** Names the run it means: a "stop" that arrives late must not hit the next one. */
      cancelRun(state, input: { runId: string }, ctx) {
        const by = person(state, ctx);
        if (state.run?.id !== input.runId) return [];
        return finishRun(new Story(state, ctx), 'cancelled', `stopped by ${by.name}`).events;
      },
    },

    live: {
      admits: (state, viewer) => isMember(state, viewer.id),
      /** Everything that is not named here stays hidden. A new kind of event does not leak because somebody forgot it. */
      view(state, event, viewer) {
        const member = state.members[viewer.id];
        if (!wasThere(member, event.seq)) return undefined;
        const operator = member!.role === 'operator';
        // What the agent does with the customer's money is between the customer and the operators.
        if (event.type.startsWith('tool.') && member!.role === 'member') return undefined;
        switch (event.type) {
          case 'conversation.created':
          case 'conversation.member_added':
          case 'conversation.member_removed':
          case 'message.posted':
          case 'message.deleted':
          case 'agent.step_requested':
          case 'agent.paused':
            return event.data;
          case 'agent.run_started':
            return { runId: event.data.runId };
          case 'agent.run_finished':
            return operator ? event.data : { runId: event.data.runId, outcome: event.data.outcome };
          case 'tool.called': {
            const { callId, runId, summary, effect, tool, input } = event.data;
            return operator ? { callId, runId, summary, effect, tool, input } : effect ? { callId, runId, summary, effect } : undefined;
          }
          case 'tool.held':
            return operator ? event.data : { callId: event.data.callId, summary: event.data.summary };
          case 'tool.decided':
            return operator ? event.data : { callId: event.data.callId, decision: event.data.decision };
          case 'tool.started':
            return event.data;
          case 'tool.finished':
            return operator ? event.data : { callId: event.data.callId, outcome: event.data.outcome, summary: event.data.summary };
          default:
            return undefined;
        }
      },
    },
  });
}

export type Conversation = ReturnType<typeof defineConversation>;
