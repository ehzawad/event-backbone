import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Backbone, defineEvent, defineProjection, defineReactor, on, Ops } from '../src/core/index.ts';
import { hash32 } from '../src/core/ids.ts';
import { account, bank, deposited, history, noteErased, opened, withdrawn } from './bank.ts';
import { atEnd, freshDatabase, settled, sleep, start, until } from './support.ts';

// What happens when a handler fails, hangs, or takes the process with it.

const as = (key: string) => ({ actor: 'user/ava', key });
const deposit = (b: Backbone, id: string, amount: number, note?: string) => b.command(account.cmd(id, 'deposit', { amount, ...(note ? { note } : {}) }), as(crypto.randomUUID()));
const count = async (b: Backbone, sql: string) => (await b.pool.query<{ n: number }>(sql)).rows[0]!.n;

test('a poison event holds up its own stream and nobody else, and is caught up with once the cause is gone', async (t) => {
  let broken = true;
  const picky = defineProjection({
    name: 'picky',
    tables: ['history'],
    handlers: [
      on(deposited, async (event, { db }) => {
        if (broken && event.data.note === 'poison') throw new Error('cannot digest this');
        // Written to the database and not to a variable: a batch that fails is undone and done again.
        await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
      }),
    ],
  });
  const b = await start(t, { ...bank, consumers: [picky] }, { work: 1, consumers: { retryDelaysMs: [30, 60, 100] } });
  const handled = async (like: string) => (await b.pool.query<{ e: string }>(`select stream || '#' || seq as e from history where stream like $1 order by stream, seq`, [`account/${like}`])).rows.map((r) => r.e);
  await deposit(b, 'sick', 1);
  await deposit(b, 'sick', 1, 'poison');
  await deposit(b, 'sick', 1);
  for (let i = 0; i < 10; i++) await deposit(b, `well${i}`, 1);
  await until('the healthy streams to be handled', async () => (await handled('well%')).length === 10);
  await until('the poison event to be given up', async () => (await new Ops(b).parked())[0]?.dead);
  await deposit(b, 'sick', 1);
  await settled(b);

  assert.deepEqual(await handled('sick'), ['account/sick#1'], 'nothing overtakes the poison event');
  const [parked] = await new Ops(b).parked();
  assert.equal(parked!.seq, 2);
  assert.equal(parked!.attempts, 4);
  assert.equal(parked!.waiting, 2);
  assert.match(parked!.last_error, /cannot digest/);

  broken = false;
  assert.equal(await new Ops(b).redrive('picky', 'account/sick'), 1);
  await until('the sick stream to catch up', async () => (await handled('sick')).length === 4);
  assert.deepEqual(await new Ops(b).parked(), []);
});

test('an operator can skip the event that blocks a stream', async (t) => {
  const seen: number[] = [];
  const picky = defineProjection({ name: 'picky', tables: [], handlers: [on(deposited, (e) => { if (e.data.note === 'poison') throw new Error('never'); seen.push(e.seq); })] });
  const b = await start(t, { ...bank, consumers: [picky] }, { work: 2, consumers: { retryDelaysMs: [] } });
  await deposit(b, 'a', 1, 'poison');
  await deposit(b, 'a', 1);
  await until('it to be given up', async () => (await new Ops(b).parked())[0]?.waiting === 1);
  assert.equal(await new Ops(b).skip('picky', 'account/a', 1), 1);
  await until('the rest', () => seen.length === 1);
  assert.deepEqual(seen, [2]);
});

test('when every event fails, the code is at fault: nothing more is set aside, and it recovers by itself', async (t) => {
  let deployed = false;
  let handled = 0;
  const b = await start(t, {
    ...bank,
    consumers: [defineProjection({ name: 'typo', tables: [], handlers: [on(deposited, async (_e, { db }) => { if (!deployed) await db.query('select no_such_column from history'); handled++; })] })],
  }, { work: 2, consumers: { retryDelaysMs: [50, 50, 50, 50, 50, 50, 50, 50, 50, 50], suspectAfter: 3, suspectPauseMs: 400 } });
  await Promise.all(Array.from({ length: 60 }, (_, i) => deposit(b, `a${i}`, 1)));
  await sleep(1_000);
  const parked = (await new Ops(b).parked()).length;
  assert.ok(parked <= 3, `${parked} streams were set aside`);
  assert.equal(handled, 0);
  deployed = true;
  await until('everything to be handled after the fix', () => handled === 60, 15_000);
  assert.deepEqual(await new Ops(b).parked(), []);
});

test('a handler that never comes back does not take the others with it', async (t) => {
  const stuck = defineProjection({
    name: 'stuck',
    tables: ['history'],
    handlers: [
      on(deposited, async (event, { db }) => {
        if (event.data.note === 'poison') await new Promise(() => {});
        await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
      }),
    ],
  });
  const b = await start(t, { ...bank, consumers: [stuck] }, { work: 2, consumers: { retryDelaysMs: [], handlerMs: 300 } });
  await deposit(b, 'victim', 1, 'poison');
  for (let i = 0; i < 20; i++) await deposit(b, `a${i}`, 1);
  await until('all the others', async () => (await count(b, 'select count(*) as n from history')) === 20);
  const [parked] = await until('it to be given up', async () => { const p = await new Ops(b).parked(); return p.length > 0 && p; });
  assert.match(parked!.last_error, /did not finish within 0.3 s/);
  await deposit(b, 'later', 1);
  await until('later events', async () => (await count(b, 'select count(*) as n from history')) === 21);
});

test('many poisoned streams at once do not starve the healthy ones', async (t) => {
  const picky = defineProjection({
    name: 'picky',
    tables: ['history'],
    handlers: [
      on(deposited, async (event, { db }) => {
        if (event.data.note === 'poison') throw new Error('never');
        await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
      }),
    ],
  });
  const b = await start(t, { ...bank, consumers: [picky] }, { work: false, consumers: { retryDelaysMs: [], suspectAfter: 3, suspectPauseMs: 50 } });
  // The poisoned ones are older, so they are always first in line.
  for (let i = 0; i < 12; i++) await deposit(b, `sick${i}`, 1, 'poison');
  for (let i = 0; i < 12; i++) await deposit(b, `well${i}`, 1);
  b.work({ consumers: 2 });
  await until('all the healthy ones', async () => (await count(b, `select count(*) as n from history where stream like 'account/well%'`)) === 12, 10_000);
  await until('all the poisoned ones to be set aside', async () => { if (Math.random() < 0.2) await deposit(b, `more${Math.floor(Math.random() * 40)}`, 1); return (await new Ops(b).parked()).length === 12; }, 10_000);
});

test('not even for a moment: with default settings, a healthy stream does not wait for six poisoned ones', async (t) => {
  const picky = defineReactor({ name: 'picky', handlers: [on(deposited, (e) => { if (e.data.note === 'poison') throw new Error('never'); return e.stream === 'account/till' ? [] : [{ command: account.cmd('till', 'deposit', { amount: 1 }) }]; })] });
  const b = await start(t, { ...bank, consumers: [picky] });
  // One per partition, so that the healthy one is not behind any of them.
  const taken = new Set<number>();
  const free = (name: string) => { for (let i = 0; ; i++) { const p = hash32(`account/${name}${i}`) % 32; if (!taken.has(p)) { taken.add(p); return `${name}${i}`; } } };
  taken.add(hash32('account/till') % 32);
  for (let i = 0; i < 6; i++) await deposit(b, free('sick'), 1, 'poison');
  await sleep(500);
  const at = Date.now();
  await deposit(b, free('well'), 1);
  await until('the healthy one', async () => (await b.state(account, 'till')).state.balance > 0);
  assert.ok(Date.now() - at < 2_500, `took ${Date.now() - at} ms`);
  await until('the poisoned ones to be set aside', async () => (await new Ops(b).parked()).length === 6);
});

test('an event that kills every worker that touches it is set aside', async (t) => {
  const url = await freshDatabase(t);
  const b = await start(t, { ...bank, consumers: [defineProjection({ name: 'deadly', tables: ['history'], handlers: [on(deposited, () => {})] })] }, { url, work: false });
  await deposit(b, 'victim', 1, 'poison');
  for (const id of ['a', 'b', 'c', 'd']) {
    await deposit(b, id, 1, 'slow');
    await b.command(account.cmd(id, 'split', { parts: Array(99).fill(1) as number[] }), as(crypto.randomUUID()));
  }

  // Something that starts it again whenever it dies, as every process manager does.
  let deaths = 0;
  let done = false;
  let child: ChildProcess;
  const run = () => {
    child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/deadly-worker.ts', import.meta.url)), url], { stdio: 'inherit' });
    child.once('exit', () => {
      if (done) return;
      deaths++;
      run();
    });
  };
  atEnd(t, () => {
    done = true;
    child.kill('SIGKILL');
  });
  run();
  await until('all the harmless events to be handled', async () => (await count(b, 'select count(*) as n from history')) === 400, 30_000);
  const [parked] = await until('the deadly event to be set aside', async () => { const p = await new Ops(b).parked(); return p.length > 0 && p; }, 30_000);
  await sleep(1_500);
  done = true;
  assert.equal(parked!.stream, 'account/victim');
  assert.match(parked!.last_error, /worker died 3 times/);
  assert.equal(deaths, 3, 'and that is the end of it');
  const all = await new Ops(b).parked();
  assert.deepEqual(all.map((p) => [p.stream, p.dead]), [['account/victim', true]], 'nobody else is blamed');
});

test('losing the connection again and again is not held against an event', async (t) => {
  let cuts = 5;
  const b = await start(t, { ...bank, consumers: [defineProjection({ name: 'unlucky', tables: ['history'], handlers: [on(deposited, async (event, { db }) => {
    if (cuts > 0 && cuts-- > 0) await db.query('select pg_terminate_backend(pg_backend_pid())');
    await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
  })] })] });
  await deposit(b, 'a', 1);
  await until('it to be handled', async () => (await count(b, 'select count(*) as n from history')) === 1, 15_000);
  assert.deepEqual(await new Ops(b).parked(), []);
});

test('a race that is lost at the last attempt does not count as a failure', async (t) => {
  let runs = 0;
  const b = await start(t, { ...bank, consumers: [defineProjection({ name: 'racing', tables: [], handlers: [on(deposited, () => {
    runs++;
    if (runs === 1) throw new Error('first');
    if (runs === 2) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
  })] })] }, { consumers: { retryDelaysMs: [30] } });
  await deposit(b, 'a', 1);
  await until('the third attempt', () => runs === 3);
  await settled(b);
  assert.deepEqual(await new Ops(b).parked(), []);
});

/** Another account in the same partition. */
const neighbour = (of: string) => { for (let i = 0; ; i++) if (hash32(`account/n${i}`) % 32 === hash32(`account/${of}`) % 32) return `n${i}`; };

test('a stream that has a lot to catch up with does not hold up its neighbours', async (t) => {
  let broken = true;
  const b = await start(t, { ...bank, consumers: [defineProjection({ name: 'p', tables: ['history'], handlers: [on(deposited, async (event, { db }) => {
    if (broken && event.data.note === 'poison') throw new Error('not yet');
    await sleep(1);
    await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
  })] })] }, { consumers: { retryDelaysMs: [] } });
  await deposit(b, 'busy', 1, 'poison');
  await until('it to be set aside', async () => (await new Ops(b).parked()).length === 1);
  for (let i = 0; i < 8; i++) await b.command(account.cmd('busy', 'split', { parts: Array(250).fill(1) as number[] }), as(crypto.randomUUID()));
  await settled(b);
  broken = false;
  await new Ops(b).redrive('p');
  const at = Date.now();
  await deposit(b, neighbour('busy'), 1);
  await until('the neighbour', async () => (await count(b, `select count(*) as n from history where stream like 'account/n%'`)) === 1);
  const took = Date.now() - at;
  const behind = (await new Ops(b).parked())[0]?.waiting ?? 0;
  assert.ok(behind > 500, `there is still a lot to catch up with (${behind}) when the neighbour is done, after ${took} ms`);
  await until('the rest', async () => (await count(b, `select count(*) as n from history where stream = 'account/busy'`)) === 2_001, 15_000);
  const { rows } = await b.pool.query<{ ok: boolean }>(`select max(seq) = 2001 and count(*) = 2001 as ok from history where stream = 'account/busy'`);
  assert.ok(rows[0]!.ok);
  assert.deepEqual(await new Ops(b).parked(), []);
});

test('skipping twice does not take the next event along', async (t) => {
  const b = await start(t, { ...bank, consumers: [defineProjection({ name: 'p', tables: [], handlers: [on(deposited, () => { throw new Error('never'); })] })] }, { consumers: { retryDelaysMs: [] } });
  await deposit(b, 'a', 1);
  await until('it to be given up', async () => (await new Ops(b).parked())[0]?.dead);
  await deposit(b, 'a', 1);
  await until('the next one to queue up', async () => (await new Ops(b).parked())[0]?.waiting === 1);
  await b.close(0);
  const ops = new Ops(await start(t, { ...bank, consumers: [] }, { url: String(b.pool.options.connectionString), work: false }));
  assert.deepEqual([await ops.skip('p', 'account/a', 1), await ops.skip('p', 'account/a', 1)], [1, 0]);
  assert.equal((await ops.parked()).length, 1);
});

test('an old event that cannot be brought into its new form hurts nobody else', async (t) => {
  const url = await freshDatabase(t);
  const old = await start(t, bank, { url, work: false });
  for (let i = 0; i < 40; i++) await deposit(old, `a${i}`, 1, i === 7 ? 'poison' : undefined);
  // The next version of the code gives this event a new field, and stumbles over one of the old ones.
  const next = defineEvent('account.deposited', z.object({ amount: z.number(), note: z.string().nullable(), currency: z.string() }), {
    version: 2,
    upcast: { 1: (data: { amount: number; note: string | null }) => { if (data.note) throw new Error('did not think of this'); return { ...data, currency: 'EUR' }; } },
  });
  const seen: string[] = [];
  const b = await start(t, { ...bank, entities: [{ ...account, events: [opened, next, withdrawn, noteErased] } as unknown as typeof account], consumers: [defineProjection({ name: 'p', tables: [], handlers: [on(next, (e) => void seen.push(e.data.currency))] })] }, { url, consumers: { retryDelaysMs: [] } });
  await until('the others', () => new Set(seen).size === 1 && seen.length >= 39);
  assert.deepEqual((await until('it to be set aside', async () => { const p = await new Ops(b).parked(); return p.length > 0 && p; })).map((p) => [p.stream, p.dead]), [['account/a7', true]]);
});

test('a rebuild sets aside what cannot be handled, and is called off if nothing can', async (t) => {
  const url = await freshDatabase(t);
  const old = await start(t, { ...bank, consumers: [history] }, { url });
  for (let i = 0; i < 12; i++) await deposit(old, `a${i % 4}`, 1, i === 5 ? 'poison' : undefined);
  await settled(old);
  await old.close(0);
  const version = (revision: number, handle: (note: string | null) => void) => ({ ...history, revision, handlers: [on(deposited, async (e, { db }: { db: import('../src/core/index.ts').Db }) => { handle(e.data.note); await db.query(`insert into history values ($1, $2, $3)`, [e.stream, e.seq, `v${revision}`]); })] });

  const second = await start(t, { ...bank, consumers: [version(2, (note) => { if (note) throw new Error('cannot digest this'); })] }, { url, work: false });
  assert.deepEqual((await second.pool.query('select stream, seq from history order by stream, seq')).rows.length, 10, 'one failed and one waits behind it');
  assert.deepEqual((await new Ops(second).parked()).map((p) => [p.stream, p.seq, p.waiting]), [['account/a1', 2, 1]]);

  await assert.rejects(start(t, { ...bank, consumers: [version(3, () => { throw new Error('typo'); })] }, { url, work: false }), /called off and nothing was changed/);
  assert.equal(await count(second, `select count(*) as n from history where type = 'v2'`), 10);
});

