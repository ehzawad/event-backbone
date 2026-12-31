import { z } from 'zod';
import type { ToolSpec } from './events.ts';
import type { Circle } from './conversation.ts';

/** Longest list of answers, and longest answer. What fits on a button. */
export const MAX_OPTIONS = 10;
export const MAX_OPTION = 24;

/** Answers to choose from: short, and all different. */
export const options = z
  .array(z.string().trim().min(1).max(MAX_OPTION))
  .min(1)
  .max(MAX_OPTIONS)
  .refine((all) => new Set(all.map((o) => o.toLowerCase())).size === all.length, 'must all be different');

const input = z.object({
  to: z.array(z.string()).min(1).describe('Ids of those who should get it, as listed under "Taking part". ["everyone"] for all people; operators and the other agents then only read along.'),
  text: z.string().trim().min(1).max(8_000).describe('What to say. The other side knows nothing but what it has been told, so give it everything it needs.'),
  options: options.optional().describe('Answers to choose from, if a tap on a button is enough. Up to 10, each up to 24 characters.'),
});

/**
 * The one tool every agent can have without anybody writing code for it: talking to somebody else. It is dealt with
 * inside the conversation, because saying something in here is not an effect on the world outside.
 */
export const sendMessage = {
  spec: {
    name: 'send_message',
    description:
      'Writes to people or to other agents who take part in this conversation. Your normal answer already goes to whoever asked you; use this to reach somebody else: to ask a colleague, to pass work on to another agent, or to tell everybody something. It returns at once. If somebody answers, you will be asked again and can then go on; if nobody does, you will be told.',
    input_schema: (({ $schema: _, ...schema }) => ({ ...schema, type: 'object' as const, additionalProperties: false }))(z.toJSONSchema(input, { io: 'input' })),
  } satisfies ToolSpec,

  /** `here`: who can be written to. */
  read(raw: unknown, here: readonly string[]): { ok: true; to: Circle; text: string; options: string[] | null } | { ok: false; problem: string } {
    const parsed = input.safeParse(raw);
    if (!parsed.success) return { ok: false, problem: `The input does not fit: ${parsed.error.message}` };
    const { text, options: choices = null } = parsed.data;
    if (parsed.data.to.includes('everyone')) return { ok: true, to: null, text, options: choices };
    const to = [...new Set(parsed.data.to)];
    const missing = to.filter((id) => !here.includes(id));
    return missing.length > 0 ? { ok: false, problem: `Not sent. Not part of this conversation: ${missing.join(', ')}. Here are: ${here.join(', ') || 'nobody else'}.` } : { ok: true, to, text, options: choices };
  },
};
