import type { Block } from '../events.ts';
import type { Llm, LlmAnswer, LlmRequest } from './llm.ts';

interface Line {
  /** Missing on the lines that list who takes part. */
  from?: { name?: string; id?: string };
  text: string;
}
interface PaymentInfo {
  id: string;
  description: string;
  amount: number;
  left_to_refund: number;
  amount_text: string;
  status: string;
}

/**
 * NOT a language model. A few rules that behave like one from the outside, so that the whole system can be tried and
 * tested without an account, without cost and with the same result every time. It understands questions about
 * payments, refunds and receipts, and nothing else.
 */
export class ScriptedLlm implements Llm {
  readonly #wordsPerSecond: number;

  constructor(options: { wordsPerSecond?: number } = {}) {
    this.#wordsPerSecond = options.wordsPerSecond ?? 40;
  }

  async generate(request: LlmRequest, { signal, onText }: { signal: AbortSignal; onText: (piece: string) => void }): Promise<LlmAnswer> {
    const { text, use } = decide(request);
    const content: Block[] = [];
    if (text) {
      content.push({ type: 'text', text });
      for (const word of text.split(/(?<=\s)/)) {
        signal.throwIfAborted();
        onText(word);
        await new Promise((r) => setTimeout(r, 1_000 / this.#wordsPerSecond));
      }
    }
    if (use) content.push({ type: 'tool_use', id: `call_${request.messages.length}`, ...use });
    const words = JSON.stringify(request.messages).length / 4;
    return { content, stopReason: use ? 'tool_use' : 'end_turn', model: request.model, usage: { input: Math.round(words), output: Math.round((text?.length ?? 0) / 4) + (use ? 40 : 0) } };
  }
}

type Reply = { text?: string; use?: { name: string; input: Record<string, unknown> } };

function decide(request: LlmRequest): Reply {
  const opening = String(request.messages[0]!.content);
  const said = opening.split('\n').flatMap((l) => (l.startsWith('{') ? [JSON.parse(l) as Line] : []));
  const asked = said.filter((l) => l.from?.id).at(-1);
  const wish = asked?.text.toLowerCase() ?? '';
  const last = request.messages.at(-1)!;

  if (typeof last.content === 'string') {
    if (/refund|money back|receipt|invoice|payment|paid|pay|charge|order|bought|ticket/.test(wish)) return { text: 'Let me look at your payments.', use: { name: 'list_payments', input: {} } };
    if (/human|person|someone|somebody|operator/.test(wish)) return { text: 'Of course. I have let the team know, and somebody will join you here.' };
    return { text: `Hello ${asked?.from?.name ?? 'there'}! I am a scripted stand-in for an AI model. Ask me about your payments, for a refund, or for a receipt by e-mail.` };
  }

  const blocks = last.content as { type: string; content?: string; text?: string; is_error?: boolean }[];
  const interruption = blocks.find((b) => b.type === 'text')?.text ?? '';
  if (/never ?mind|forget it|don'?t|stop|cancel/i.test(interruption)) return { text: 'All right, I will leave it at that.' };
  const result = blocks.find((b) => b.type === 'tool_result')!;
  const answered = (request.messages.at(-2)!.content as { type: string; name?: string; input?: Record<string, unknown> }[]).find((b) => b.type === 'tool_use')!;

  if (/already been asked for/.test(result.content!)) return { text: 'I have asked for exactly that already, and it is still open. You will see the outcome here.' };
  if (result.is_error) return { text: `That did not work: ${result.content}` };
  if (answered.name === 'list_payments') {
    const { payments } = JSON.parse(result.content!) as { payments: PaymentInfo[] };
    if (payments.length === 0) return { text: 'I cannot find any payment of yours.' };
    const chosen = payments.find((p) => wish.includes(p.description.toLowerCase()) || p.description.match(/\d+/g)?.some((n) => new RegExp(`\\b${n}\\b`).test(wish))) ?? payments.find((p) => p.left_to_refund > 0) ?? payments[0]!;
    if (/refund|money back/.test(wish)) {
      if (chosen.left_to_refund === 0) return { text: `There is nothing left to refund on ${chosen.description}.` };
      const wanted = /(?:€|\$|£|\beur\s?)\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?(?:€|\$|£|euros?|eur|dollars?|pounds?)\b/.exec(wish);
      const amount = wanted ? Math.round(Number((wanted[1] ?? wanted[2])!.replace(',', '.')) * 100) : chosen.left_to_refund;
      return { use: { name: 'refund_payment', input: { payment_id: chosen.id, amount, reason: asked!.text.slice(0, 200) } } };
    }
    if (/receipt|invoice/.test(wish)) return { use: { name: 'email_receipt', input: { payment_id: chosen.id } } };
    return { text: `Here is what I can see:\n${payments.map((p) => `• ${p.description}: ${p.amount_text}, ${p.status}`).join('\n')}` };
  }
  if (/passed on/.test(result.content!)) return { text: 'This needs the approval of a colleague, so I have passed it on. You will see the outcome here. Is there anything else in the meantime?' };
  return { text: answered.name === 'email_receipt' ? 'Your receipt is on its way to your inbox.' : 'Done, the refund is on its way. You will see a note here once the bank has confirmed it.' };
}
