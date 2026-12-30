import { z } from 'zod';
import { derivedId, Rejection } from '../core/index.ts';
import { defineTool, type AgentTool } from '../conversation/tools.ts';
import { formatMoney } from '../payments/money.ts';
import { payment, refunded, type PaymentState } from '../payments/payment.ts';

/** Sends an e-mail. Like most mail services it has no idea of idempotency: call it twice, and two mails go out. */
export type SendMail = (mail: { reference: string; to: string; subject: string; text: string }, signal: AbortSignal) => Promise<void>;

/**
 * What the support agent can do. Three tools for three kinds of risk: looking, an effect that can safely be repeated,
 * and an effect that cannot.
 */
export function supportTools(sendMail: SendMail): AgentTool<never>[] {
  const NOT_YOURS = { outcome: 'error', output: 'This customer has no such payment.' } as const;
  const belongs = (state: PaymentState, customer: { id: string } | undefined) => state.status !== 'none' && state.customerId === customer?.id;

  const listPayments = defineTool({
    name: 'list_payments',
    description: 'Lists the payments of the customer in this conversation, newest first, with what is left to refund. Amounts are in the smallest unit of the currency (cents). Always call this before refunding or sending a receipt, to get the payment id.',
    input: z.object({}),
    kind: 'look',
    repeatable: true,
    describe: () => 'Look up payments',
    async run(_input, ctx) {
      if (!ctx.customer) return { outcome: 'error', output: 'There is no customer in this conversation.' };
      const { rows } = await ctx.db.query<{ id: string }>('select id from payment_list where customer_id = $1 order by created_at desc limit 20', [ctx.customer.id]);
      const payments = [];
      for (const { id } of rows) {
        // The list may lag a little; the state does not.
        const p = await ctx.state(payment, id);
        payments.push({
          id,
          description: p.description,
          status: p.status,
          amount: p.amount,
          currency: p.currency,
          amount_text: formatMoney(p.amount, p.currency),
          left_to_refund: p.status === 'succeeded' ? p.amount - refunded(p) : 0,
          refunds: Object.values(p.refunds).map((r) => ({ amount: r.amount, status: r.status })),
        });
      }
      return { outcome: 'ok', output: JSON.stringify({ payments }) };
    },
  });

  const refundPayment = defineTool({
    name: 'refund_payment',
    description: 'Refunds a payment of this customer, in full or in part. Depending on the amount and on earlier refunds a person has to approve it first; the result tells you. The money arrives later, and the customer is told in the conversation when it has.',
    input: z.object({
      payment_id: z.string().describe('The id from list_payments'),
      amount: z.number().int().positive().describe('In the smallest unit of the currency: 1250 for €12.50'),
      reason: z.string().max(200).describe('Why, in a few words, for the person who may have to approve it'),
    }),
    kind: 'effect',
    repeatable: true,
    describe: (input) => `Refund ${(input.amount / 100).toFixed(2)} of payment ${input.payment_id.slice(0, 8)}`,
    async run(input, ctx) {
      const state = await ctx.state(payment, input.payment_id);
      if (!belongs(state, ctx.customer)) return NOT_YOURS;
      const summary = `Refund ${formatMoney(input.amount, state.currency)} for ${state.description} (paid ${formatMoney(state.amount, state.currency)})`;
      try {
        // The id follows from the call: if this runs again after a crash, it is the same refund and not another one.
        await ctx.execute(
          payment.cmd(input.payment_id, 'requestRefund', { refundId: derivedId('refund', ctx.callId), amount: input.amount, reason: input.reason, requestedBy: 'agent/support', approvedBy: ctx.approvedBy }),
        );
        return { outcome: 'ok', output: `The refund of ${formatMoney(input.amount, state.currency)} for "${state.description}" has been requested. The customer will be told here when the bank has confirmed it.`, summary };
      } catch (error) {
        if (!(error instanceof Rejection)) throw error;
        return error.code === 'approval_required' ? { hold: error.message, summary } : { outcome: 'error', output: error.message, summary };
      }
    },
  });

  const emailReceipt = defineTool({
    name: 'email_receipt',
    description: 'Sends the customer the receipt of one of their payments by e-mail.',
    input: z.object({ payment_id: z.string().describe('The id from list_payments') }),
    kind: 'effect',
    repeatable: false,
    describe: (input) => `E-mail the receipt of payment ${input.payment_id.slice(0, 8)}`,
    async run(input, ctx) {
      const state = await ctx.state(payment, input.payment_id);
      if (!belongs(state, ctx.customer)) return NOT_YOURS;
      if (state.status !== 'succeeded') return { outcome: 'error', output: 'There is no receipt, because this payment has not gone through.' };
      await sendMail(
        { reference: ctx.callId, to: `${ctx.customer!.id}@example.com`, subject: `Receipt for ${state.description}`, text: `${state.description}: ${formatMoney(state.amount, state.currency)}` },
        ctx.signal,
      );
      return { outcome: 'ok', output: 'The receipt has been sent.', summary: `E-mail the receipt for ${state.description}` };
    },
  });

  return [listPayments, refundPayment, emailReceipt] as unknown as AgentTool<never>[];
}
