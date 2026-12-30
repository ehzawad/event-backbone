import { z } from 'zod';
import { defineEvent } from '../core/index.ts';

const role = z.enum(['customer', 'member', 'operator']);
export type Role = z.infer<typeof role>;
const member = z.object({ id: z.string(), name: z.string(), role });

export const conversationCreated = defineEvent('conversation.created', z.object({ title: z.string(), members: z.array(member).min(1), agent: z.object({ id: z.string(), name: z.string() }).nullable() }));
export const memberAdded = defineEvent('conversation.member_added', member);
export const memberRemoved = defineEvent('conversation.member_removed', z.object({ id: z.string() }));

export const messagePosted = defineEvent(
  'message.posted',
  z.object({
    messageId: z.string(),
    author: z.object({ kind: z.enum(['person', 'agent', 'system']), id: z.string(), name: z.string() }),
    /** What the author was here at that moment. `null` for the agent and the system. */
    role: role.nullable(),
    /** This event is the only place where the words of a message are kept. `null`: they have been removed. */
    text: z.string().max(20_000).nullable(),
    /** The idempotency key the sender chose, by which its app recognises its own message. */
    key: z.string().nullable(),
    /** Set on what the agent says: the run and step it belongs to. */
    run: z.object({ id: z.string(), step: z.number().int() }).nullable(),
    asksAgent: z.boolean(),
    expiresAt: z.string().nullable(),
  }),
  { scrub: (data) => ({ ...data, text: null }) },
);
export const messageDeleted = defineEvent('message.deleted', z.object({ messageId: z.string(), seq: z.number().int(), why: z.enum(['deleted', 'expired']) }), {
  scrubs: (data) => data.seq,
});

// --- What the agent does -------------------------------------------------------------------------------------------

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
);
/** The agent sees every message up to here. */
export const stepRequested = defineEvent('agent.step_requested', z.object({ runId: z.string(), step: z.number().int() }));
const usage = z.object({ input: z.number(), output: z.number() });
export const stepCompleted = defineEvent('agent.step_completed', z.object({ runId: z.string(), step: z.number().int(), content, model: z.string(), usage }));
/** The model answered, but the answer must not be used. Kept because it was paid for. */
export const stepDiscarded = defineEvent('agent.step_discarded', z.object({ runId: z.string(), step: z.number().int(), why: z.string(), usage }));
export const runFinished = defineEvent('agent.run_finished', z.object({ runId: z.string(), outcome: z.enum(['answered', 'cancelled', 'interrupted', 'refused', 'failed', 'too_long']), detail: z.string().nullable() }));

/** The agent has reached its limit for now. People have to answer until then. */
export const agentPaused = defineEvent('agent.paused', z.object({ until: z.string() }));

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
