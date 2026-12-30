import { defineProjection, defineReactor, defineTask, on, RetryAfter, type TaskContext } from '../core/index.ts';
import { payment, paymentCreated, paymentDelayed, paymentFailed, paymentSucceeded, refundDelayed, refundFailed, refundRequested, refundSucceeded } from './payment.ts';
import type { PaymentProvider, ProviderRecord } from './provider.ts';

/** Providers forget idempotency keys (Stripe: after 24 hours at the earliest). After that, asking again pays again. */
const KEY_LIFETIME_MS = 23 * 3_600_000;

/** Tell the customer that it takes longer after this many attempts. */
const DELAYED_AFTER = 3;

const id = (stream: string) => stream.slice('payment/'.length);

type Settled = { outcome: 'succeeded' | 'failed'; providerId: string; code?: string };

export function definePayments(provider: PaymentProvider) {
  /**
   * Look first, then ask. That order is what makes it safe to repeat at any point: after a crash, a timeout, an answer
   * that got lost, or a week with the machine switched off.
   *
   * There is no giving up. Running out of attempts would not mean that no money moved, only that we stopped looking.
   */
  async function settle(ctx: TaskContext, find: () => Promise<ProviderRecord | undefined>, create: () => Promise<ProviderRecord>): Promise<Settled> {
    let record = await find();
    if (!record) {
      if (Date.now() - ctx.createdAt.getTime() > KEY_LIFETIME_MS) {
        throw new RetryAfter(3_600_000, 'the provider does not know it, and it is too old to be sent again safely: needs a person');
      }
      record = await create();
    }
    // Only a clear yes or no ends this.
    if (record.status === 'pending') throw new RetryAfter(2_000, 'the provider has not decided yet');
    return { outcome: record.status, providerId: record.id, ...(record.code ? { code: record.code } : {}) };
  }
  const patience = { concurrency: 8, attempts: Infinity, backoff: { firstMs: 300, maxMs: 600_000 }, timeoutMs: 10_000, whenLost: 'retry' } as const;

  const charge = defineTask<{ paymentId: string }, Settled>({
    kind: 'payment.charge',
    ...patience,
    async run({ paymentId }, ctx) {
      const { amount, currency } = await ctx.state(payment, paymentId);
      return settle(
        ctx,
        () => provider.findCharge(paymentId, ctx.signal),
        () => provider.createCharge({ reference: paymentId, amount, currency }, ctx.signal),
      );
    },
    done: ({ paymentId }, settled) => payment.cmd(paymentId, 'recordCharge', settled),
    delayed: ({ paymentId }, { attempt }) => (attempt === DELAYED_AFTER ? payment.cmd(paymentId, 'chargeDelayed', undefined) : undefined),
  });

  const refund = defineTask<{ paymentId: string; refundId: string }, Settled>({
    kind: 'payment.refund',
    ...patience,
    async run({ paymentId, refundId }, ctx) {
      const { currency, refunds } = await ctx.state(payment, paymentId);
      return settle(
        ctx,
        () => provider.findRefund(refundId, ctx.signal),
        () => provider.createRefund({ reference: refundId, charge: paymentId, amount: refunds[refundId]!.amount, currency }, ctx.signal),
      );
    },
    done: ({ paymentId, refundId }, settled) => payment.cmd(paymentId, 'recordRefund', { refundId, ...settled }),
    delayed: ({ paymentId, refundId }, { attempt }) => (attempt === DELAYED_AFTER ? payment.cmd(paymentId, 'refundDelayed', { refundId }) : undefined),
  });

  const settlement = defineReactor({
    name: 'settlement',
    handlers: [
      on(paymentCreated, (e) => [charge.with({ paymentId: id(e.stream) })]),
      on(refundRequested, (e) => [refund.with({ paymentId: id(e.stream), refundId: e.data.refundId })]),
    ],
  });

  /**
   * The books. One row moves an amount from one account to another, so every row balances by itself and no check over
   * several rows is needed. `provider`: what the payment provider holds for us. `sales`: what we have earned.
   */
  const ledger = defineProjection({
    name: 'ledger',
    tables: ['ledger'],
    handlers: [
      on([paymentSucceeded, refundSucceeded, refundFailed], async (event, { db }) => {
        if (event.type === 'payment.refund_failed' && !event.data.returned) return; // no money had moved
        const [debit, credit] = event.type === 'payment.refund_succeeded' ? ['sales', 'provider'] : ['provider', 'sales'];
        await db.query('insert into ledger (event_id, payment_id, debit, credit, amount, currency, at) values ($1, $2, $3, $4, $5, $6, $7)', [
          event.id,
          id(event.stream),
          debit,
          credit,
          event.data.amount,
          event.data.currency,
          event.at,
        ]);
      }),
    ],
  });

  const list = defineProjection({
    name: 'payment_list',
    tables: ['payment_list'],
    handlers: [
      on(paymentCreated, async (e, { db }) => {
        await db.query(`insert into payment_list (id, customer_id, amount, currency, description, status, created_at) values ($1, $2, $3, $4, $5, 'created', $6)`, [
          id(e.stream),
          e.data.customerId,
          e.data.amount,
          e.data.currency,
          e.data.description,
          e.at,
        ]);
      }),
      on([paymentDelayed, paymentSucceeded, paymentFailed], async (e, { db }) => {
        await db.query('update payment_list set status = $2 where id = $1', [id(e.stream), e.type.slice('payment.'.length)]);
      }),
      on([refundSucceeded, refundFailed], async (e, { db }) => {
        const change = e.type === 'payment.refund_succeeded' ? e.data.amount : e.data.returned ? -e.data.amount : 0;
        await db.query('update payment_list set refunded = refunded + $2 where id = $1', [id(e.stream), change]);
      }),
    ],
  });

  return { tasks: [charge, refund], consumers: [settlement, ledger, list], migrations: [{ name: 'payments/001', sql: SQL }] };
}

const SQL = `
create table ledger (
  event_id   uuid        primary key,
  payment_id text        not null,
  debit      text        not null,
  credit     text        not null check (credit <> debit),
  amount     bigint      not null check (amount > 0),
  currency   text        not null,
  at         timestamptz not null
);
create index ledger_payment on ledger (payment_id);
create view ledger_balances as
  select account, currency, sum(amount)::bigint as balance
    from (select debit as account, currency, amount from ledger union all select credit, currency, -amount from ledger) moves
   group by account, currency;

create table payment_list (
  id          text        primary key,
  customer_id text        not null,
  amount      bigint      not null,
  refunded    bigint      not null default 0,
  currency    text        not null,
  description text        not null,
  status      text        not null,
  created_at  timestamptz not null
);
create index payment_list_customer on payment_list (customer_id, created_at desc);

-- News from the provider about something we have no record of. Money may have moved without us knowing why.
create table unmatched_webhooks (
  id          text        primary key,
  source      text        not null,
  body        jsonb       not null,
  received_at timestamptz not null default now()
);
`;
