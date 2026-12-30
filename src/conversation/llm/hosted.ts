import Anthropic from '@anthropic-ai/sdk';
import { GiveUp, RetryAfter } from '../../core/index.ts';
import type { Block } from '../events.ts';
import type { Llm, LlmAnswer, LlmRequest } from './llm.ts';

/** Asking again changes nothing about these: the request itself, the key or the account is the problem. */
const HOPELESS = new Set([400, 401, 403, 404, 413, 422]);

/**
 * A real model, over Anthropic's Messages API. We run the loop ourselves, one durable step at a time, because it has to survive
 * restarts and because people approve some of the steps.
 */
export class HostedLlm implements Llm {
  readonly #client: Anthropic;

  /** Without arguments the client finds its credentials in the environment (ANTHROPIC_API_KEY). */
  constructor(client: Anthropic = new Anthropic()) {
    this.#client = client;
  }

  async generate(request: LlmRequest, { signal, onText }: { signal: AbortSignal; onText: (piece: string) => void }): Promise<LlmAnswer> {
    const stream = this.#client.beta.messages.stream(
      {
        model: request.model,
        max_tokens: 64_000,
        thinking: { type: 'adaptive' },
        output_config: { effort: request.effort },
        system: request.system,
        // Inputs arrive as they are written and unchecked; `completeStep` validates them before anything runs.
        tools: request.tools.map((t) => ({ ...t, eager_input_streaming: true })),
        messages: request.messages,
        // Each step repeats everything before it. Cached, that costs a fraction.
        cache_control: { type: 'ephemeral' },
        // If a safety classifier declines, which also happens to harmless requests, another model takes over.
        fallbacks: 'default',
        betas: ['server-side-fallback-2026-07-01'],
      },
      { signal },
    );
    stream.on('text', onText);
    try {
      const message = await stream.finalMessage();
      const { usage } = message;
      return {
        content: message.content as unknown as Block[],
        stopReason: message.stop_reason ?? 'none',
        model: message.model,
        usage: { input: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0), output: usage.output_tokens },
      };
    } catch (error) {
      if (error instanceof Anthropic.RateLimitError) throw new RetryAfter(Number(error.headers?.get('retry-after') ?? 10) * 1_000, 'rate limited');
      if (error instanceof Anthropic.APIError && HOPELESS.has(error.status as number)) throw new GiveUp(`the request was refused: ${error.status} ${error.message}`);
      // Overload, lost connection, tool input that is not JSON: another attempt may well work.
      throw error;
    }
  }
}
