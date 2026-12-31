import { isDeepStrictEqual } from 'node:util';
import { defineEntity, reject, type DecideContext, type DraftOf, type StoredOf } from '../core/index.ts';
import {
  agentAdded,
  agentPaused,
  agentRemoved,
  conversationClosed,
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
  type AgentCard,
  type Role,
} from './events.ts';
import { judge, type LlmAnswer, type ToolUse } from './llm/llm.ts';
import { sendMessage } from './send-message.ts';
import type { Toolbox, ToolResult } from './tools.ts';

/** When somebody was here, as positions in the stream. `to: null`: still is. */
type Span = { from: number; to: number | null };

/** Who hears something. `null`: everybody. */
export type Circle = string[] | null;

export interface Member {
  name: string;
  role: Role;
  spans: Span[];
}

/** Something an agent was asked and has not answered yet. */
export interface Question {
  seq: number;
  /** Who is to hear the answer. */
  circle: Circle;
  /** Asked by a guest, for whom the agent does not use the customer's tools. */
  guest: boolean;
}

export interface Run {
  id: string;
  /** For whom it is. A run answers one circle at a time, so that nothing said in private slips into an open answer. */
  circle: Circle;
  contextFrom: number;
  maxSteps: number;
  step: number;
  /** Position of the latest `agent.step_requested`: the agent has seen everything before it. */
  seen: number;
  /** Calls of the current step whose results the agent is waiting for. */
  waiting: string[];
  /** It has written to somebody already, so it may end without another word. */
  spoke: boolean;
}

/** An agent's place in the conversation. Each has a memory of its own, and each works on one thing at a time. */
export interface Seat {
  name: string;
  kind: AgentCard['kind'];
  about: string;
  spans: Span[];
  run: Run | null;
  asked: Question[];
  /** How far it had read when its last run ended. */
  read: number;
  withheld: number[];
  runStarts: number[];
  pausedUntil: string | null;
  /** When it called on people during the past hour. */
  calls: number[];
}

export interface Call {
  agent: string;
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

/**
 * Only what is needed to decide the next command. The words are not here: this is read and written back on every
 * event, so it must not grow with the conversation, and it would be another place to delete them from.
 */
export interface ConversationState {
  title: string;
  closed: boolean;
  members: Record<string, Member>;
  agents: Record<string, Seat>;
  calls: Record<string, Call>;
  /** Side effects so far and how they ended, newest last. */
  done: { by: string; what: string }[];
  /** Positions of the newest messages, for choosing how far back an agent looks. */
  recent: number[];
  /**
   * What hosted agents have asked others, by position: whom, and for whom they wanted to know. When the answer comes,
   * it is passed on to those, and not back to whoever gave it. Otherwise two agents would thank each other for ever
   * while the customer waits.
   */
  open: Record<string, { by: string; of: string[]; circle: Circle; told: boolean }>;
  /** How often agents have called on each other since a person last said something. */
  chatter: number;
}

export interface AgentProfile {
  id: string;
  name: string;
  /** What it is good for, as the other agents are told. */
  about: string;
  model: string;
  effort: 'low' | 'medium' | 'high';
  system: string;
  tools: Toolbox;
  /** May it write to others by itself, besides answering whoever has asked it? */
  writes: boolean;
  /** Longest chain of question and tool result. Every run ends, one way or another. */
  maxSteps: number;
  maxRunsPerHour: number;
  /** How many messages back the agent looks. */
  contextMessages: number;
}

/** A message that is being answered, as it stands in the log. Looked up by the caller, not claimed by the sender. */
export interface Quoted {
  seq: number;
  author: string;
  to: Circle;
  asks: string[];
}

export type ConversationEvent = DraftOf<(typeof conversationEvents)[number]>;
type Stored = StoredOf<(typeof conversationEvents)[number]>;
type Message = Extract<Stored, { type: 'message.posted' }>['data'];

const HOUR = 3_600_000;
const REMEMBER = 20;
/** Two agents that keep answering each other never notice by themselves. After this many times, a person has to look. */
export const MAX_CHATTER = 20;
/** Where only sessions talk that run elsewhere. Each has somebody of its own who watches it, and handing over work takes some to and fro. */
export const MAX_CHATTER_REMOTE = 200;
/** Calls on people per agent and hour. A session that has gone mad must not empty its thoughts onto everybody. */
export const MAX_CALLS = 30;

const isHere = (someone: { spans: Span[] } | undefined): boolean => someone?.spans.at(-1)?.to === null;

export function isMember(state: ConversationState, id: string): boolean {
  return isHere(state.members[id]);
}

/** People and agents who take part right now. */
export function present(state: ConversationState): string[] {
  return [...Object.entries(state.members), ...Object.entries(state.agents)].flatMap(([id, s]) => (isHere(s) ? [id] : []));
}

/** Was this person or agent here when it happened? Those who join later do not see what was said before, except operators. */
export function wasThere(someone: { spans: Span[] } | undefined, seq: number): boolean {
  return someone?.spans.some((s) => s.from <= seq && (s.to === null || seq <= s.to)) ?? false;
}

/** May this person or agent hear the message? */
export function hears(message: Pick<Message, 'to' | 'author'>, id: string): boolean {
  return message.to === null || message.to.includes(id) || message.author.id === id;
}

/**
 * On whose behalf the agents act. Nobody, once the customer has left. `evenIfGone` is for what the customer had asked
 * for before leaving and a person has approved since.
 */
export function customerOf(state: ConversationState, evenIfGone = false): { id: string; name: string } | undefined {
  const found = Object.entries(state.members).find(([id, m]) => m.role === 'customer' && (evenIfGone || isMember(state, id)));
  return found && { id: found[0], name: found[1].name };
}

/** The agent that is working on this run. */
export function runner(state: ConversationState, runId: string): { id: string; seat: Seat; run: Run } | undefined {
  for (const [id, seat] of Object.entries(state.agents)) if (seat.run?.id === runId) return { id, seat, run: seat.run };
  return undefined;
}

const operators = (state: ConversationState): string[] => Object.keys(state.members).filter((id) => state.members[id]!.role === 'operator' && isMember(state, id));
const people = (state: ConversationState): string[] => Object.keys(state.members).filter((id) => isMember(state, id));
/**
 * Whom "everyone" calls on. Operators are part of every conversation and only read along. Where there are no other
 * people, it is the other agents who are meant, and only if there is nobody else at all, the operators.
 */
export const called = (state: ConversationState, by: string): string[] => {
  const here = present(state).filter((id) => id !== by);
  const others = here.filter((id) => state.members[id] && state.members[id].role !== 'operator');
  if (others.length > 0) return others;
  const agents = here.filter((id) => state.agents[id]);
  return agents.length > 0 ? agents : here;
};
const sameCircle = (a: Circle, b: Circle): boolean => (a === null || b === null ? a === b : a.length === b.length && a.every((id) => b.includes(id)));

/** Who is to hear what the agent `id` makes of this message. */
function circleFor(state: ConversationState, message: Message, id: string): Circle {
  if (message.to === null) return null;
  const mine = Object.entries(state.open).filter(([, q]) => q.by === id);
  const question = mine.find(([seq]) => Number(seq) === message.replyTo) ?? mine.findLast(([, q]) => q.of.includes(message.author.id));
  if (question) return question[1].circle;
  return [...new Set([message.author.id, ...message.to])].filter((other) => other !== id);
}

const EMPTY: Omit<Seat, 'name' | 'kind' | 'about' | 'spans'> = { run: null, asked: [], read: 0, withheld: [], runStarts: [], pausedUntil: null, calls: [] };

function evolveConversation(state: ConversationState, event: Stored): ConversationState {
  const seats = (id: string | undefined, change: (seat: Seat) => Partial<Seat>) => (id && state.agents[id] ? { ...state.agents, [id]: { ...state.agents[id], ...change(state.agents[id]) } } : state.agents);
  const runs = (runId: string, change: (run: Run) => Partial<Run>) => seats(runner(state, runId)?.id, (seat) => ({ run: { ...seat.run!, ...change(seat.run!) } }));
  const call = (id: string, change: Partial<Call>) => ({ ...state.calls, [id]: { ...state.calls[id]!, ...change } });
  const without = (id: string) => Object.fromEntries(Object.entries(state.calls).filter(([key]) => key !== id));
  const notWaitingFor = (callId: string) => {
    const id = Object.keys(state.agents).find((a) => state.agents[a]!.run?.waiting.includes(callId));
    return seats(id, (seat) => ({ run: { ...seat.run!, waiting: seat.run!.waiting.filter((w) => w !== callId) } }));
  };
  const arrive = (m: { id: string; name: string; role: Role }, from: number): Record<string, Member> => ({
    [m.id]: { name: m.name, role: m.role, spans: [...(state.members[m.id]?.spans ?? []), { from: m.role === 'operator' ? 0 : from, to: null }] },
  });
  const sit = (a: AgentCard, from: number): Record<string, Seat> => ({
    [a.id]: { ...EMPTY, ...state.agents[a.id], name: a.name, kind: a.kind, about: a.about, spans: [...(state.agents[a.id]?.spans ?? []), { from, to: null }] },
  });
  const leave = <T extends { spans: Span[] }>(someone: T, seq: number): T => ({ ...someone, spans: someone.spans.map((s) => (s.to === null ? { ...s, to: seq } : s)) });

  switch (event.type) {
    case 'conversation.created':
      return {
        ...state,
        title: event.data.title,
        members: Object.assign({}, ...event.data.members.map((m) => arrive(m, event.seq))) as Record<string, Member>,
        agents: Object.assign({}, ...event.data.agents.map((a) => sit(a, event.seq))) as Record<string, Seat>,
      };
    case 'conversation.member_added':
      return { ...state, members: { ...state.members, ...arrive(event.data, event.seq) } };
    case 'conversation.member_removed':
      return { ...state, members: { ...state.members, [event.data.id]: leave(state.members[event.data.id]!, event.seq) } };
    case 'conversation.agent_added':
      return { ...state, agents: { ...state.agents, ...sit(event.data, event.seq) } };
    case 'conversation.agent_removed':
      return { ...state, agents: seats(event.data.id, (seat) => ({ ...leave(seat, event.seq), asked: [] })) };
    case 'conversation.closed':
      return { ...state, closed: true };

    case 'message.posted':
      return hear(state, event);
    case 'message.deleted': {
      const gone = event.data.seq;
      return {
        ...state,
        recent: state.recent.filter((seq) => seq !== gone),
        agents: Object.fromEntries(Object.entries(state.agents).map(([id, seat]) => [id, seat.asked.some((q) => q.seq === gone) ? { ...seat, asked: seat.asked.filter((q) => q.seq !== gone) } : seat])),
      };
    }

    case 'agent.run_started': {
      const { runId, agent, circle, contextFrom, maxSteps } = event.data;
      const at = event.at.getTime();
      return { ...state, agents: seats(agent, (seat) => ({ run: { id: runId, circle, contextFrom, maxSteps, step: 0, seen: 0, waiting: [], spoke: false }, runStarts: [...seat.runStarts.filter((t) => t > at - HOUR), at] })) };
    }
    case 'agent.step_requested':
      return { ...state, agents: runs(event.data.runId, () => ({ step: event.data.step, seen: event.seq, waiting: [] })) };
    case 'agent.step_completed':
    case 'agent.step_discarded':
      return state;
    case 'agent.run_finished': {
      const { runId, outcome } = event.data;
      const at = runner(state, runId);
      if (!at) return state;
      const { circle, seen } = at.run;
      return {
        ...state,
        agents: seats(at.id, (seat) => ({
          run: null,
          // An interrupted run has not answered anything. Every other one has dealt with what it had seen from its circle.
          asked: outcome === 'interrupted' ? seat.asked : seat.asked.filter((q) => q.seq > seen || !sameCircle(q.circle, circle)),
          read: seen,
          withheld: outcome === 'refused' ? [...seat.withheld, ...state.recent.filter((seq) => seq > seat.read && seq <= seen)].slice(-100) : seat.withheld,
        })),
        // Calls that have not begun are off. One that has begun, or that a person is deciding on, has a life of its own.
        calls: Object.fromEntries(Object.entries(state.calls).filter(([, c]) => c.runId !== runId || c.status !== 'open')),
      };
    }
    case 'agent.paused':
      return { ...state, agents: seats(event.data.agent, () => ({ pausedUntil: event.data.until })) };

    case 'tool.called': {
      const { callId, runId, tool, input, summary, effect } = event.data;
      return {
        ...state,
        agents: runs(runId, (run) => ({ waiting: [...run.waiting, callId] })),
        calls: { ...state.calls, [callId]: { agent: runner(state, runId)?.id ?? '', runId, tool, input, summary, effect, status: 'open', why: null, approvedBy: null } },
      };
    }
    case 'tool.held':
      return { ...state, calls: call(event.data.callId, { status: 'held', summary: event.data.summary, why: event.data.why }), agents: notWaitingFor(event.data.callId) };
    case 'tool.decided':
      return { ...state, calls: event.data.decision === 'approved' ? call(event.data.callId, { status: 'approved', approvedBy: event.data.by }) : without(event.data.callId) };
    case 'tool.started':
      return { ...state, calls: call(event.data.callId, { status: 'started' }) };
    case 'tool.finished': {
      const { callId, outcome, summary } = event.data;
      const { agent, effect, status, summary: before } = state.calls[callId]!;
      // The truth, when it comes after all, takes the place of the doubt.
      const doubt = status === 'unknown' ? state.done.findLastIndex((d) => d.what === `unclear whether it was done: ${before}`) : -1;
      const done = state.done.filter((_, i) => i !== doubt);
      const what = outcome === 'ok' ? `done: ${summary}` : outcome === 'unknown' ? `unclear whether it was done: ${summary}` : undefined;
      return {
        ...state,
        agents: notWaitingFor(callId),
        calls: outcome === 'unknown' ? call(callId, { status: 'unknown', summary }) : without(callId),
        done: effect && what ? [...done, { by: agent, what }].slice(-REMEMBER) : done,
      };
    }
  }
}

/** What a message changes: who has been asked, which questions are answered, and whether agents are talking among themselves. */
function hear(state: ConversationState, { data, seq, at }: Extract<Stored, { type: 'message.posted' }>): ConversationState {
  const { author, asks, to, replyTo } = data;
  const agents = { ...state.agents };
  for (const id of asks) {
    const seat = agents[id];
    if (seat && isHere(seat)) agents[id] = { ...seat, asked: [...seat.asked, { seq, circle: circleFor(state, data, id), guest: data.role === 'member' }].slice(-REMEMBER) };
  }

  const open = { ...state.open };
  for (const [position, q] of Object.entries(open)) {
    const about = Number(position) === replyTo;
    if (author.kind === 'system') {
      if (about) open[position] = { ...q, told: true };
    } else if (q.of.includes(author.id) && (about || asks.includes(q.by) || (author.kind === 'person' && hears(data, q.by)))) {
      const left = q.of.filter((id) => id !== author.id);
      if (left.length > 0) open[position] = { ...q, of: left };
      else delete open[position];
    }
  }

  const seat = author.kind === 'agent' ? agents[author.id] : undefined;
  if (seat) {
    const called = asks.some((id) => state.members[id]);
    agents[author.id] = {
      ...seat,
      run: seat.run && data.run?.id === seat.run.id && asks.length > 0 ? { ...seat.run, spoke: true } : seat.run,
      calls: called ? [...seat.calls.filter((t) => t > at.getTime() - HOUR), at.getTime()].slice(-MAX_CALLS) : seat.calls,
    };
    if (seat.kind === 'hosted' && to !== null && asks.length > 0 && replyTo === null) {
      open[seq] = { by: author.id, of: asks, circle: seat.run?.circle ?? null, told: false };
      for (const oldest of Object.keys(open).slice(0, -REMEMBER)) delete open[oldest];
    }
  }

  return {
    ...state,
    agents,
    open,
    recent: [...state.recent, seq].slice(-100),
    chatter: author.kind === 'person' ? 0 : author.kind === 'agent' && asks.some((id) => state.agents[id]) ? state.chatter + 1 : state.chatter,
  };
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

  say(author: { kind: 'agent' | 'system'; id: string; name: string }, text: string, more: Partial<Pick<Message, 'run' | 'to' | 'asks' | 'replyTo' | 'options'>> = {}): this {
    return this.add(messagePosted({ messageId: this.ctx.newId(`message/${this.events.length}`), author, role: null, text: text.slice(0, 20_000), key: null, run: null, to: null, asks: [], replyTo: null, options: null, expiresAt: null, ...more }));
  }

  note(text: string, more: Partial<Pick<Message, 'to' | 'asks' | 'replyTo'>> = {}): this {
    return this.say({ kind: 'system', id: 'system', name: 'System' }, text, more);
  }
}

export function defineConversation(profiles: readonly AgentProfile[]) {
  const hosted = new Map(profiles.map((p) => [p.id, p]));

  /** The person behind a command, who has to be here. */
  function person(state: ConversationState, ctx: DecideContext): { id: string } & Member {
    const id = ctx.actor.replace(/^user\//, '');
    if (!ctx.actor.startsWith('user/') || !isMember(state, id)) reject('not_a_member', 'You are not part of this conversation.', 403);
    return { id, ...state.members[id]! };
  }

  /** The session behind a command, which has to be here too. */
  function session(state: ConversationState, ctx: DecideContext): { id: string } & Seat {
    const id = ctx.actor.replace(/^agent\//, '');
    if (!ctx.actor.startsWith('agent/') || !isHere(state.agents[id])) reject('not_a_member', 'You are not part of this conversation.', 403);
    return { id, ...state.agents[id]! };
  }

  /** Somebody who may bring others in: an operator, or an agent. */
  function host(state: ConversationState, ctx: DecideContext): { id: string; operator: boolean } {
    if (ctx.actor.startsWith('agent/')) return { id: session(state, ctx).id, operator: true };
    const by = person(state, ctx);
    return { id: by.id, operator: by.role === 'operator' };
  }

  const stillOpen = (state: ConversationState) => state.closed && reject('closed', 'This conversation is closed.');

  /** Turns wishes into ids of people and agents who are here. */
  function audience(state: ConversationState, wanted: Circle, self: string): Circle {
    if (wanted === null) return null;
    const here = present(state);
    const to = [...new Set(wanted)].filter((id) => id !== self);
    const missing = to.filter((id) => !here.includes(id));
    if (missing.length > 0) reject('unknown_recipient', `Not part of this conversation: ${missing.join(', ')}. Here are: ${here.filter((id) => id !== self).join(', ') || 'nobody else'}.`, 422);
    return to.length > 0 ? to : reject('unknown_recipient', 'Say who should hear this.', 422);
  }

  /**
   * Whom a person's message calls on. Hosted agents act for the customer, so they answer the customer and operators.
   * A guest only gets through to one that has asked them something: otherwise any guest could have the customer's
   * payments read out.
   */
  function calledOn(state: ConversationState, by: { id: string } & Member, text: string, to: Circle, quoted: Quoted | null): string[] {
    const invited = (id: string) => quoted?.author === id && quoted.asks.includes(by.id);
    const may = (id: string) => by.role !== 'member' || state.agents[id]?.kind !== 'hosted' || invited(id);
    const asks = present(state).filter((id) => id !== by.id && may(id) && (to?.includes(id) || quoted?.author === id || mentions(text, id)) && (to === null || to.includes(id)));
    if (by.role === 'customer' && to === null && asks.length === 0) {
      const front = Object.entries(state.agents).find(([, a]) => a.kind === 'hosted' && isHere(a));
      if (front) asks.push(front[0]);
    }
    return asks;
  }

  const chatterLimit = (state: ConversationState) => (Object.values(state.agents).some((a) => a.kind === 'hosted') ? MAX_CHATTER : MAX_CHATTER_REMOTE);

  /** Why an agent may not call on these people and agents right now. */
  function limit(state: ConversationState, id: string, asks: string[], now: Date): { code: string; message: string } | undefined {
    if (state.chatter >= chatterLimit(state) && asks.some((other) => state.agents[other])) {
      return { code: 'agents_paused', message: `Not sent: agents have called on each other ${chatterLimit(state)} times here without a person saying anything. Wait until a person writes. If there is good reason to go on, ask the person you work for before you open another conversation.` };
    }
    const lastHour = state.agents[id]!.calls.filter((t) => t > now.getTime() - HOUR);
    if (lastHour.length >= MAX_CALLS && asks.some((other) => state.members[other])) {
      return { code: 'too_many_messages', message: `Not sent: you have written to people ${MAX_CALLS} times in this conversation within an hour. Collect what you have to say, and say it later in one message.` };
    }
    return undefined;
  }

  /** Has an agent say something of its own accord, and tells people when the agents have been among themselves for too long. */
  function speak(story: Story, id: string, text: string, more: { to: Circle; asks: string[]; replyTo: number | null; options: string[] | null; run?: { id: string; step: number } }): Story {
    story.say({ kind: 'agent', id, name: story.state.agents[id]!.name }, text, more);
    return overheard(story, more.asks);
  }

  function overheard(story: Story, asks: string[]): Story {
    if (story.state.chatter !== chatterLimit(story.state) || !asks.some((id) => story.state.agents[id])) return story;
    const some = operators(story.state);
    return story.note(`The agents have now called on each other ${chatterLimit(story.state)} times without a person saying anything. They stop here until somebody writes something.`, { asks: some.length > 0 ? some : people(story.state) });
  }

  /** Starts a run for every hosted agent that has been asked something and is not working on anything. */
  function answerIfAsked(story: Story): Story {
    for (const id of Object.keys(story.state.agents)) startRun(story, id);
    return story;
  }

  function startRun(story: Story, id: string): void {
    const { state, ctx } = story;
    const seat = state.agents[id]!;
    const now = ctx.now.getTime();
    if (state.closed || seat.kind !== 'hosted' || !isHere(seat) || seat.run || seat.asked.length === 0) return;
    const profile = hosted.get(id);
    if (!profile) {
      story.add(agentRemoved({ id })).note(`${seat.name} is not available any more. A person will read this.`, { asks: operators(state) });
      return;
    }
    if (seat.pausedUntil && Date.parse(seat.pausedUntil) > now) return;
    const lastHour = seat.runStarts.filter((at) => at > now - HOUR);
    if (lastHour.length >= profile.maxRunsPerHour) {
      story.add(agentPaused({ agent: id, until: new Date(lastHour[0]! + HOUR).toISOString() })).note(`${seat.name} has answered a lot in the past hour and is taking a break. A person will read this.`);
      return;
    }
    const { circle } = seat.asked[0]!;
    const guestsOnly = seat.asked.every((q) => q.guest || !sameCircle(q.circle, circle));
    const runId = ctx.newId(`run/${story.events.length}`);
    // Also what is still open, or somebody would ask for the same thing again.
    const pending = Object.values(state.calls).flatMap((c) => (c.effect && c.status !== 'unknown' ? [{ by: c.agent, what: `NOT done yet, ${c.status === 'held' ? 'a person has to approve it first' : 'still under way'}: ${c.summary}` }] : []));
    story
      .add({
        fresh: true,
        ...runStarted({
          runId,
          agent: id,
          circle,
          present: [
            ...people(state).map((p) => ({ id: p, name: state.members[p]!.name, role: state.members[p]!.role })),
            ...Object.entries(state.agents).flatMap(([a, s]) => (a !== id && isHere(s) ? [{ id: a, name: s.name, role: 'agent', about: s.about }] : [])),
          ],
          contextFrom: Math.max(state.recent.at(-profile.contextMessages) ?? state.recent[0] ?? 1, seat.spans.at(-1)!.from),
          model: profile.model,
          effort: profile.effort,
          system: profile.system,
          tools: [...(guestsOnly ? [] : profile.tools.specs), ...(profile.writes ? [sendMessage.spec] : [])],
          maxSteps: profile.maxSteps,
          earlier: [...state.done, ...pending].map((d) => (d.by === id ? d.what : `${d.what} (by ${d.by})`)),
          withheld: seat.withheld,
        }),
      })
      .add(stepRequested({ runId, step: 1 }));
  }

  function finishRun(story: Story, runId: string, outcome: 'answered' | 'cancelled' | 'interrupted' | 'refused' | 'failed' | 'too_long', detail: string | null = null): Story {
    story.add(runFinished({ runId, outcome, detail }));
    // Something may have been said while the agent was busy with the last step.
    return answerIfAsked(story);
  }

  /** The latest question that this run is there to answer. */
  const answers = ({ seat, run }: { seat: Seat; run: Run }) => seat.asked.findLast((q) => q.seq <= run.seen && sameCircle(q.circle, run.circle))?.seq ?? null;

  /** Bad news about a run, for those it was working for. Another agent among them is asked again: it has to know, too. */
  function excuse(story: Story, runId: string, text: string): Story {
    const at = runner(story.state, runId)!;
    return at.run.circle === null ? story.note(text) : story.note(text, { to: at.run.circle, asks: at.run.circle, replyTo: answers(at) });
  }

  /** Goes on with the next step once every result of this one is there. */
  function advance(story: Story, runId: string): Story {
    const at = runner(story.state, runId);
    if (!at || at.run.waiting.length > 0) return story;
    if (at.run.step < at.run.maxSteps) return story.add(stepRequested({ runId, step: at.run.step + 1 }));
    return finishRun(excuse(story, runId, 'This took more steps than expected, so I stopped. A person will take a look.'), runId, 'too_long');
  }

  /**
   * Removes a message. If an agent has read it in its present run, that run has to end, because the model would notice
   * that its past has changed. Questions that are still open are then taken up by a new run.
   */
  function remove(state: ConversationState, ctx: DecideContext, message: { messageId: string; seq: number; why: 'deleted' | 'expired' }): ConversationEvent[] {
    const affected = Object.values(state.agents).flatMap(({ run }) => (run && message.seq >= run.contextFrom && message.seq < run.seen && state.recent.includes(message.seq) ? [run.id] : []));
    const story = new Story(state, ctx).add(messageDeleted(message));
    for (const runId of affected) finishRun(story, runId, 'interrupted', 'a message it was reading is gone');
    return story.events;
  }

  /** An agent writes to others in the middle of its work. That happens in here, so there is nothing to wait for. */
  function write(story: Story, runId: string, callId: string, use: ToolUse): void {
    const { id, run } = runner(story.state, runId)!;
    const wish = sendMessage.read(use.input, present(story.state).filter((other) => other !== id));
    const asks = wish.ok ? (wish.to ?? called(story.state, id)) : [];
    const problem = wish.ok ? limit(story.state, id, asks, story.ctx.now)?.message : wish.problem;
    const summary = problem || !wish.ok ? 'Write a message' : `Write to ${wish.to?.join(', ') ?? 'everybody'}`;
    story.add(toolCalled({ callId, runId, step: run.step, toolUseId: use.id, tool: use.name, input: use.input, summary, effect: false, ready: false }));
    if (wish.ok && !problem) speak(story, id, wish.text, { to: wish.to, asks, replyTo: null, options: wish.options, run: { id: runId, step: run.step } });
    story.add(toolFinished({ callId, outcome: problem ? 'error' : 'ok', output: problem ?? 'Sent. If an answer comes, you will be asked again then. Do not wait for it.', summary }));
  }

  return defineEntity({
    name: 'conversation',
    revision: 2,
    events: conversationEvents,
    initial: (): ConversationState => ({ title: '', closed: false, members: {}, agents: {}, calls: {}, done: [], recent: [], open: {}, chatter: 0 }),
    evolve: evolveConversation,

    commands: {
      create(state, input: { title: string; members: { id: string; name: string; role: Role }[]; agents: AgentCard[] }) {
        if (Object.keys(state.members).length > 0 || Object.keys(state.agents).length > 0) reject('conversation_exists', 'This conversation already exists.');
        const ids = [...input.members, ...input.agents].map((x) => x.id);
        if (new Set(ids).size !== ids.length) reject('taken', 'Two of those who take part have the same id.', 422);
        return [conversationCreated(input)];
      },

      addMember(state, input: { id: string; name: string; role: Role }, ctx) {
        const by = host(state, ctx);
        stillOpen(state);
        if (input.role === 'operator' && !by.operator) reject('not_allowed', 'Only an operator can add an operator.', 403);
        if (state.agents[input.id]) reject('taken', 'An agent has this id here.');
        // Whoever comes back as the customer still is the customer: open requests are made in that person's name.
        const role = state.members[input.id]?.role === 'customer' ? 'customer' : input.role;
        return isMember(state, input.id) ? [] : [memberAdded({ ...input, role })];
      },

      removeMember(state, input: { id: string }, ctx) {
        const by = person(state, ctx);
        if (by.id !== input.id && by.role !== 'operator') reject('not_allowed', 'Only an operator can remove somebody else.', 403);
        return isMember(state, input.id) ? [memberRemoved(input)] : [];
      },

      addAgent(state, input: AgentCard, ctx) {
        const by = host(state, ctx);
        stillOpen(state);
        if (!by.operator) reject('not_allowed', 'Only an operator or another agent can bring an agent in.', 403);
        if (state.members[input.id]) reject('taken', 'A person has this id here.');
        return isHere(state.agents[input.id]) ? [] : [agentAdded(input)];
      },

      removeAgent(state, input: { id: string }, ctx) {
        const by = host(state, ctx);
        if (!by.operator) reject('not_allowed', 'Only an operator can send an agent away.', 403);
        const seat = state.agents[input.id];
        if (!isHere(seat)) return [];
        const story = new Story(state, ctx).add(agentRemoved(input));
        return seat!.run ? finishRun(story, seat!.run.id, 'cancelled', `sent away by ${by.id}`).events : story.events;
      },

      /** The matter is settled. What is still under way outside is heard out, but nobody starts anything new. */
      close(state, _input: undefined, ctx) {
        const by = host(state, ctx);
        if (!by.operator) reject('not_allowed', 'Only an operator or an agent can close a conversation.', 403);
        if (state.closed) return [];
        const story = new Story(state, ctx).add(conversationClosed({ by: by.id }));
        for (const { run } of Object.values(state.agents)) if (run) finishRun(story, run.id, 'cancelled', 'the conversation was closed');
        return story.events;
      },

      /**
       * `to` left out: like the message it answers, so that what was said in private stays there. `quoted` comes from
       * the log, not from the person.
       */
      post(state, input: { text: string; key: string; disappearsAfterMs: number | null; to?: Circle; quoted?: Quoted | null }, ctx) {
        const by = person(state, ctx);
        stillOpen(state);
        const quoted = input.quoted ?? null;
        const wanted = input.to === undefined && quoted?.to ? [quoted.author, ...quoted.to].filter((id) => present(state).includes(id)) : (input.to ?? null);
        const to = audience(state, wanted, by.id);
        const expiresAt = input.disappearsAfterMs === null ? null : new Date(ctx.now.getTime() + input.disappearsAfterMs).toISOString();
        const story = new Story(state, ctx).add(
          messagePosted({
            messageId: ctx.newId('message'),
            author: { kind: 'person', id: by.id, name: by.name },
            role: by.role,
            text: input.text,
            key: input.key,
            run: null,
            to,
            asks: calledOn(state, by, input.text, to, quoted),
            replyTo: quoted?.seq ?? null,
            options: null,
            expiresAt,
          }),
        );
        return answerIfAsked(story).events;
      },

      /**
       * A remote session says something. To everybody: all people are written to, the other agents only read it. To
       * some: exactly those are asked.
       */
      agentSay(state, input: { text: string; to: Circle; options: string[] | null; quoted: Quoted | null }, ctx) {
        const by = session(state, ctx);
        stillOpen(state);
        const to = audience(state, input.to, by.id);
        const asks = to ?? called(state, by.id);
        const no = limit(state, by.id, asks, ctx.now);
        if (no) reject(no.code, no.message, 429);
        return answerIfAsked(speak(new Story(state, ctx), by.id, input.text, { to, asks, replyTo: input.quoted?.seq ?? null, options: input.options })).events;
      },

      /** Something the system wants people here to know. */
      notify(state, input: { text: string }, ctx) {
        if (Object.keys(state.members).length === 0 && Object.keys(state.agents).length === 0) reject('unknown_conversation', 'There is no such conversation.', 404);
        return new Story(state, ctx).note(input.text).events;
      },

      /** Asked by a timer. A hosted agent has no clock of its own, and would never notice that nobody answers. */
      remind(state, input: { seq: number }, ctx) {
        const question = state.open[input.seq];
        if (!question || question.told || state.closed || !isHere(state.agents[question.by])) return [];
        return answerIfAsked(new Story(state, ctx).note(`No answer yet from: ${question.of.join(', ')}.`, { to: [question.by], asks: [question.by], replyTo: input.seq })).events;
      },

      /** `authorId` comes from the log, not from the person asking. */
      deleteMessage(state, input: { messageId: string; seq: number; authorId: string }, ctx) {
        const by = person(state, ctx);
        if (by.id !== input.authorId && by.role !== 'operator') reject('not_allowed', 'You can only delete your own messages.', 403);
        return remove(state, ctx, { messageId: input.messageId, seq: input.seq, why: 'deleted' });
      },

      expireMessage: (state, input: { messageId: string; seq: number }, ctx) => remove(state, ctx, { ...input, why: 'expired' }),

      // --- Hosted agents at work -----------------------------------------------------------------------------------

      /** The model has answered. */
      completeStep(state, input: { runId: string; step: number; answer: LlmAnswer }, ctx) {
        const { runId, step, answer } = input;
        const at = runner(state, runId);
        // The run was cancelled in the meantime, or has long moved on.
        if (!at || at.run.step !== step) return [];
        const { id, seat, run } = at;
        const verdict = judge(answer);
        const story = new Story(state, ctx);
        const discard = (why: string) => story.add(stepDiscarded({ runId, step, why, usage: answer.usage }));

        if (verdict.kind === 'refused') {
          discard('refused');
          return finishRun(excuse(story, runId, `${seat.name} could not help with that request.`), runId, 'refused').events;
        }
        // Whoever has just written to others may have nothing left to say to the one who asked.
        const silent = verdict.kind === 'empty' && run.spoke;
        if (verdict.kind === 'failed' || (verdict.kind === 'empty' && !silent)) {
          const why = verdict.kind === 'failed' ? verdict.why : 'the answer was empty';
          discard(why);
          return finishRun(excuse(story, runId, 'Something went wrong with the answer. Please try again, or wait for a person.'), runId, 'failed', why).events;
        }

        story.add(stepCompleted({ runId, step, content: answer.content, model: answer.model, usage: answer.usage }));
        if (verdict.kind !== 'empty' && verdict.text) {
          // Only the last word of a run is an answer, and calls on those who asked. What it says along the way would start
          // the other agent too early.
          const asked = verdict.kind === 'answer' ? run.circle : null;
          const asks = asked?.filter((other) => !state.agents[other] || state.chatter < chatterLimit(state)) ?? [];
          story.say({ kind: 'agent', id, name: seat.name }, verdict.text, { run: { id: runId, step }, to: run.circle, asks, replyTo: asked && answers(at) });
          overheard(story, asks);
        }
        if (verdict.kind !== 'tools') return finishRun(story, runId, 'answered').events;

        for (const [i, use] of verdict.calls.entries()) {
          const callId = ctx.newId(`call/${i}`);
          const profile = hosted.get(id);
          if (use.name === sendMessage.spec.name && profile?.writes) {
            write(story, runId, callId, use);
            continue;
          }
          const tool = profile?.tools.get(use.name);
          const parsed = tool?.input.safeParse(use.input);
          const args = parsed?.success ? (parsed.data as unknown) : use.input;
          const others = Object.values(story.state.calls).filter((c) => c.effect && c.tool === use.name);
          const problem = !tool
            ? `There is no tool called ${use.name}.`
            : !parsed!.success
              ? `The input does not fit: ${parsed!.error.message}`
              : others.some((c) => c.status !== 'unknown' && isDeepStrictEqual(c.input, args))
                ? 'Exactly this has already been asked for and is not finished yet. Do not ask for it again.'
                : undefined;
          const uncertain = tool?.repeatable === false && others.some((c) => c.status === 'unknown');
          const summary = problem ? use.name : tool!.describe(args);
          story.add(
            toolCalled({
              callId,
              runId,
              step,
              toolUseId: use.id,
              tool: use.name,
              input: args,
              summary,
              effect: tool?.kind === 'effect',
              ready: !problem && !uncertain,
            }),
          );
          if (problem) story.add(toolFinished({ callId, outcome: 'error', output: problem, summary }));
          else if (uncertain) story.add(toolHeld({ callId, why: 'An earlier attempt may already have gone through.', summary }));
        }
        return answerIfAsked(advance(story, runId)).events;
      },

      /** The model could not be reached, or we have reached our own limit. */
      failStep(state, input: { runId: string; step: number; why: string }, ctx) {
        const at = runner(state, input.runId);
        if (!at || at.run.step !== input.step) return [];
        return finishRun(excuse(new Story(state, ctx), input.runId, `${at.seat.name} is not available right now. A person will read this.`), input.runId, 'failed', input.why).events;
      },

      /** Asked right before an effect. Stop and start stand in one line here, so nothing starts after it was stopped. */
      startTool(state, input: { callId: string }) {
        const call = state.calls[input.callId];
        if (call?.status === 'started') return [];
        const allowed = call?.status === 'approved' || (call?.status === 'open' && runner(state, call.runId) !== undefined);
        return allowed ? [toolStarted(input)] : reject('no_longer_wanted', 'This was called off before it began.');
      },

      finishTool(state, input: { callId: string; result: ToolResult | { outcome: 'unknown'; output: string; summary?: string } }, ctx) {
        const { callId, result } = input;
        const call = state.calls[callId];
        if (!call) return [];
        const story = new Story(state, ctx);
        const inRun = runner(state, call.runId)?.run.waiting.includes(callId) ?? false;
        const summary = result.summary ?? call.summary;
        if ('hold' in result && !call.approvedBy) {
          story.add(toolHeld({ callId, why: result.hold, summary }));
          // Only if the run was waiting for this. A late answer must not push it on while the model is still thinking.
          return (inRun ? advance(story, call.runId) : story).events;
        }
        if ('hold' in result) {
          story.add(toolFinished({ callId, outcome: 'error', output: result.hold, summary }));
        } else {
          story.add(toolFinished({ callId, outcome: result.outcome, output: result.output.slice(0, 20_000), summary }));
        }
        if (inRun) return advance(story, call.runId).events;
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
        if (!runner(state, input.runId)) return [];
        return finishRun(new Story(state, ctx), input.runId, 'cancelled', `stopped by ${by.name}`).events;
      },
    },

    live: {
      admits: (state, viewer) => isMember(state, viewer.id),
      /** Everything that is not named here stays hidden. A new kind of event does not leak because somebody forgot it. */
      view(state, event, viewer) {
        const member = state.members[viewer.id];
        if (!wasThere(member, event.seq)) return undefined;
        const operator = member!.role === 'operator';
        // What agents do with the customer's money is between the customer and the operators.
        if (event.type.startsWith('tool.') && member!.role === 'member') return undefined;
        const inCircle = (circle: Circle) => circle === null || operator || circle.includes(viewer.id);
        switch (event.type) {
          case 'conversation.created':
          case 'conversation.member_added':
          case 'conversation.member_removed':
          case 'conversation.agent_added':
          case 'conversation.agent_removed':
          case 'conversation.closed':
          case 'message.deleted':
          case 'agent.paused':
            return event.data;
          // Operators also read what agents say to each other. Somebody has to be able to.
          case 'message.posted':
            return operator || hears(event.data, viewer.id) ? event.data : undefined;
          case 'agent.run_started':
            return inCircle(event.data.circle) ? { runId: event.data.runId, agent: event.data.agent } : undefined;
          case 'agent.step_requested':
            return inCircle(runner(state, event.data.runId)?.run.circle ?? null) ? event.data : undefined;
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

/** "@kim" anywhere in the text, but not "mail@kim" and not "@kimberly". */
function mentions(text: string, id: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}_@.-])@${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'iu').test(text);
}

export type Conversation = ReturnType<typeof defineConversation>;
