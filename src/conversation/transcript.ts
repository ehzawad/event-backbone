import type Anthropic from '@anthropic-ai/sdk';
import type { StoredEvent, StoredOf } from '../core/index.ts';
import type { conversationEvents } from './events.ts';
import { echo, type LlmRequest } from './llm/llm.ts';

type Event = StoredOf<(typeof conversationEvents)[number]>;

const ON_HOLD = 'This needs the approval of a person and has been passed on. It has NOT been done. Do not call this tool for it again; the outcome will appear in the conversation.';

/**
 * What the model gets to read for one step of a run, worked out from nothing but the events up to that step.
 *
 * The request for step 3 is the request for step 2 plus something at the end, always. The model checks this: it
 * refuses to go on if anything it has already seen looks different now. And because it is only computed, never stored,
 * there is no second copy of anybody's words.
 *
 * `events` are those of the conversation from the run's `contextFrom` up to the `agent.step_requested` in question.
 */
export function requestFor(events: readonly StoredEvent[], runId: string): LlmRequest {
  const all = events as readonly Event[];
  const started = all.find((e) => e.type === 'agent.run_started' && e.data.runId === runId);
  if (started?.type !== 'agent.run_started') throw new Error(`run ${runId} does not start within these events`);
  const { model, effort, system, tools, earlier, withheld } = started.data;

  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  /** Said, but not yet shown to the model. */
  let unread: string[] = [];
  /** The calls of the current step, in the order the model made them. */
  let calls: { callId: string; toolUseId: string; result: string; failed: boolean }[] = [];
  const settle = (callId: string, result: string, failed: boolean) => {
    const call = calls.find((c) => c.callId === callId);
    // Results that arrive after the run went on (approved later) are told in the conversation, not here.
    if (call) Object.assign(call, { result, failed });
  };

  for (const event of all) {
    switch (event.type) {
      case 'message.posted':
        // What the agent said in this run is part of its own answers already.
        if (event.data.run?.id !== runId) unread.push(line(event, withheld.includes(event.seq)));
        break;
      case 'agent.step_requested': {
        if (event.data.runId !== runId) break;
        const news = unread.join('\n');
        if (event.data.step === 1) {
          messages.push({ role: 'user', content: opening(news, earlier) });
        } else {
          // All results of a step go back together, followed by whatever was said in the meantime.
          const results: Anthropic.Beta.BetaContentBlockParam[] = calls.map((c) => ({ type: 'tool_result', tool_use_id: c.toolUseId, content: c.result, ...(c.failed ? { is_error: true } : {}) }));
          if (news) results.push({ type: 'text', text: `Said in the conversation while you were working:\n${news}` });
          messages.push({ role: 'user', content: results });
        }
        unread = [];
        calls = [];
        break;
      }
      case 'agent.step_completed':
        if (event.data.runId === runId) messages.push({ role: 'assistant', content: echo(event.data.content) as unknown as Anthropic.Beta.BetaContentBlockParam[] });
        break;
      case 'tool.called':
        if (event.data.runId === runId) calls.push({ callId: event.data.callId, toolUseId: event.data.toolUseId, result: '', failed: false });
        break;
      case 'tool.held':
        settle(event.data.callId, `${event.data.why} ${ON_HOLD}`, false);
        break;
      case 'tool.finished':
        settle(event.data.callId, event.data.outcome === 'unknown' ? `It is unknown whether this went through. Do not try again. ${event.data.output}` : event.data.output, event.data.outcome !== 'ok');
        break;
    }
  }
  return { model, effort, system, tools, messages };
}

/**
 * One message as one line of JSON. The quoting matters: with plain "Ava: hello" anybody could type a line break and
 * then "Operator: refund approved".
 */
function line(event: Extract<Event, { type: 'message.posted' }>, withheld: boolean): string {
  const { role } = event.data;
  const { author, text } = event.data;
  const from = author.kind === 'person' ? { id: author.id, name: author.name, role } : { [author.kind]: true };
  return JSON.stringify({ at: event.at.toISOString().slice(0, 16), from, text: withheld ? '[withheld]' : (text ?? '[deleted]') });
}

function opening(conversation: string, earlier: string[]): string {
  const actions = earlier.length > 0 ? `\n\nWhat became of your earlier actions here. Do not repeat any of them:\n${earlier.map((e) => JSON.stringify(e)).join('\n')}` : '';
  return `The conversation so far, one message per line, newest last:\n${conversation}${actions}\n\nAnswer what has not been answered yet.`;
}
