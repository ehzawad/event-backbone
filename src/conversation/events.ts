import { z } from 'zod';
import { defineEvent } from '../core/index.ts';

const role = z.enum(['customer', 'member', 'operator']);
export type Role = z.infer<typeof role>;
const member = z.object({ id: z.string(), name: z.string(), role });

/**
 * An agent that takes part. `hosted`: we call the model whenever it is asked something. `remote`: a session that runs
 * somewhere else, reads along and writes when it wants to. `about` tells the others what it is good for.
 */
const agent = z.object({ id: z.string(), name: z.string(), kind: z.enum(['hosted', 'remote']), about: z.string() });
export type AgentCard = z.infer<typeof agent>;

/** Until there could be several of them, this was the only agent there was. */
const FIRST_AGENT = 'assistant';

export const conversationCreated = defineEvent('conversation.created', z.object({ title: z.string(), members: z.array(member), agents: z.array(agent) }), {
  version: 2,
  upcast: { 1: ({ agent: one, ...data }: { agent: { id: string; name: string } | null }) => ({ ...data, agents: one ? [{ ...one, kind: 'hosted', about: '' }] : [] }) },
});
export const memberAdded = defineEvent('conversation.member_added', member);
export const memberRemoved = defineEvent('conversation.member_removed', z.object({ id: z.string() }));
export const agentAdded = defineEvent('conversation.agent_added', agent);
export const agentRemoved = defineEvent('conversation.agent_removed', z.object({ id: z.string() }));
/** The matter is settled. Nothing more is said here, and nobody is written to because of it. */
export const conversationClosed = defineEvent('conversation.closed', z.object({ by: z.string() }));

export const messagePosted = defineEvent(
  'message.posted',
  z.object({
    messageId: z.string(),
    author: z.object({ kind: z.enum(['person', 'agent', 'system']), id: z.string(), name: z.string() }),
    /** What the author was here at that moment. `null` for agents and the system. */
    role: role.nullable(),
    /** This event is the only place where the words of a message are kept. `null`: they have been removed. */
    text: z.string().max(20_000).nullable(),
    /** The idempotency key the sender chose, by which its app recognises its own message. */
    key: z.string().nullable(),
    /** Set on what a hosted agent says: the run and step it belongs to. */
    run: z.object({ id: z.string(), step: z.number().int() }).nullable(),
    /** Who may hear it, besides its author. `null`: everybody who is here. */
    to: z.array(z.string()).nullable(),
    /** Whom it calls on. An agent reacts to it; a person is told even if they do not follow everything that is said. */
    asks: z.array(z.string()),
    /** Position of the message it answers. */
    replyTo: z.number().int().nullable(),
    /** Answers to choose from. They are words too, and go when the text goes. */
    options: z.array(z.string()).nullable(),
    expiresAt: z.string().nullable(),
  }),
  {
    version: 2,
    upcast: { 1: ({ asksAgent, ...data }: { asksAgent: boolean }) => ({ ...data, to: null, asks: asksAgent ? [FIRST_AGENT] : [], replyTo: null, options: null }) },
    scrub: (data) => ({ ...data, text: null, options: null }),
  },
);
export const messageDeleted = defineEvent('message.deleted', z.object({ messageId: z.string(), seq: z.number().int(), why: z.enum(['deleted', 'expired']) }), {
  scrubs: (data) => data.seq,
});

// --- What agents do ---------------------------------------------------------------------------------------------------

export const toolSpec = z.object({ name: z.string(), description: z.string(), input_schema: z.looseObject({ type: z.literal('object') }) });
export type ToolSpec = z.infer<typeof toolSpec>;

/** Content blocks exactly as the model returned them. They have to go back unchanged. */
const content = z.array(z.looseObject({ type: z.string() }));
export type Block = z.infer<typeof content>[number];

/**
 * Carries everything the run was started with. A deployment that changes the prompt or a tool in the middle of a run
 * must not change it for this run: the model would refuse its own earlier thoughts.
 */
export const runStarted = defineEvent(
  'agent.run_started',
  z.object({
    runId: z.string(),
    agent: z.string(),
    /** Who hears the answer. `null`: everybody. */
    circle: z.array(z.string()).nullable(),
    /** Who else takes part, as the agent is told. `null` in runs from the time when there was only one agent. */
    present: z.array(z.looseObject({ id: z.string() })).nullable(),
    /** The conversation as the agent sees it begins here. */
    contextFrom: z.number().int(),
    model: z.string(),
    effort: z.enum(['low', 'medium', 'high']),
    system: z.string(),
    tools: z.array(toolSpec),
    maxSteps: z.number().int(),
    /** What became of the agent's earlier actions in this conversation, so that a new run does not repeat them. */
    earlier: z.array(z.string()),
    /** Messages that made an earlier run be refused. Showing them again would get every later run refused too. */
    withheld: z.array(z.number().int()),
  }),
  { version: 2, upcast: { 1: (data: object) => ({ ...data, agent: FIRST_AGENT, circle: null, present: null }) } },
);
/** The agent sees every message up to here. */
export const stepRequested = defineEvent('agent.step_requested', z.object({ runId: z.string(), step: z.number().int() }));
const usage = z.object({ input: z.number(), output: z.number() });
export const stepCompleted = defineEvent('agent.step_completed', z.object({ runId: z.string(), step: z.number().int(), content, model: z.string(), usage }));
/** The model answered, but the answer must not be used. Kept because it was paid for. */
export const stepDiscarded = defineEvent('agent.step_discarded', z.object({ runId: z.string(), step: z.number().int(), why: z.string(), usage }));
export const runFinished = defineEvent('agent.run_finished', z.object({ runId: z.string(), outcome: z.enum(['answered', 'cancelled', 'interrupted', 'refused', 'failed', 'too_long']), detail: z.string().nullable() }));

/** This agent has reached its limit for now. People have to answer until then. */
export const agentPaused = defineEvent('agent.paused', z.object({ agent: z.string(), until: z.string() }), {
  version: 2,
  upcast: { 1: (data: object) => ({ ...data, agent: FIRST_AGENT }) },
});

export const toolCalled = defineEvent(
  'tool.called',
  z.object({
    /** Our own id. The model's `toolUseId` only serves to match the result to the question. */
    callId: z.string(),
    runId: z.string(),
    step: z.number().int(),
    toolUseId: z.string(),
    tool: z.string(),
    input: z.unknown(),
    /** One line for people: "Refund €80.00 of Order 1042". */
    summary: z.string(),
    /** Changes something in the world, as opposed to only looking. */
    effect: z.boolean(),
    /** False if it was turned down or put on hold right away. */
    ready: z.boolean(),
  }),
);
/** Put on hold until a person decides. The run goes on without it. `summary` says exactly what would be approved. */
export const toolHeld = defineEvent('tool.held', z.object({ callId: z.string(), why: z.string(), summary: z.string() }));
export const toolDecided = defineEvent('tool.decided', z.object({ callId: z.string(), decision: z.enum(['approved', 'denied', 'withdrawn', 'expired']), by: z.string().nullable(), note: z.string().nullable() }));
/** From here on the effect may have happened. */
export const toolStarted = defineEvent('tool.started', z.object({ callId: z.string() }));
export const toolFinished = defineEvent('tool.finished', z.object({ callId: z.string(), outcome: z.enum(['ok', 'error', 'unknown']), output: z.string(), summary: z.string() }));

export const conversationEvents = [
  conversationCreated,
  memberAdded,
  memberRemoved,
  agentAdded,
  agentRemoved,
  conversationClosed,
  messagePosted,
  messageDeleted,
  runStarted,
  stepRequested,
  stepCompleted,
  stepDiscarded,
  runFinished,
  agentPaused,
  toolCalled,
  toolHeld,
  toolDecided,
  toolStarted,
  toolFinished,
] as const;
