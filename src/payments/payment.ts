import { z } from 'zod';
import { defineEntity, defineEvent, reject } from '../core/index.ts';
import { formatMoney } from './money.ts';

const amount = z.number().int().positive().max(1_000_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/);

// Events carry amount and currency even where the payment already knows them, so that nobody downstream has to look
// them up, at a moment when the lookup might give a newer answer.
export const paymentCreated = defineEvent('payment.created', z.object({ customerId: z.string(), amount, currency, description: z.string().max(200), conversationId: z.string().nullable() }));
/** We have asked for the money several times without getting an answer. It may or may not have moved. */
export const paymentDelayed = defineEvent('payment.delayed', z.object({}));
export const paymentSucceeded = defineEvent('payment.succeeded', z.object({ providerId: z.string(), amount, currency, afterFailure: z.boolean() }));
/** The provider said no in so many words. Silence is never turned into this. */
export const paymentFailed = defineEvent('payment.failed', z.object({ code: z.string() }));

export const refundRequested = defineEvent('payment.refund_requested', z.object({ refundId: z.string(), amount, currency, reason: z.string().max(500), requestedBy: z.string(), approvedBy: z.string().nullable() }));
export const refundDelayed = defineEvent('payment.refund_delayed', z.object({ refundId: z.string() }));
export const refundSucceeded = defineEvent('payment.refund_succeeded', z.object({ refundId: z.string(), providerId: z.string(), amount, currency }));
/** `returned`: it had gone through, and the bank sent it back days later. */
export const refundFailed = defineEvent('payment.refund_failed', z.object({ refundId: z.string(), code: z.string(), amount, currency, returned: z.boolean() }));

export interface Refund {
  amount: number;
  status: 'requested' | 'delayed' | 'succeeded' | 'failed';
  approvedBy: string | null;
}

export interface PaymentState {
  status: 'none' | 'created' | 'delayed' | 'failed' | 'succeeded';
  customerId: string;
  amount: number;
  currency: string;
  description: string;
  conversationId: string | null;
  refunds: Record<string, Refund>;
}

/** What the agent may refund without asking anybody: once per payment, and not more than this. */
export const UNATTENDED_REFUND_LIMIT = 5_000;

/** Money on its way back or already there. A refund only stops counting when the provider says it failed. */
export function refunded(state: PaymentState): number {
  return Object.values(state.refunds).reduce((sum, r) => (r.status === 'failed' ? sum : sum + r.amount), 0);
}

export const payment = defineEntity({
  name: 'payment',
  events: [paymentCreated, paymentDelayed, paymentSucceeded, paymentFailed, refundRequested, refundDelayed, refundSucceeded, refundFailed],
  initial: (): PaymentState => ({ status: 'none', customerId: '', amount: 0, currency: '', description: '', conversationId: null, refunds: {} }),

  evolve(state, event): PaymentState {
    const refund = (id: string, change: Partial<Refund>): PaymentState => ({ ...state, refunds: { ...state.refunds, [id]: { ...state.refunds[id]!, ...change } } });
    switch (event.type) {
      case 'payment.created':
        return { ...state, ...event.data, status: 'created' };
      case 'payment.delayed':
        return { ...state, status: 'delayed' };
      case 'payment.succeeded':
        return { ...state, status: 'succeeded' };
      case 'payment.failed':
        return { ...state, status: 'failed' };
      case 'payment.refund_requested':
        return refund(event.data.refundId, { amount: event.data.amount, status: 'requested', approvedBy: event.data.approvedBy });
      case 'payment.refund_delayed':
        return refund(event.data.refundId, { status: 'delayed' });
      case 'payment.refund_succeeded':
        return refund(event.data.refundId, { status: 'succeeded' });
      case 'payment.refund_failed':
        return refund(event.data.refundId, { status: 'failed' });
    }
  },

  commands: {
    create: (state, input: { customerId: string; amount: number; currency: string; description: string; conversationId: string | null }) =>
      state.status === 'none' ? [paymentCreated(input)] : reject('payment_exists', 'This payment already exists.'),

    /**
     * The provider's word about a charge, from the answer to our request, from a webhook or from looking it up; in any
     * order and any number of times. It always ends the same way, because each piece of news can only move the payment
     * forward: created → delayed → failed → succeeded.
     *
     * Success therefore wins even over an earlier failure. If the money moved it has to be in the books, whatever we
     * believed before.
     */
    recordCharge(state, input: { outcome: 'succeeded' | 'failed'; providerId: string; code?: string }) {
      if (state.status === 'none') reject('unknown_payment', 'There is no such payment.', 404);
      if (state.status === 'succeeded') return [];
      if (input.outcome === 'succeeded') {
        return [paymentSucceeded({ providerId: input.providerId, amount: state.amount, currency: state.currency, afterFailure: state.status === 'failed' })];
      }
      return state.status === 'failed' ? [] : [paymentFailed({ code: input.code ?? 'declined' })];
    },

    chargeDelayed: (state) => (state.status === 'created' ? [paymentDelayed({})] : []),

    /**
     * The rules stand here and not with the agent's tool, because only here all refunds of a payment pass one after
     * the other. A limit per tool call would be undermined by asking nine times for a little.
     */
    requestRefund(state, input: { refundId: string; amount: number; reason: string; requestedBy: string; approvedBy: string | null }) {
      if (state.refunds[input.refundId]) return [];
      if (state.status !== 'succeeded') reject('not_refundable', 'Only a payment that went through can be refunded.');
      const left = state.amount - refunded(state);
      if (input.amount > left) reject('exceeds_payment', left === 0 ? 'This payment has already been refunded in full.' : `Only ${formatMoney(left, state.currency)} of this payment is left to refund.`);
      if (input.requestedBy.startsWith('agent/') && !input.approvedBy) {
        if (refunded(state) > 0) reject('approval_required', 'There has already been a refund on this payment.');
        if (input.amount > UNATTENDED_REFUND_LIMIT) reject('approval_required', `Refunds above ${formatMoney(UNATTENDED_REFUND_LIMIT, state.currency)} need a person.`);
      }
      return [refundRequested({ ...input, currency: state.currency })];
    },

    /** Same idea as `recordCharge`, with the order requested → delayed → succeeded → failed: a bank can return a refund that had gone through. */
    recordRefund(state, input: { refundId: string; outcome: 'succeeded' | 'failed'; providerId: string; code?: string }) {
      const refund = state.refunds[input.refundId] ?? reject('unknown_refund', 'There is no such refund.', 404);
      const { amount } = refund;
      const { currency } = state;
      if (refund.status === 'failed') return [];
      if (input.outcome === 'failed') return [refundFailed({ refundId: input.refundId, code: input.code ?? 'failed', amount, currency, returned: refund.status === 'succeeded' })];
      return refund.status === 'succeeded' ? [] : [refundSucceeded({ refundId: input.refundId, providerId: input.providerId, amount, currency })];
    },

    refundDelayed: (state, input: { refundId: string }) => (state.refunds[input.refundId]?.status === 'requested' ? [refundDelayed(input)] : []),
  },

  live: {
    admits: (state, viewer) => viewer.staff || state.customerId === viewer.id,
    view(_state, event, viewer) {
      if (viewer.staff || event.type !== 'payment.refund_requested') return event.data;
      // Why, and who approved it, is a note among colleagues.
      const { refundId, amount, currency } = event.data;
      return { refundId, amount, currency };
    },
  },
});
