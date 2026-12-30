import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineEvent, type Backbone, type LiveFrame, type Sink } from '../src/core/index.ts';
import { hash32 } from '../src/core/ids.ts';
import { account, bank, noteErased, opened, withdrawn } from './bank.ts';
import { freshDatabase, sleep, start, until } from './support.ts';

const ava = { id: 'ava', name: 'Ava', staff: false };
const omar = { id: 'omar', name: 'Omar', staff: false };
const run = (b: Backbone, command: 'open' | 'deposit' | 'withdraw', input: object) => b.command(account.cmd('a', command, input as never), { actor: 'user/ava', key: crypto.randomUUID() });

/** A receiver that writes down what it gets, and can be made slow. */
function receiver() {
  const frames: LiveFrame[] = [];
  const state = { slow: false, release: () => {} };
  const sink: Sink = {
    send: (frame) => void frames.push(frame),
    keepingUp: () => !state.slow,
    drained: () => (state.slow ? new Promise((r) => (state.release = r)) : Promise.resolve()),
  };
  const seqs = () => frames.flatMap((f) => ('seq' in f && f.op !== 'synced' ? [f.seq] : []));
  return { frames, sink, state, seqs };
}

type Followed = ReturnType<typeof receiver> & { id: string };

const oneTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test('joining in the middle of a storm: every event exactly once, in order, from the first to the last', async (t) => {
  const url = await freshDatabase(t);
  const writer = await start(t, bank, { url, work: false });
  const reader = await start(t, bank, { url, work: false });
  await reader.follow();
  await run(writer, 'open', { owner: 'ava' });
  const storm = (async () => { for (let i = 0; i < 300; i++) await run(writer, i % 5 === 4 ? 'withdraw' : 'deposit', { amount: 1 }); })();
  const followers = [];
  for (let i = 0; i < 10; i++) {
    const r = receiver();
    await reader.live.follow('account/a', ava, { after: 0 }, r.sink);
    followers.push(r);
    await sleep(20);
  }
  await storm;
  for (const r of followers) {
    await until('the last event', () => r.seqs().at(-1) === 301);
    assert.deepEqual(r.seqs(), oneTo(301));
    assert.equal(r.frames.filter((f) => f.op === 'synced').length, 1);
    assert.equal(r.frames.filter((f) => f.op === 'hidden').length, 60, 'withdrawals are announced but not shown');
    assert.ok(!JSON.stringify(r.frames).includes('withdrawn'));
  }
});

test('a slow receiver is not flooded, and still gets everything', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.follow();
  await run(b, 'open', { owner: 'ava' });
  const r = receiver();
  await b.live.follow('account/a', ava, { after: 0 }, r.sink);
  await until('the start', () => r.frames.some((f) => f.op === 'synced'));
  r.state.slow = true;
  for (let i = 0; i < 51; i++) await run(b, 'deposit', { amount: 1 });
  await sleep(100);
  assert.equal(r.seqs().length, 1, 'nothing piles up while it is not keeping up');
  r.state.slow = false;
  r.state.release();
  await until('the rest', () => r.seqs().length === 52);
  assert.deepEqual(r.seqs(), oneTo(52));
});

test('only people with access can follow, and losing it takes effect at once', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.follow();
  await run(b, 'open', { owner: 'ava' });
  const stranger = receiver();
  assert.equal(await b.live.follow('account/a', omar, { after: 0 }, stranger.sink), undefined);
  assert.deepEqual(stranger.frames, [{ op: 'ended', stream: 'account/a', reason: 'no_access' }]);
  const nobody = receiver();
  assert.equal(await b.live.follow('account/none', omar, { after: 0 }, nobody.sink), undefined);

  const r = receiver();
  await b.live.follow('account/a', ava, { after: 0 }, r.sink);
  await until('the start', () => r.frames.some((f) => f.op === 'synced'));
  await run(b, 'open', { owner: 'omar' });
  await run(b, 'deposit', { amount: 1 });
  await until('the end', () => r.frames.at(-1)?.op === 'ended');
  await sleep(50);
  assert.deepEqual(r.seqs(), [1, 2]);
});

test('after a change of the rules, everybody is judged by the new ones, also where nothing happens any more', async (t) => {
  const url = await freshDatabase(t);
  const before = await start(t, bank, { url, work: false });
  await run(before, 'open', { owner: 'ava' });
  const strict = { ...account, revision: 2, evolve: (s, e) => ({ ...account.evolve(s, e), owner: 'nobody' }) } as typeof account;
  const after = await start(t, { ...bank, entities: [strict] }, { url, work: false });
  await after.follow();
  assert.equal((await after.state(strict, 'a')).state.owner, 'nobody');
  assert.equal(await after.live.follow('account/a', ava, { after: 0 }, receiver().sink), undefined);
  // And once the new code has written to it, the old code keeps its hands off.
  await run(after, 'deposit', { amount: 1 });
  await assert.rejects(before.state(account, 'a'), /newer code/);
});

test('an event that this version of the code cannot deal with does not stop the news for everybody else', async (t) => {
  const url = await freshDatabase(t);
  const writer = await start(t, bank, { url, work: false });
  // One it cannot fold, and one it cannot even bring into its new form.
  const next = defineEvent('account.deposited', z.object({ amount: z.number(), note: z.string().nullable() }), { version: 2, upcast: { 1: (data: { note: string | null }) => { if (data.note === 'unreadable') throw new Error('did not think of this'); return data; } } });
  const clumsy = { ...account, events: [opened, next, withdrawn, noteErased], evolve: (s: never, e: { type: string; data: { note?: string } }) => { if (e.data.note === 'strange') throw new Error('nor of this'); return account.evolve(s, e as never); } } as unknown as typeof account;
  const reader = await start(t, { ...bank, entities: [clumsy] }, { url, work: false });
  await reader.follow();
  const does = (id: string, command: 'open' | 'deposit', input: object) => writer.command(account.cmd(id, command, input as never), { actor: 'user/ava', key: crypto.randomUUID() });
  // Partitions are read in order, so the healthy one has to come after the others to be hurt by them.
  const inPartition = (p: number) => { for (let i = 0; ; i++) if (hash32(`account/x${i}`) % 32 === p) return `x${i}`; };
  const [strange, unreadable, fine] = [0, 1, 2].map((p) => ({ id: inPartition(p), ...receiver() })) as [Followed, Followed, Followed];
  for (const { id, frames, sink } of [strange, unreadable, fine]) {
    await does(id, 'open', { owner: 'ava' });
    await reader.live.follow(`account/${id}`, ava, { after: 0 }, sink);
    await until('the start', () => frames.some((f) => f.op === 'synced'));
  }
  await does(strange.id, 'deposit', { amount: 1, note: 'strange' });
  await does(unreadable.id, 'deposit', { amount: 1, note: 'unreadable' });
  for (let i = 0; i < 3; i++) await does(fine.id, 'deposit', { amount: 1 });
  await until('the others to go on', () => fine.seqs().length === 4);
  assert.deepEqual([strange.seqs(), strange.frames.at(-1)], [[1], { op: 'reset', stream: `account/${strange.id}` }]);
});

test('a client that remembers something else than the log is told to start over', async (t) => {
  const b = await start(t, bank, { work: false });
  await b.follow();
  await run(b, 'open', { owner: 'ava' });
  await run(b, 'deposit', { amount: 1 });
  const [first] = await b.log.readStream(b.pool, 'account/a', 0, 1);
  const follow = async (after: number, afterId?: string) => { const r = receiver(); const f = await b.live.follow('account/a', ava, { after, afterId }, r.sink); return f ? 'followed' : r.frames[0]!.op; };
  assert.equal(await follow(1, first!.id), 'followed');
  assert.equal(await follow(1, crypto.randomUUID()), 'reset', 'another event stands there: the database was restored');
  assert.equal(await follow(9), 'reset', 'it knows of events that do not exist');
});

test('signals reach followers in other processes; a lost notification costs time, not events', async (t) => {
  const url = await freshDatabase(t);
  const one = await start(t, bank, { url, work: false });
  const two = await start(t, bank, { url, work: false });
  await two.follow();
  await run(one, 'open', { owner: 'ava' });
  const r = receiver();
  await two.live.follow('account/a', ava, { after: 0 }, r.sink);
  await until('the start', () => r.frames.some((f) => f.op === 'synced'));
  one.wake.signal({ stream: 'account/a', kind: 'typing', data: { who: 'omar' } });
  one.wake.signal({ stream: 'account/a', kind: 'novel', data: 'x'.repeat(9_000) });
  await until('the signal', () => r.frames.some((f) => f.op === 'signal'));
  assert.equal(r.frames.filter((f) => f.op === 'signal').length, 1);

  await one.pool.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'event-backbone listener'`);
  await run(one, 'deposit', { amount: 1 });
  await until('the event, without any notification', () => r.seqs().length === 2);
  await sleep(400);
  one.wake.signal({ stream: 'account/a', kind: 'typing', data: { who: 'omar' } });
  await until('the listener to be back', () => r.frames.filter((f) => f.op === 'signal').length === 2);
});
