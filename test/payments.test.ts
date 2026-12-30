import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import * as fc from 'fast-check';
import { BAD_DAY, startProvider, type Faults } from '../demo/provider.ts';
import { Ops, Rejection, type Backbone, type Draft, type StoredOf } from '../src/core/index.ts';
import { definePayments } from '../src/payments/index.ts';
import { formatMoney } from '../src/payments/money.ts';
import { payment, refunded, type PaymentState } from '../src/payments/payment.ts';
import { HttpPaymentProvider } from '../src/payments/provider.ts';
import { atEnd, sleep, start, until } from './support.ts';

// --- The rules, without any database -------------------------------------------------------------------------------

type Commands = typeof payment.commands;
/** Runs commands against the entity alone. */
function play(steps: [keyof Commands, unknown][], from = payment.initial()): { state: PaymentState; events: Draft[] } {
  let state = from;
  const events: Draft[] = [];
  for (const [command, input] of steps) {
    const decide = payment.commands[command] as (s: PaymentState, i: unknown) => Draft[];
    for (const event of decide(state, input)) {
      events.push(event);
      state = payment.evolve(state, event as StoredOf<(typeof payment.events)[number]>);
    }
  }
  return { state, events };
}
const create: [keyof Commands, unknown] = ['create', { customerId: 'ava', amount: 10_000, currency: 'EUR', description: 'Order 1', conversationId: null }];
const paid: [keyof Commands, unknown] = ['recordCharge', { outcome: 'succeeded', providerId: 'ch_1' }];
const ask = (refundId: string, amount: number, by = 'agent/helper', approvedBy: string | null = null): [keyof Commands, unknown] => ['requestRefund', { refundId, amount, reason: 'x', requestedBy: by, approvedBy }];
const refuses = (steps: [keyof Commands, unknown][], code: string) => assert.throws(() => play(steps), (e: Rejection) => e.code === code);

test('news about a charge ends the same way in any order and any number of times', async () => {
  const news = fc.constantFrom<[keyof Commands, unknown]>(paid, ['recordCharge', { outcome: 'failed', providerId: 'ch_1', code: 'x' }], ['chargeDelayed', undefined]);
  await fc.assert(
    fc.property(fc.array(news, { minLength: 1, maxLength: 8 }), (arrived) => {
      const { state, events } = play([create, ...arrived]);
      const success = arrived.includes(paid);
      const failure = arrived.some(([c, i]) => c === 'recordCharge' && (i as { outcome: string }).outcome === 'failed');
      assert.equal(state.status, success ? 'succeeded' : failure ? 'failed' : 'delayed');
      assert.equal(events.filter((e) => e.type === 'payment.succeeded').length, success ? 1 : 0, 'booked once');
    }),
  );
});

test('news about a refund ends the same way in any order, and the money always adds up', async () => {
  const news = fc.constantFrom<[keyof Commands, unknown]>(['recordRefund', { refundId: 'r', outcome: 'succeeded', providerId: 're_1' }], ['recordRefund', { refundId: 'r', outcome: 'failed', providerId: 're_1' }], ['refundDelayed', { refundId: 'r' }]);
  await fc.assert(
    fc.property(fc.array(news, { minLength: 1, maxLength: 8 }), (arrived) => {
      const { state, events } = play([create, paid, ask('r', 4_000), ...arrived]);
      const failed = arrived.some(([, i]) => (i as { outcome?: string }).outcome === 'failed');
      const succeeded = arrived.some(([, i]) => (i as { outcome?: string }).outcome === 'succeeded');
      assert.equal(state.refunds.r!.status, failed ? 'failed' : succeeded ? 'succeeded' : 'delayed');
      const out = events.filter((e) => e.type === 'payment.refund_succeeded').length;
      const back = events.filter((e) => e.type === 'payment.refund_failed' && (e.data as { returned: boolean }).returned).length;
      assert.equal(out - back, failed ? 0 : succeeded ? 1 : 0);
    }),
  );
});

test('an agent cannot get around the refund limit by asking often for little', () => {
  refuses([create, paid, ask('r1', 5_001)], 'approval_required');
  refuses([create, paid, ask('r1', 3_000), ask('r2', 1)], 'approval_required');
  // Not even while nobody knows yet whether the first one went through.
  refuses([create, paid, ask('r1', 3_000), ['refundDelayed', { refundId: 'r1' }], ask('r2', 1)], 'approval_required');
  assert.equal(refunded(play([create, paid, ask('r1', 3_000), ask('r2', 7_000, 'agent/helper', 'user/omar')]).state), 10_000);
});

test('nobody can refund more than was paid, or something that was not paid', () => {
  refuses([create, paid, ask('r1', 10_001, 'user/omar')], 'exceeds_payment');
  refuses([create, paid, ask('r1', 6_000, 'user/omar'), ask('r2', 4_001, 'user/omar')], 'exceeds_payment');
  refuses([create, ask('r1', 1, 'user/omar')], 'not_refundable');
  // A refund that certainly failed frees its amount again.
  play([create, paid, ask('r1', 10_000, 'user/omar'), ['recordRefund', { refundId: 'r1', outcome: 'failed', providerId: 'x' }], ask('r2', 10_000, 'user/omar')]);
});

test('money is written the way its currency is', () => {
  assert.deepEqual([formatMoney(1250, 'EUR'), formatMoney(1250, 'JPY'), formatMoney(1250, 'KWD')], ['€12.50', '¥1,250', 'KWD\u00a01.250']);
});

// --- With a provider, on a bad day ---------------------------------------------------------------------------------

async function shop(t: TestContext, faults: Partial<Faults> = {}) {
  const provider = await startProvider({ webhookSecret: 'whsec_dGVzdA==', faults: { latencyMs: [1, 5], ...faults } });
  atEnd(t, () => provider.close());
  const payments = definePayments(new HttpPaymentProvider(provider.url, 'test'));
  const b = await start(t, { entities: [payment], ...payments });
  return { b, provider };
}
const pay = async (b: Backbone, id: string, amount = 10_000) => b.command(payment.cmd(id, 'create', { customerId: 'ava', amount, currency: 'EUR', description: `Order ${id}`, conversationId: null }), { actor: 'user/ava', key: `pay/${id}` });
const refund = (b: Backbone, id: string, refundId: string, amount: number) => b.command(payment.cmd(id, 'requestRefund', { refundId, amount, reason: 'x', requestedBy: 'user/omar', approvedBy: null }), { actor: 'user/omar', key: refundId });
const status = async (b: Backbone, id: string) => (await b.state(payment, id)).state;

test('a payment and a refund go through, and the books show it', async (t) => {
  const { b, provider } = await shop(t);
  await pay(b, '1');
  await until('the payment', async () => (await status(b, '1')).status === 'succeeded');
  await refund(b, '1', 'r1', 2_500);
  await until('the refund', async () => (await status(b, '1')).refunds.r1?.status === 'succeeded');
  await b.caughtUp('ledger', 5_000);
  const { rows } = await b.pool.query('select account, currency, balance from ledger_balances order by account');
  assert.deepEqual(rows, [{ account: 'provider', currency: 'EUR', balance: 7_500 }, { account: 'sales', currency: 'EUR', balance: -7_500 }]);
  assert.equal(provider.charges.length, 1);
});

test('a declined card is a failure; a provider that is down is not', async (t) => {
  const { b, provider } = await shop(t);
  await pay(b, 'declined', 1_013);
  await until('the refusal', async () => (await status(b, 'declined')).status === 'failed');

  provider.faults.down = true;
  await pay(b, 'patient');
  await until('it to say that it takes longer', async () => (await status(b, 'patient')).status === 'delayed');
  await sleep(1_000);
  assert.equal((await status(b, 'patient')).status, 'delayed', 'silence is never read as no');
  provider.faults.down = false;
  await until('it to go through after all', async () => (await status(b, 'patient')).status === 'succeeded', 15_000);
});

test('when every answer gets lost, each customer is still charged exactly once', async (t) => {
  // The charge happens, the answer never arrives, and for a while the provider denies knowing about it.
  const { b, provider } = await shop(t, { loseAnswerRate: 1, indexLagMs: 400 });
  await Promise.all(Array.from({ length: 10 }, (_, i) => pay(b, `p${i}`)));
  await until('all to be found', async () => (await Promise.all(Array.from({ length: 10 }, (_, i) => status(b, `p${i}`)))).every((s) => s.status === 'succeeded'), 20_000);
  assert.equal(provider.charges.length, 10);
  assert.deepEqual((await new Ops(b).audit()).problems, []);
});

test('also when the provider has forgotten that we asked before: we look first', async (t) => {
  const { b, provider } = await shop(t, { loseAnswerRate: 1, keyLifetimeMs: 0 });
  await Promise.all(Array.from({ length: 5 }, (_, i) => pay(b, `p${i}`)));
  await until('all to be found', async () => (await Promise.all(Array.from({ length: 5 }, (_, i) => status(b, `p${i}`)))).every((s) => s.status === 'succeeded'));
  assert.equal(provider.charges.length, 5);
});

test('only a clear yes or no from the provider counts, in whatever words it comes', async (t) => {
  // What it says to each request, one after the other, and the last one from then on.
  const script: Record<string, [number, object][]> = {};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://provider');
    let text = '';
    for await (const chunk of request) text += String(chunk);
    const reference = url.searchParams.get('reference') ?? (JSON.parse(text) as { reference: string }).reference;
    const steps = script[reference]!;
    const [status, body] = steps.length > 1 ? steps.shift()! : steps[0]!;
    response.writeHead(status).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  atEnd(t, () => (server.closeAllConnections(), server.close()));
  const b = await start(t, { entities: [payment], ...definePayments(new HttpPaymentProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'key')) });
  const nothing: [number, object] = [200, { data: [] }];
  const record = (reference: string, status: string) => ({ id: `x_${reference}`, reference, status });
  const found = (reference: string, status: string): [number, object] => [200, { data: [record(reference, status)] }];
  // Whatever is waiting for its next attempt gets it now.
  const hurry = setInterval(() => void b.pool.query(`update tasks set run_at = now() where status = 'ready'`).then(() => b.wake.nudge('tasks'), () => {}), 20);
  atEnd(t, () => clearInterval(hurry));

  script.slow = [nothing, [200, record('slow', 'requires_action')], found('slow', 'processing'), found('slow', 'a_word_from_the_future'), found('slow', 'succeeded')];
  script.declined = [nothing, [402, { error: { code: 'card_declined', message: 'Your card was declined.' } }]];
  await pay(b, 'slow');
  await pay(b, 'declined');
  await until('both answers', async () => (await status(b, 'slow')).status === 'succeeded' && (await status(b, 'declined')).status === 'failed');
  assert.deepEqual((await b.log.readStream(b.pool, 'payment/declined', 0, 10)).map((e) => [e.type, (e.data as { code?: string }).code]).at(-1), ['payment.failed', 'card_declined']);
  assert.ok(!(await b.log.readStream(b.pool, 'payment/slow', 0, 10)).some((e) => e.type === 'payment.failed'));

  script.back = [nothing, [200, record('back', 'canceled')]];
  await b.command(payment.cmd('slow', 'requestRefund', { refundId: 'back', amount: 1_000, reason: 'x', requestedBy: 'user/omar', approvedBy: 'omar' }), { actor: 'user/omar', key: 'refund-slow' });
  await until('the refund to be called off', async () => (await status(b, 'slow')).refunds.back?.status === 'failed');
});

test('a charge that is too old to be repeated safely is left to a person', async (t) => {
  const { b, provider } = await shop(t, { down: true });
  await pay(b, 'old');
  await until('the first attempts to fail', async () => (await status(b, 'old')).status === 'delayed');
  // The machine was switched off over the weekend. Nobody can say any more whether that first request got through.
  await b.pool.query(`update tasks set created_at = now() - interval '2 days', run_at = now()`);
  provider.faults.down = false;
  const [task] = await until('it to be reported', async () => { const s = await new Ops(b).struggling(1); return s[0]?.last_error.includes('needs a person') && s; });
  assert.equal(provider.charges.length, 0);
  assert.equal(task!.kind, 'payment.charge');
  assert.equal((await status(b, 'old')).status, 'delayed', 'still open, not failed');
});

test('on a bad day, our books and the provider’s agree payment by payment', async (t) => {
  const { b, provider } = await shop(t, { ...BAD_DAY, latencyMs: [1, 20] });
  const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
  await Promise.all(ids.map((id, i) => pay(b, id, i % 5 === 0 ? 1_013 : 10_000)));
  await until('all payments to settle', async () => (await Promise.all(ids.map((id) => status(b, id)))).every((s) => ['succeeded', 'failed'].includes(s.status)), 30_000);
  const good = ids.filter((_, i) => i % 5 !== 0);
  await Promise.all(good.map((id) => refund(b, id, `r-${id}`, 4_000)));
  await until('all refunds to settle', async () => (await Promise.all(good.map((id) => status(b, id)))).every((s) => Object.values(s.refunds)[0]?.status === 'succeeded'), 30_000);
  await b.caughtUp('ledger', 5_000);
  const { rows } = await b.pool.query<{ payment_id: string; net: number }>(`select payment_id, sum(case when debit = 'provider' then amount else -amount end)::bigint as net from ledger group by payment_id`);
  const ours = new Map(rows.map((r) => [r.payment_id, r.net]));
  for (const id of ids) {
    const charged = provider.charges.filter((c) => c.reference === id && c.status === 'succeeded');
    assert.ok(charged.length <= 1, `${id} was charged ${charged.length} times`);
    const net = (charged[0]?.amount ?? 0) - provider.refunds.filter((r) => r.charge === id && r.status === 'succeeded').reduce((sum, r) => sum + r.amount, 0);
    assert.equal(ours.get(id) ?? 0, net, id);
  }
});
