import type Anthropic from '@anthropic-ai/sdk';
import type { Block, ToolSpec } from '../events.ts';

export interface LlmRequest {
  model: string;
  effort: 'low' | 'medium' | 'high';
  system: string;
  tools: ToolSpec[];
  messages: Anthropic.Beta.BetaMessageParam[];
}

export interface LlmAnswer {
  content: Block[];
  stopReason: string;
  model: string;
  usage: { input: number; output: number };
}

export interface Llm {
  /** `onText` gets the visible part of the answer piece by piece while it is being written. */
  generate(request: LlmRequest, options: { signal: AbortSignal; onText: (piece: string) => void }): Promise<LlmAnswer>;
}

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

export type Verdict =
  | { kind: 'answer'; text: string }
  | { kind: 'tools'; text: string; calls: ToolUse[] }
  /** Came to an end properly, without a word. */
  | { kind: 'empty' }
  | { kind: 'refused' }
  | { kind: 'failed'; why: string };

/**
 * What an answer is good for, which depends on why the model stopped. An answer that was cut off can look complete: a
 * tool call that ends in the middle of its input is often still valid JSON, with a smaller amount or no reason. So
 * tools run for exactly one stop reason, and everything that is not known here is a failure.
 */
export function judge(answer: LlmAnswer): Verdict {
  const text = answer.content
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text))
    .join('\n\n')
    .trim();
  const calls = afterFallback(answer.content).filter((b) => b.type === 'tool_use') as unknown as ToolUse[];
  switch (answer.stopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return text ? { kind: 'answer', text } : { kind: 'empty' };
    case 'tool_use':
      return calls.length > 0 ? { kind: 'tools', text, calls } : { kind: 'failed', why: 'asked for tools without naming one' };
    case 'refusal':
      return { kind: 'refused' };
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return text && calls.length === 0 ? { kind: 'answer', text: `${text} […]` } : { kind: 'failed', why: `cut off: ${answer.stopReason}` };
    default:
      return { kind: 'failed', why: `stopped unexpectedly: ${answer.stopReason}` };
  }
}

/**
 * If the first model declined half-way and another one took over, a `fallback` block marks the place. Tool calls before
 * it belong to the model that stopped, and may be cut off.
 */
function afterFallback(content: Block[]): Block[] {
  return content.slice(content.findLastIndex((b) => b.type === 'fallback') + 1);
}

/** An answer as it has to be sent back to the model: unchanged, except for what a model that declined left unfinished. */
export function echo(content: Block[]): Block[] {
  const last = content.findLastIndex((b) => b.type === 'fallback');
  return content.filter((b, i) => i >= last || b.type === 'text' || b.type === 'fallback');
}
