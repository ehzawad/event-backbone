import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineEntity, defineEvent, defineReactor, defineTask, GiveUp, on, Ops, RetryAfter, timer, type Backbone, type TaskContext, type TaskDefinition } from '../src/core/index.ts';
import { fragileLine, freshDatabase, settled, sleep, start, until } from './support.ts';

// A job that is asked for, worked on outside the database, and hears how it went.
const requested = defineEvent('job.requested', z.object({ input: z.string() }));
const cancelled = defineEvent('job.cancelled', z.object({}));
const heard = defineEvent('job.heard', z.object({ what: z.string() }));
const job = defineEntity({
  name: 'job',
  events: [requested, cancelled, heard],
  initial: () => ({ heard: [] as string[], closed: false }),
  evolve: (s, e) => (e.type === 'job.heard' ? { ...s, heard: [...s.heard, e.data.what] } : e.type === 'job.cancelled' ? { ...s, closed: true } : s),
  commands: {
    request: (_s, input: { input: string }) => [requested(input)],
    cancel: () => [cancelled({})],
    hear: (_s, input: { what: string }) => {
      if (deaf.has(input.what)) throw new Error('the code that takes the result has a bug');
      return [heard(input)];
    },
  },
});
const deaf = new Set<string>();

type Input = { id: string; input: string };
function jobs(work: (input: Input, ctx: TaskContext) => Promise<string>, options: Partial<TaskDefinition<Input, string>> = {}) {
  const task = defineTask<Input, string>({
    kind: 'work',
    concurrency: 4,
    attempts: 3,
    backoff: { firstMs: 10, maxMs: 50 },
    timeoutMs: 5_000,
    whenLost: 'retry',
    run: work,
    done: (input, output) => job.cmd(input.id, 'hear', { what: `done:${output}` }),
    failed: (input, failure) => job.cmd(input.id, 'hear', { what: `failed:${failure.reason}` }),
    ...options,
  });
  const reactor = defineReactor({
    name: 'jobs',
    handlers: [
      on(requested, (e) => [task.with({ id: e.stream.slice(4), input: e.data.input }, { scope: e.stream })]),
      on(cancelled, (e) => [{ cancel: e.stream }]),
    ],
  });
  return { entities: [job], consumers: [reactor], tasks: [task], migrations: [] };
}

const request = (b: Backbone, id: string, input = '') => b.command(job.cmd(id, 'request', { input }), { actor: 'user/ava', key: `${id}/request` });
const hears = async (b: Backbone, id: string) => (await b.state(job, id)).state.heard;

test('a task runs, and its owner hears about it', async (t) => {
  const b = await start(t, jobs(async (i) => i.input.toUpperCase()));
  await request(b, '1', 'hello');
  await until('the answer', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['done:HELLO']);
});

test('a failing task is tried again under the same id, and its owner is told in the meantime', async (t) => {
  const ids = new Set<string>();
  const b = await start(t, jobs(async (_i, ctx) => { ids.add(ctx.id); if (ctx.attempt < 3) throw new Error('not yet'); return `attempt ${ctx.attempt}`; }, { delayed: (i, info) => (info.attempt === 2 ? job.cmd(i.id, 'hear', { what: 'still trying' }) : undefined) }));
  await request(b, '1');
  await until('the answer', async () => (await hears(b, '1')).length === 2);
  assert.deepEqual(await hears(b, '1'), ['still trying', 'done:attempt 3']);
  assert.equal(ids.size, 1, 'the id is what outside services recognise a repeat by');
});

test('a task goes on even if its owner cannot be told of the delay', async (t) => {
  deaf.add('still trying');
  const b = await start(t, jobs(async (_i, ctx) => { if (ctx.attempt < 3) throw new Error('not yet'); return `attempt ${ctx.attempt}`; }, { delayed: (i) => job.cmd(i.id, 'hear', { what: 'still trying' }) }));
  await request(b, '1');
  await until('the answer', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['done:attempt 3']);
});

test('when all attempts are used up, or trying again cannot help, the owner hears that too', async (t) => {
  let runs = 0;
  const b = await start(t, jobs(async (i) => { runs++; throw i.input === 'hopeless' ? new GiveUp('card declined') : new Error('down'); }));
  await request(b, 'a');
  await request(b, 'b', 'hopeless');
  await until('both answers', async () => (await hears(b, 'a')).length + (await hears(b, 'b')).length === 2);
  assert.deepEqual(await hears(b, 'a'), ['failed:exhausted']);
  assert.deepEqual(await hears(b, 'b'), ['failed:error']);
  assert.equal(runs, 4);
});

test('a service that says how long to wait is not asked before that', async (t) => {
  const at: number[] = [];
  const b = await start(t, jobs(async () => { at.push(Date.now()); if (at.length === 1) throw new RetryAfter(400, 'slow down'); return 'ok'; }));
  await request(b, '1');
  await until('the answer', async () => (await hears(b, '1')).length === 1);
  assert.ok(at[1]! - at[0]! >= 395, `asked again after ${at[1]! - at[0]!} ms`);
});

test('a worker that lost its lease cannot record a second outcome', async (t) => {
  const url = await freshDatabase(t);
  const answers: ((v: string) => void)[] = [];
  const app = jobs(() => new Promise((resolve) => answers.push(resolve)));
  const slow = await start(t, app, { url, tasks: { leaseMs: 200, heartbeatMs: 60_000, reapMs: 60_000 } });
  // It sends no sign of life and hears nothing, like a machine that has lost the network. Only the fence is left.
  slow.tasks.beat = async () => {};
  await request(slow, '1');
  await until('the first worker to start', () => answers.length === 1);
  await start(t, app, { url, tasks: { leaseMs: 5_000, heartbeatMs: 500, reapMs: 50 } });
  await until('another worker to take over', () => answers.length === 2);
  answers[0]!('the ghost');
  await sleep(150);
  assert.deepEqual(await hears(slow, '1'), []);
  answers[1]!('the successor');
  await until('the answer', async () => (await hears(slow, '1')).length === 1);
  await sleep(100);
  assert.deepEqual(await hears(slow, '1'), ['done:the successor']);
});

test('what must not be done twice is not done twice: the owner hears "unknown", and the truth if it still comes', async (t) => {
  const url = await freshDatabase(t);
  const answers: ((v: string) => void)[] = [];
  const app = jobs(() => new Promise((resolve) => answers.push(resolve)), { whenLost: 'report' });
  const slow = await start(t, app, { url, tasks: { leaseMs: 200, heartbeatMs: 60_000, reapMs: 60_000 } });
  slow.tasks.beat = async () => {};
  await request(slow, '1');
  await until('the worker to start', () => answers.length === 1);
  await start(t, app, { url, tasks: { leaseMs: 5_000, heartbeatMs: 500, reapMs: 50 } });
  await until('the owner to hear', async () => (await hears(slow, '1')).length === 1);
  assert.deepEqual(await hears(slow, '1'), ['failed:lost']);
  await sleep(200);
  assert.equal(answers.length, 1, 'nobody ran it again');
  answers[0]!('sent after all');
  await until('the late truth', async () => (await hears(slow, '1')).length === 2);
  assert.deepEqual(await hears(slow, '1'), ['failed:lost', 'done:sent after all']);
});

test('a worker that was frozen in the middle of it still tells the truth afterwards, be it a yes or a no', async (t) => {
  const url = await freshDatabase(t);
  const answers: Record<string, { yes: (v: string) => void; no: (e: Error) => void }> = {};
  const app = jobs((i) => new Promise((yes, no) => (answers[i.id] = { yes, no })), { whenLost: 'report' });
  const frozen = await start(t, app, { url, tasks: { leaseMs: 200, heartbeatMs: 60_000, reapMs: 60_000 } });
  const beat = frozen.tasks.beat.bind(frozen.tasks);
  frozen.tasks.beat = async () => {};
  await request(frozen, 'a');
  await request(frozen, 'b');
  await until('both to start', () => Object.keys(answers).length === 2);
  await start(t, app, { url, tasks: { leaseMs: 5_000, heartbeatMs: 500, reapMs: 50 } });
  await until('both owners to hear', async () => (await hears(frozen, 'a')).length + (await hears(frozen, 'b')).length === 2);
  // It wakes up, and the first thing it notices is how long it has been away.
  await beat();
  answers.a!.yes('sent');
  answers.b!.no(new GiveUp('refused'));
  await until('the late truth', async () => (await hears(frozen, 'a')).length + (await hears(frozen, 'b')).length === 4);
  assert.deepEqual([await hears(frozen, 'a'), await hears(frozen, 'b')], [['failed:lost', 'done:sent'], ['failed:lost', 'failed:error']]);
});

test('if the line for signs of life goes dead, tasks still get done, and none of them twice', async (t) => {
  const line = await fragileLine(t, await freshDatabase(t));
  const runs: string[] = [];
  let finish = () => {};
  const b = await start(t, jobs((i) => { runs.push(i.id); return i.input === 'long' ? new Promise((r) => (finish = () => r('at last'))) : Promise.resolve('quick'); }), { url: line.url, tasks: { leaseMs: 2_000, heartbeatMs: 100, reapMs: 100 } });
  await request(b, '1', 'long');
  await until('the line to be there and to go dead', () => line.silence('event-backbone heartbeat') === 1);
  await request(b, '2');
  await until('the second task', async () => (await hears(b, '2')).length === 1);
  await sleep(3_000);
  finish();
  await until('the first task', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(runs, ['1', '2']);
});

test('an error that leaves the outcome open counts as unknown too, unless the service clearly refused', async (t) => {
  let runs = 0;
  const b = await start(t, jobs(async (i, ctx) => { runs++; if (i.input === 'broke off') throw new Error('socket hang up'); if (ctx.attempt === 1) throw new RetryAfter(10, '429'); return 'ok'; }, { whenLost: 'report' }));
  await request(b, 'a', 'broke off');
  await request(b, 'b', 'refused');
  await until('both answers', async () => (await hears(b, 'a')).length + (await hears(b, 'b')).length === 2);
  assert.deepEqual([await hears(b, 'a'), await hears(b, 'b')], [['failed:lost'], ['done:ok']]);
  assert.equal(runs, 3);
});

test('cancelling stops what is running and what is waiting', async (t) => {
  const aborted: string[] = [];
  const b = await start(t, jobs((i, ctx) => new Promise((_resolve, rejectWith) => ctx.signal.addEventListener('abort', () => { aborted.push(i.id); rejectWith(new Error('stopped')); })), { concurrency: 1 }));
  await request(b, 'running');
  await until('it to run', () => b.tasks.running === 1);
  await request(b, 'waiting');
  const cancel = async (id: string) => {
    await b.command(job.cmd(id, 'cancel', {}), { actor: 'user/ava', key: `${id}/cancel` });
    await until(`${id} to be called off`, async () => (await b.pool.query(`select 1 from tasks where scope = $1 and status = 'cancelled'`, [`job/${id}`])).rowCount === 1);
  };
  // The waiting one first. The other way round it would get the free slot, and be stopped only after it had begun.
  await cancel('waiting');
  await cancel('running');
  await until('the running one to be aborted', () => aborted.length > 0);
  await settled(b);
  assert.deepEqual(aborted, ['running']);
  assert.deepEqual([await hears(b, 'running'), await hears(b, 'waiting')], [[], []]);
});

test('a finished piece of work is not repeated because its owner cannot take the result yet', async (t) => {
  let runs = 0;
  deaf.add('done:expensive');
  const b = await start(t, jobs(async () => { runs++; return 'expensive'; }));
  await request(b, '1');
  await sleep(700);
  deaf.delete('done:expensive');
  await until('the answer', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['done:expensive']);
  assert.equal(runs, 1);
});

test('an owner that can never take a result is told that it is lost, and the result is kept for a person', async (t) => {
  let runs = 0;
  deaf.add('done:valuable');
  const b = await start(t, jobs(async () => { runs++; return 'valuable'; }), { tasks: { reportMs: 2 } });
  await request(b, '1');
  await until('the owner to hear', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['failed:lost']);
  const ops = new Ops(b);
  const [stuck] = await ops.stuckTasks();
  assert.match(stuck!.last_error, /has a bug/);
  // The mistake is found and corrected, and somebody presses the button.
  deaf.delete('done:valuable');
  assert.equal(await ops.retryTask(stuck!.id), true);
  await until('the late truth', async () => (await hears(b, '1')).length === 2);
  assert.deepEqual(await hears(b, '1'), ['failed:lost', 'done:valuable']);
  assert.equal(runs, 1);
});

test('what must not be done twice is not done again because its owner could not be told that it was lost', async (t) => {
  let runs = 0;
  deaf.add('failed:lost');
  const b = await start(t, jobs(async () => { runs++; throw new Error('socket hang up'); }, { whenLost: 'report' }), { tasks: { reportMs: 2 } });
  await request(b, '1');
  const ops = new Ops(b);
  const [stuck] = await until('it to get stuck', async () => { const s = await ops.stuckTasks(); return s.length > 0 && s; });
  deaf.delete('failed:lost');
  assert.equal(await ops.retryTask(stuck!.id), true);
  await until('the owner to hear', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['failed:lost']);
  assert.equal(runs, 1);
  assert.equal(await ops.retryTask('not an id'), false);
});

test('a worker that dies while it hands over a result does not turn it into an unknown one', async (t) => {
  deaf.add('done:kept');
  const b = await start(t, jobs(async () => 'kept', { whenLost: 'report' }), { tasks: { reportMs: 60_000, reapMs: 50 } });
  await request(b, '1');
  await until('the result to be kept', async () => (await b.pool.query(`select 1 from tasks where status = 'ready' and output is not null`)).rowCount === 1);
  deaf.delete('done:kept');
  await b.pool.query(`update tasks set status = 'running', lease_token = gen_random_uuid(), lease_until = now() - interval '1 second'`);
  await until('somebody to notice', async () => (await b.pool.query(`update tasks set run_at = now() where status = 'ready'`)).rowCount === 1);
  b.wake.nudge('tasks');
  await until('the owner to hear', async () => (await hears(b, '1')).length === 1);
  assert.deepEqual(await hears(b, '1'), ['done:kept']);
});

test('nor because the database is away at the moment the result comes in', async (t) => {
  let runs = 0;
  const answers: ((v: string) => void)[] = [];
  const b = await start(t, jobs(() => { runs++; return new Promise((resolve) => answers.push(resolve)); }));
  await request(b, '1');
  await until('it to run', () => runs === 1);
  const cut = () => b.pool.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`).catch(() => {});
  const cutting = setInterval(() => void cut(), 20);
  await sleep(60);
  answers[0]!('worth keeping');
  await sleep(400);
  clearInterval(cutting);
  await until('the answer', async () => (await hears(b, '1').catch(() => [])).length === 1);
  assert.deepEqual(await hears(b, '1'), ['done:worth keeping']);
  assert.equal(runs, 1);
});

test('timers fire, and one that comes too late is simply declined', async (t) => {
  const rung = defineEvent('alarm.rung', z.object({}));
  const set = defineEvent('alarm.set', z.object({}));
  const alarm = defineEntity({
    name: 'alarm',
    events: [set, rung],
    initial: () => ({ rung: 0 }),
    evolve: (s, e) => (e.type === 'alarm.rung' ? { rung: s.rung + 1 } : s),
    commands: { set: () => [set({})], ring: (s) => (s.rung > 0 ? [] : [rung({})]) },
  });
  const b = await start(t, { entities: [alarm], consumers: [defineReactor({ name: 'alarms', handlers: [on(set, () => [timer(alarm.cmd('1', 'ring', undefined), 300)])] })] });
  const at = Date.now();
  await b.command(alarm.cmd('1', 'set', undefined), { actor: 'user/ava', key: '1' });
  await b.command(alarm.cmd('1', 'set', undefined), { actor: 'user/ava', key: '2' });
  await until('the alarm', async () => (await b.state(alarm, '1')).state.rung > 0);
  assert.ok(Date.now() - at >= 295);
  await sleep(100);
  await settled(b);
  assert.equal((await b.state(alarm, '1')).state.rung, 1);
  assert.deepEqual(await new Ops(b).stuckTasks(), []);
});

test('a worker that is asked to stop hands its unfinished work back at once', async (t) => {
  const url = await freshDatabase(t);
  let started = 0;
  const first = await start(t, jobs((_i, ctx) => { started++; return new Promise((_r, rejectWith) => ctx.signal.addEventListener('abort', () => rejectWith(new Error('stopped')))); }), { url });
  await request(first, '1');
  await until('it to run', () => started === 1);
  await first.close(50);
  const at = Date.now();
  const second = await start(t, jobs(async (_i, ctx) => `attempt ${ctx.attempt}`), { url });
  await until('the answer', async () => (await hears(second, '1')).length === 1);
  assert.deepEqual(await hears(second, '1'), ['done:attempt 1'], 'the interrupted attempt was not counted');
  assert.ok(Date.now() - at < 5_000, 'nobody had to wait for a lease to run out');
});

test('finished tasks are cleared away after a week, unfinished ones never', async (t) => {
  const b = await start(t, jobs(async (i) => { if (i.input === 'wait') throw new RetryAfter(60_000, 'later'); return 'ok'; }));
  await request(b, 'done');
  await request(b, 'waiting', 'wait');
  await until('the answer', async () => (await hears(b, 'done')).length === 1);
  await until('the other to be put off', async () => (await b.pool.query(`select 1 from tasks where status = 'ready'`)).rowCount === 1);
  assert.equal(await b.tasks.tidy(), 0);
  await b.pool.query(`update tasks set created_at = now() - interval '30 days', finished_at = finished_at - interval '8 days'`);
  assert.equal(await b.tasks.tidy(), 1);
  assert.deepEqual((await b.pool.query('select status from tasks')).rows, [{ status: 'ready' }]);
});

test('a slow kind of task does not take the slots of another', async (t) => {
  const slow = jobs(() => new Promise(() => {}), { concurrency: 2 });
  const quick = defineTask<{ id: string }, string>({ kind: 'quick', concurrency: 2, attempts: 1, backoff: { firstMs: 1, maxMs: 1 }, timeoutMs: 1_000, whenLost: 'retry', run: async () => 'quick', done: (i) => job.cmd(i.id, 'hear', { what: 'quick' }) });
  const b = await start(t, { ...slow, tasks: [...slow.tasks, quick], consumers: [...slow.consumers, defineReactor({ name: 'quick', handlers: [on(requested, (e) => (e.data.input === 'q' ? [quick.with({ id: e.stream.slice(4) })] : []))] })] });
  for (let i = 0; i < 6; i++) await request(b, `s${i}`);
  await request(b, 'q', 'q');
  await until('the quick one', async () => (await hears(b, 'q')).includes('quick'));
  assert.equal(b.tasks.running, 2);
});
