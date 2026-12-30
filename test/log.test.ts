import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { Backbone, defineEntity, defineEvent, defineReactor, on, Ops, Rejection, transaction } from '../src/core/index.ts';
import { account, bank, deposited } from './bank.ts';
import { freshDatabase, settled, start, until } from './support.ts';

const as = (key: string) => ({ actor: 'user/ava', key });

test('offsets have no gaps, and a reader never sees one event before an earlier one', async (t) => {
  const b = await start(t, bank, { work: false, connections: 24 });
  let reading = true;
  const seen = new Map<number, number>();
  const reader = (async () => {
    while (reading) {
      const { rows } = await b.pool.query<{ partition: number; offset: number }>(
        `select partition, "offset" from events where ("partition", "offset") > (0, 0) order by partition, "offset"`,
      );
      // Within each partition the offsets read must always be 1, 2, 3 …, at every single moment.
      const next = new Map<number, number>();
      for (const r of rows) {
        const expected = (next.get(r.partition) ?? 0) + 1;
        assert.equal(r.offset, expected, `partition ${r.partition}: saw offset ${r.offset} while ${expected} was missing`);
        next.set(r.partition, expected);
      }
      for (const [p, n] of next) seen.set(p, n);
    }
  })();
  await Promise.all(
    Array.from({ length: 16 }, async (_, w) => {
      for (let i = 0; i < 25; i++) await b.command(account.cmd(`a${(w * 7 + i) % 40}`, 'split', { parts: [1, 2, 3] }), as(`w${w}-${i}`));
    }),
  );
  reading = false;
  await reader;
  const audit = await new Ops(b).audit();
  assert.equal(audit.events, 16 * 25 * 3);
  assert.deepEqual(audit.problems, []);
  assert.ok(seen.size > 1);
});

test('a rule checked in decide() holds under a race', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.command(account.cmd('a', 'deposit', { amount: 100 }), as('d'));
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => b.command(account.cmd('a', 'withdraw', { amount: 30 }), as(`w${i}`))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  for (const r of results) if (r.status === 'rejected') assert.equal((r.reason as Rejection).code, 'insufficient_funds');
  assert.equal((await b.state(account, 'a')).state.balance, 10);
});

test('the same request is carried out once, however often and however parallel it arrives', async (t) => {
  const b = await start(t, bank, { work: false });
  const results = await Promise.all(Array.from({ length: 12 }, () => b.command(account.cmd('a', 'deposit', { amount: 5 }), as('same'))));
  assert.deepEqual(new Set(results.map((r) => r.seq)), new Set([1]));
  assert.equal(results.filter((r) => !r.repeated).length, 1);
  assert.equal((await b.state(account, 'a')).state.balance, 5);

  // Another person may use the same key.
  await b.command(account.cmd('a', 'deposit', { amount: 5 }), { actor: 'user/omar', key: 'same' });
  assert.equal((await b.state(account, 'a')).state.balance, 10);
});

test('the same key with a different request is refused, also on another entity', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.command(account.cmd('a', 'deposit', { amount: 5 }), as('k'));
  for (const ref of [account.cmd('a', 'deposit', { amount: 6 }), account.cmd('b', 'deposit', { amount: 5 })]) {
    await assert.rejects(b.command(ref, as('k')), (e: Rejection) => e.code === 'idempotency_key_reused' && e.status === 422);
  }
});

test('text that Postgres refuses does not get in the way', async (t) => {
  const b = await start(t, bank, { work: false });
  const half = '😀'.slice(0, 1);
  await b.command(account.cmd('a', 'deposit', { amount: 1, note: `nul \u0000 and half an emoji ${half}` }), as('k'));
  const [event] = await b.log.readStream(b.pool, 'account/a', 0, 1);
  assert.equal((event!.data as { note: string }).note, 'nul  and half an emoji \ufffd');
});

test('invalid data never enters the log', async (t) => {
  const b = await start(t, bank, { work: false });
  await assert.rejects(b.command(account.cmd('a', 'deposit', { amount: -1 }), as('k')), /invalid data/);
  assert.equal((await b.state(account, 'a')).seq, 0);
});

test('scrubbing removes the words and keeps the fact', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.command(account.cmd('a', 'deposit', { amount: 7, note: 'for the surprise party' }), as('1'));
  await b.command(account.cmd('a', 'eraseNote', { seq: 1 }), as('2'));
  const events = await b.log.readStream(b.pool, 'account/a', 0, 10);
  assert.deepEqual(events[0]!.data, { amount: 7, note: null });
  assert.deepEqual((await new Ops(b).audit()).problems, []);
});

test('old event versions are lifted when read, and stay as they are in the log', async (t) => {
  const url = await freshDatabase(t);
  const v1 = defineEvent('thing.named', z.object({ name: z.string() }));
  const v2 = defineEvent('thing.named', z.object({ first: z.string(), last: z.string() }), {
    version: 2,
    upcast: { 1: (old: { name: string }) => ({ first: old.name.split(' ')[0], last: old.name.split(' ')[1] }) },
  });
  const old = defineEntity({ name: 'thing', events: [v1], initial: () => ({ last: '' }), evolve: (s) => s, commands: { name: (_s, i: { name: string }) => [v1(i)] } });
  const now = defineEntity({ name: 'thing', revision: 2, events: [v2], initial: () => ({ last: '' }), evolve: (_s, e) => ({ last: e.data.last }), commands: { touch: () => [v2({ first: 'x', last: 'y' })] } });

  const before = await start(t, { entities: [old] }, { url, work: false });
  await before.command(old.cmd('1', 'name', { name: 'Ada Lovelace' }), as('1'));
  const after = await start(t, { entities: [now] }, { url, work: false });
  const [event] = await after.log.readStream(after.pool, 'thing/1', 0, 1);
  assert.deepEqual(event!.data, { first: 'Ada', last: 'Lovelace' });
  const { rows } = await after.pool.query<{ data: unknown; v: number }>('select data, v from events');
  assert.deepEqual(rows, [{ data: { name: 'Ada Lovelace' }, v: 1 }]);
});

test('a saved state from older code is folded again; one from newer code is left alone', async (t) => {
  const url = await freshDatabase(t);
  const added = defineEvent('sum.added', z.object({ n: z.number() }));
  const make = (revision: number, evolve: (s: { total: number }, n: number) => { total: number }) =>
    defineEntity({ name: 'sum', revision, events: [added], initial: () => ({ total: 0 }), evolve: (s, e) => evolve(s, e.data.n), commands: { add: (_s, i: { n: number }) => [added(i)] } });
  const one = make(1, (s, n) => ({ total: s.total + n }));
  const two = make(2, (s, n) => ({ total: s.total + n * 10 }));

  const old = await start(t, { entities: [one] }, { url, work: false });
  await old.command(one.cmd('x', 'add', { n: 1 }), as('1'));
  await old.command(one.cmd('x', 'add', { n: 2 }), as('2'));
  const upgraded = await start(t, { entities: [two] }, { url, work: false });
  const { state } = await upgraded.command(two.cmd('x', 'add', { n: 3 }), as('3'));
  assert.deepEqual(state, { total: 60 }, 'all three events counted by the new rule');
  await assert.rejects(old.command(one.cmd('x', 'add', { n: 4 }), as('4')), /newer code/);
  assert.equal((await upgraded.state(two, 'x')).state.total, 60);
});

test('two reactors that keep triggering each other are stopped', async (t) => {
  const pingPong = defineReactor({ name: 'ping-pong', handlers: [on(deposited, (e) => [{ command: account.cmd(e.stream === 'account/a' ? 'b' : 'a', 'deposit', { amount: 1 }) }])] });
  const b = await start(t, { ...bank, consumers: [pingPong] }, { work: 2, consumers: { retryDelaysMs: [] } });
  await b.command(account.cmd('a', 'deposit', { amount: 1 }), as('serve'));
  const [stuck] = await until('the loop to be cut', async () => {
    const parked = await new Ops(b).parked();
    return parked.length > 0 && parked;
  }, 20_000);
  assert.match(stuck!.last_error, /more than 250 automatic steps/);
  await settled(b);
  const { rows } = await b.pool.query<{ n: number }>('select count(*) as n from events');
  assert.equal(rows[0]!.n, 251);
});

test('a transaction in which an error was swallowed is not mistaken for a saved one', async (t) => {
  const b = await start(t, bank, { work: false });
  await assert.rejects(
    transaction(b.pool, async (db) => {
      await db.query(`insert into history values ('x', 1, 'x')`);
      await db.query('select * from no_such_table').catch(() => {});
    }),
    /rolled back/,
  );
});

test('several processes can start on an empty database at the same moment', async (t) => {
  const url = await freshDatabase(t);
  const all = await Promise.all(Array.from({ length: 4 }, () => Backbone.open({ url, app: { ...bank, consumers: [], tasks: [] } })));
  await Promise.all(all.map((b) => b.close(0)));
});
