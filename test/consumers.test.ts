import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Backbone, defineProjection, defineReactor, on, Ops } from '../src/core/index.ts';
import { account, bank, deposited, history, withdrawn } from './bank.ts';
import { freshDatabase, settled, sleep, start, until } from './support.ts';

const as = (key: string) => ({ actor: 'user/ava', key });
const deposit = (b: Backbone, id: string, amount: number, note?: string) => b.command(account.cmd(id, 'deposit', { amount, ...(note ? { note } : {}) }), as(crypto.randomUUID()));
const count = async (b: Backbone, sql: string) => (await b.pool.query<{ n: number }>(sql)).rows[0]!.n;

test('every event is handled exactly once and in order, by many workers in two processes', async (t) => {
  const url = await freshDatabase(t);
  // A handler that notices when it is given an event out of turn.
  const strict = defineProjection({
    name: 'strict',
    tables: ['history'],
    handlers: [
      on(deposited, async (event, { db }) => {
        const { rows } = await db.query<{ last: number }>('select coalesce(max(seq), 0)::bigint as last from history where stream = $1', [event.stream]);
        if (rows[0]!.last !== event.seq - 1) throw new Error(`got ${event.seq} after ${rows[0]!.last}`);
        await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
      }),
    ],
  });
  const app = { ...bank, consumers: [strict] };
  const one = await start(t, app, { url, work: 4 });
  const two = await start(t, app, { url, work: 4 });
  await Promise.all(Array.from({ length: 12 }, async (_, w) => {
    for (let i = 0; i < 40; i++) await deposit(i % 2 ? one : two, `a${(i + w) % 25}`, 1);
  }));
  await settled(one);
  assert.equal(await count(one, 'select count(*) as n from history'), 480);
  assert.deepEqual(await new Ops(one).parked(), []);
});

test('partitions that are added later are read as well', async (t) => {
  const url = await freshDatabase(t);
  const before = await start(t, { ...bank, consumers: [history] }, { url });
  await before.pool.query('insert into log_partitions (partition) select generate_series(32, 63)');
  const after = await start(t, { ...bank, consumers: [history] }, { url });
  for (let i = 0; i < 60; i++) await deposit(after, `a${i}`, 1);
  await settled(after);
  assert.equal(await count(after, 'select count(*) as n from history'), 60);
  assert.ok((await count(after, 'select count(*) as n from events where partition > 31')) > 0);
});

test('a reactor added later does not react to the past, unless told to', async (t) => {
  const url = await freshDatabase(t);
  const before = await start(t, { ...bank, consumers: [] }, { url });
  for (let i = 0; i < 5; i++) await deposit(before, 'a', 1);
  const reacted = { now: 0, beginning: 0 };
  const make = (startFrom: 'now' | 'beginning') => defineReactor({ name: startFrom, startFrom, handlers: [on(deposited, () => void reacted[startFrom]++)] });
  const after = await start(t, { ...bank, consumers: [make('now'), make('beginning')] }, { url });
  await deposit(after, 'a', 1);
  await settled(after);
  assert.deepEqual(reacted, { now: 1, beginning: 6 });
});

test('raising the revision rebuilds a projection while readers keep seeing the old one', async (t) => {
  const url = await freshDatabase(t);
  const old = await start(t, { ...bank, consumers: [history] }, { url });
  for (let i = 0; i < 30; i++) await deposit(old, `a${i % 3}`, 1);
  await settled(old);

  let lowest = Infinity;
  let watching = true;
  const reader = (async () => { while (watching) lowest = Math.min(lowest, await count(old, 'select count(*) as n from history')); })();
  const slower = { ...history, revision: 2, handlers: [on([deposited, withdrawn], async (e, { db }: { db: import('../src/core/index.ts').Db }) => { await db.query(`insert into history values ($1, $2, 'rebuilt')`, [e.stream, e.seq]); await sleep(5); })] };
  const upgraded = await start(t, { ...bank, consumers: [slower] }, { url });
  watching = false;
  await reader;
  assert.equal(lowest, 30, 'nobody ever saw it empty');
  assert.equal(await count(upgraded, `select count(*) as n from history where type = 'rebuilt'`), 30);

  // The old process is still running, but the cursor is no longer its to move.
  await deposit(old, 'a0', 1);
  await settled(upgraded);
  assert.equal(await count(upgraded, `select count(*) as n from history where type = 'rebuilt'`), 31);
});

test('having a look with newer code upgrades nothing', async (t) => {
  const url = await freshDatabase(t);
  await assert.rejects(start(t, bank, { url, work: false, justLooking: true }), /has not been started on this database yet/);
  const running = await start(t, { ...bank, consumers: [history] }, { url });
  const look = await start(t, { ...bank, consumers: [{ ...history, revision: 2 }] }, { url, work: false, justLooking: true });
  assert.equal((await new Ops(look).overview()).consumers[0]!.behind, 0);
  await deposit(running, 'a', 1);
  await settled(running);
  assert.equal(await count(running, 'select count(*) as n from history'), 1);
});

test('older code refuses to run a consumer that newer code has taken over, until it is told to', async (t) => {
  const url = await freshDatabase(t);
  await start(t, { ...bank, consumers: [{ ...history, revision: 3 }] }, { url, work: false });
  const older = await start(t, { ...bank, consumers: [history] }, { url });
  await deposit(older, 'a', 1);
  await sleep(100);
  assert.equal(await count(older, 'select count(*) as n from history'), 0);
  assert.match((await new Ops(older).overview()).consumers[0]!.refused!, /revision 3/);
  assert.deepEqual(await new Ops(older).takeBack(), ['history']);
  const again = await start(t, { ...bank, consumers: [history] }, { url });
  await settled(again);
  assert.equal(await count(again, 'select count(*) as n from history'), 1);
});

test('a consumer that is no longer in the code is named, and can be forgotten', async (t) => {
  const url = await freshDatabase(t);
  await start(t, { ...bank, consumers: [history] }, { url, work: false });
  const without = await start(t, { ...bank, consumers: [] }, { url });
  await deposit(without, 'a', 1);
  const ops = new Ops(without);
  assert.match((await ops.overview()).consumers[0]!.refused!, /no longer in the code/);
  await assert.rejects(new Ops(await start(t, { ...bank, consumers: [history] }, { url, work: false })).forget('history'), /still in the code/);
  await ops.forget('history');
  assert.deepEqual((await ops.overview()).consumers, []);
});

test('a shared projection loses no update although all streams write to one row', async (t) => {
  const total = defineProjection({
    name: 'total',
    tables: ['total'],
    shared: true,
    handlers: [
      on(deposited, async (event, { db }) => {
        // Reading, computing here and writing back is the classic way to lose updates.
        const { rows } = await db.query<{ sum: number }>('select sum from total');
        await db.query('update total set sum = $1', [(rows[0]?.sum ?? 0) + event.data.amount]);
      }),
    ],
  });
  const b = await start(t, { ...bank, migrations: [...bank.migrations, { name: 't', sql: 'create table total (sum bigint not null); insert into total values (0)' }], consumers: [total] }, { work: 6 });
  await Promise.all(Array.from({ length: 300 }, (_, i) => deposit(b, `a${i}`, 2)));
  await settled(b);
  assert.equal(await count(b, 'select sum as n from total'), 600);
});

test('a "no" from the entity ends the matter: nothing is set aside, nothing is tried again', async (t) => {
  let asked = 0;
  const greedy = defineReactor({ name: 'greedy', handlers: [on(deposited, (e) => { asked++; return [{ command: account.cmd(e.stream.slice('account/'.length), 'withdraw', { amount: 1_000 }) }]; })] });
  const b = await start(t, { ...bank, consumers: [greedy] });
  await deposit(b, 'a', 1);
  await settled(b);
  assert.equal(asked, 1);
  assert.deepEqual(await new Ops(b).parked(), []);
  assert.equal((await b.state(account, 'a')).state.balance, 1);
});

test('a page can wait until a projection has seen what its reader just did', async (t) => {
  const b = await start(t, { ...bank, consumers: [history] });
  for (let i = 0; i < 20; i++) {
    await deposit(b, `a${i}`, 1);
    assert.equal(await b.caughtUp('history', 5_000), true);
    assert.equal(await count(b, 'select count(*) as n from history'), i + 1);
  }
  await assert.rejects(b.caughtUp('histroy', 100), /no consumer called/);
});
