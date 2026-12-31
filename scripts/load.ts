import { spawn } from 'node:child_process';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { LiveClient } from '../client/live.js';
import { Backbone } from '../src/core/index.ts';
import { createApp, partsFrom } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { issueToken } from '../src/http/auth.ts';

// How fast is it on this machine? One API, two workers and Postgres all share it with this script, so the numbers are
// on the low side. Takes about 40 seconds: npm run load

const server = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://backbone:backbone@127.0.0.1:54329/backbone');
const admin = new pg.Client({ connectionString: server.toString() });
await admin.connect();
const database = `load_${process.pid}`;
await admin.query(`create database ${database}`);
server.pathname = `/${database}`;
const PORT = 20_000 + (process.pid % 20_000);
const env = { ...process.env, DATABASE_URL: server.toString(), PORT: String(PORT), AUTH_SECRET: 'only-for-the-load-run-0123456789', PROVIDER_URL: 'http://127.0.0.1:1', PROVIDER_KEY: 'x', PROVIDER_WEBHOOK_SECRET: `whsec_${Buffer.from('only for the load test').toString('base64')}`, MAIL_URL: 'http://127.0.0.1:1', AGENT_MODEL: 'scripted' };
const config = readConfig(env);
const { conversation, agents: _, ...app } = createApp(config, partsFrom(config));
const backbone = await Backbone.open({ url: config.DATABASE_URL, app, connections: 32 });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const rows: Record<string, string | number>[] = [];
const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? NaN;
function report(what: string, count: number, seconds: number, times: number[], delivered: number[] = []): void {
  times.sort((a, b) => a - b);
  delivered.sort((a, b) => a - b);
  rows.push({ what, 'per second': Math.round(count / seconds), 'p50 (ms)': +at(times, 0.5).toFixed(1), 'p99 (ms)': +at(times, 0.99).toFixed(1), 'shown p50 (ms)': delivered.length ? +at(delivered, 0.5).toFixed(1) : '', 'shown p99 (ms)': delivered.length ? +at(delivered, 0.99).toFixed(1) : '' });
}

// 1. The core alone: decide, append and commit, one event per transaction.
{
  const streams = 2_000;
  const seconds = 8;
  const times: number[] = [];
  const actor = 'user/load';
  await Promise.all(Array.from({ length: 200 }, (_, i) => backbone.command(conversation.cmd(`core-${i}`, 'create', { title: 'x', members: [{ id: 'load', name: 'Load', role: 'member' }], agents: [] }), { actor, key: `create-${i}` })));
  const end = performance.now() + seconds * 1_000;
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (performance.now() < end) {
      const start = performance.now();
      await backbone.command(conversation.cmd(`core-${Math.floor(Math.random() * Math.min(streams, 200))}`, 'post', { text: 'hello there, how are you?', key: 'k', disappearsAfterMs: null }), { actor, key: crypto.randomUUID() });
      times.push(performance.now() - start);
    }
  }));
  report('core: commands, as fast as possible', times.length, seconds, times);
}

// How long two workers need to catch up with all of that, five consumers for every event.
const children = ['../src/api.ts', '../src/worker.ts', '../src/worker.ts'].map((s) => spawn(process.execPath, [fileURLToPath(new URL(s, import.meta.url))], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
for (;;) {
  if (await fetch(`http://127.0.0.1:${PORT}/readyz`).then((r) => r.ok, () => false)) break;
  await sleep(50);
}
{
  const { rows: [before] } = await backbone.pool.query<{ behind: number; events: number }>('select sum(p.head - c.position)::bigint as behind, (select sum(head) from log_partitions)::bigint as events from cursors c join log_partitions p using (partition)');
  const start = performance.now();
  await backbone.caughtUp('inbox', 60_000);
  const seconds = (performance.now() - start) / 1_000;
  rows.push({ what: `a projection catching up with ${before!.events} events`, 'per second': Math.round(before!.events / seconds) });
}

// 2. Over HTTP and out again over WebSockets, at a fixed rate and flat out.
const people = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, token: issueToken(config.AUTH_SECRET, { id: `p${i}`, name: `P${i}`, staff: false }, 3_600_000), conversation: '' }));
const post = (p: (typeof people)[number], path: string, body: unknown) =>
  fetch(`http://127.0.0.1:${PORT}${path}`, { method: 'POST', headers: { authorization: `Bearer ${p.token}`, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return (await r.json()) as { id: string };
  });
for (const p of people) p.conversation = (await post(p, '/v1/conversations', { title: 'load', agent: false })).id;
let delivered: number[] = [];
const clients = people.map((p) => {
  const client = new LiveClient({ url: `ws://127.0.0.1:${PORT}/v1/live`, token: p.token });
  client.follow(`conversation/${p.conversation}`, { after: 0 }, { onEvent: (e) => e.type === 'message.posted' && delivered.push(Date.now() - Number((e.data as { text: string }).text)) });
  return client;
});
await sleep(1_000);

async function chat(what: string, seconds: number, perSecond: number | undefined): Promise<void> {
  delivered = [];
  const times: number[] = [];
  const send = async (i: number) => {
    const p = people[i % people.length]!;
    const start = performance.now();
    await post(p, `/v1/conversations/${p.conversation}/messages`, { text: String(Date.now()) });
    times.push(performance.now() - start);
  };
  const end = performance.now() + seconds * 1_000;
  let i = 0;
  if (perSecond) {
    const open = new Set<Promise<void>>();
    const start = performance.now();
    while (performance.now() < end) {
      while (i < ((performance.now() - start) / 1_000) * perSecond) {
        const sending: Promise<void> = send(i++).finally(() => open.delete(sending));
        open.add(sending);
      }
      await sleep(2);
    }
    await Promise.all(open);
  } else {
    await Promise.all(Array.from({ length: 48 }, async () => { while (performance.now() < end) await send(i++); }));
  }
  await sleep(700);
  if (delivered.length !== times.length) console.log(`  ${what}: ${times.length} sent, ${delivered.length} shown`);
  report(what, times.length, seconds, times, delivered);
}
await chat('chat: 200 messages a second', 8, 200);
await chat('chat: as fast as possible', 8, undefined);

const { rows: [size] } = await backbone.pool.query<{ per_event: number }>(`select (pg_total_relation_size('events') / nullif((select count(*) from events), 0))::int as per_event`);
console.log(`\n${cpus().length} × ${cpus()[0]!.model.trim()}, Node ${process.versions.node}, Postgres ${(await admin.query('show server_version')).rows[0].server_version}, everything on this one machine\n`);
console.table(rows);
console.log(`"shown": from pressing send until it is on the other screen. ${size!.per_event} bytes per event on disk, indexes included.\n`);

for (const c of clients) c.close();
for (const c of children) c.kill('SIGKILL');
await backbone.close(0);
await admin.query(`drop database ${database} with (force)`);
await admin.end();
process.exit(0);
