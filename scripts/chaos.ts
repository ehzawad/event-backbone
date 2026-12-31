import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { ApiClient } from '../client/api.js';
import { LiveClient } from '../client/live.js';
import { BAD_DAY, startProvider } from '../demo/provider.ts';
import { Backbone, Ops } from '../src/core/index.ts';
import { createApp, partsFrom } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { issueToken } from '../src/http/auth.ts';
import { startSessionChaos } from './chaos-sessions.ts';

// Breaks the system in every way we know while people use it, waits until it has calmed down, and then compares
// what they wanted with what has happened.
//
//   npm run chaos                      30 seconds of it
//   npm run chaos -- --seconds 120
//   npm run chaos -- --sabotage random-keys    takes one protection away, to see that this test would notice

const { values: args } = parseArgs({ options: { seconds: { type: 'string', default: '30' }, customers: { type: 'string', default: '10' }, sabotage: { type: 'string' } } });
const SECONDS = Number(args.seconds);
const CUSTOMERS = Number(args.customers);
const root = new URL('..', import.meta.url);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const say = (text: string) => console.log(`${((Date.now() - began) / 1_000).toFixed(1).padStart(6)} s  ${text}`);
const began = Date.now();

// --- A database of its own, a provider on a bad day, two APIs and three workers --------------------------------------

const server = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://backbone:backbone@127.0.0.1:54329/backbone');
const admin = new pg.Client({ connectionString: server.toString() });
await admin.connect();
const database = `chaos_${process.pid}`;
await admin.query(`create database ${database}`);
server.pathname = `/${database}`;

const PORTS = [20_000 + (process.pid % 20_000), 40_001 + (process.pid % 20_000)];
const secret = `whsec_${Buffer.from('only for the chaos test').toString('base64')}`;
const provider = await startProvider({ webhookSecret: secret, faults: BAD_DAY });
let hook = 0;
// News from the provider goes to either API, whether it is up or not.
Object.defineProperty(provider, 'webhookUrl', { get: () => `http://127.0.0.1:${PORTS[hook++ % PORTS.length]}/hooks/provider` });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: server.toString(),
  AUTH_SECRET: 'only-for-the-chaos-run-0123456789',
  PROVIDER_URL: provider.url,
  PROVIDER_KEY: 'chaos',
  PROVIDER_WEBHOOK_SECRET: secret,
  MAIL_URL: `${provider.url}/mail`,
  SUPPORT_TEAM: 'omar:Omar',
  AGENT_MODEL: 'scripted',
  ...(args.sabotage ? { SABOTAGE: args.sabotage } : {}),
};
const config = readConfig(env);

class Proc {
  readonly name: string;
  readonly script: string;
  readonly extra: NodeJS.ProcessEnv;
  child!: ChildProcess;
  deaths = 0;
  done = false;

  constructor(name: string, script: string, extra: NodeJS.ProcessEnv = {}) {
    this.name = name;
    this.script = fileURLToPath(new URL(script, root));
    this.extra = extra;
    this.start();
  }
  start(): void {
    this.child = spawn(process.execPath, [this.script], { env: { ...env, ...this.extra }, stdio: ['ignore', process.env.VERBOSE ? 'inherit' : 'ignore', 'inherit', 'ipc'] });
    this.child.once('exit', () => {
      this.deaths++;
      if (!this.done) setTimeout(() => this.done || this.start(), 300);
    });
  }
  signal(name: NodeJS.Signals): void {
    this.child.kill(name);
  }
}
const { conversation: _, agents: __, ...app } = createApp(config, partsFrom(config));
const observer = await Backbone.open({ url: config.DATABASE_URL, app, connections: 3 });
const outside = await startSessionChaos(observer.pool, PORTS);
const sabotaged = args.sabotage ? './scripts/sabotage.ts' : undefined;
const apis = PORTS.map((port, i) => new Proc(`api ${i + 1}`, './src/api.ts', { PORT: String(port) }));
const workers = [1, 2, 3].map((n) => new Proc(`worker ${n}`, sabotaged ?? './src/worker.ts'));
const all = [...apis, ...workers];

// --- People ----------------------------------------------------------------------------------------------------------

/** What a customer wants, written down before anything is sent. The truth that everything is compared with. */
interface Wish {
  who: string;
  payment: { amount: number; id?: string };
  messages: string[];
}
const wishes: Wish[] = [];
const seen = new Map<string, { conversationId: string; seqs: number[]; texts: string[] }>();
let commands = 0;

async function customer(n: number): Promise<void> {
  const who = `customer-${n}`;
  const token = issueToken(env.AUTH_SECRET!, { id: who, name: who, staff: false }, 3_600_000);
  // Uses the APIs in turn, like behind a load balancer.
  const apiFor = () => new ApiClient({ url: `http://127.0.0.1:${pick(PORTS)}`, token });
  const send = async (path: string, body: unknown): Promise<{ id: string; seq: number }> => {
    const key = crypto.randomUUID();
    for (;;) {
      const impatient = AbortSignal.timeout(1_500);
      try {
        commands++;
        // One in five taps twice.
        const once = () => apiFor().command('POST', path, body, { key, signal: impatient });
        return (await (Math.random() < 0.2 ? Promise.all([once(), once()]).then(([a]) => a) : once())) as { id: string; seq: number };
      } catch (error) {
        if (!impatient.aborted) throw error;
      }
    }
  };
  const { id } = await send('/v1/conversations', { title: who });
  const record = { conversationId: id, seqs: [] as number[], texts: [] as string[] };
  seen.set(who, record);
  const live = new LiveClient({ url: `ws://127.0.0.1:${PORTS[n % 2]}/v1/live`, token });
  live.follow(`conversation/${id}`, { after: 0 }, {
    onEvent: (e) => {
      record.seqs.push(e.seq);
      if (e.type === 'message.posted') record.texts.push((e.data as { text: string }).text);
    },
    onReset: () => problems.push(`${who} was told to start over`),
  });
  while (Date.now() - began < SECONDS * 1_000) {
    // Amounts that end in 13 are declined.
    const wish: Wish = { who, payment: { amount: pick([2_000, 4_900, 12_000, 1_013]) }, messages: [] };
    wishes.push(wish);
    wish.payment.id = (await send('/v1/payments', { amount: wish.payment.amount, currency: 'EUR', description: `Order ${wishes.length}`, conversationId: id })).id;
    for (const text of [pick(['please refund €10', 'refund everything', 'send me the receipt', 'what have I paid?']), 'never mind']) {
      const words = `${text} (${crypto.randomUUID().slice(0, 8)})`;
      wish.messages.push(words);
      await send(`/v1/conversations/${id}/messages`, { text: words });
      await sleep(Math.random() * 900);
    }
    if (Math.random() < 0.2) {
      live.pause();
      live.resume();
    }
  }
  closing.push(() => live.close());
}

/** Approves most of what is asked for. */
async function operator(): Promise<void> {
  const token = issueToken(env.AUTH_SECRET!, { id: 'omar', name: 'Omar', staff: true }, 3_600_000);
  while (!calm) {
    await sleep(700);
    const { rows } = await observer.pool.query<{ stream: string; call: string }>(`select stream, c.key as call from streams, jsonb_each(state->'calls') c where stream like 'conversation/%' and c.value->>'status' = 'held' limit 20`).catch(() => ({ rows: [] }));
    for (const { stream, call } of rows) {
      const api = new ApiClient({ url: `http://127.0.0.1:${pick(PORTS)}`, token });
      await api.command('POST', `/v1/conversations/${stream.slice(13)}/calls/${call}/decision`, { decision: Math.random() < 0.8 ? 'approved' : 'denied' }, { key: `decide-${call}`, signal: AbortSignal.timeout(5_000) }).catch(() => {});
    }
  }
}

// --- Trouble ---------------------------------------------------------------------------------------------------------

const trouble = { killed: 0, frozen: 0, cut: 0 };
async function monkey(): Promise<void> {
  while (Date.now() - began < SECONDS * 1_000) {
    await sleep(400 + Math.random() * 1_200);
    const dice = Math.random();
    if (dice < 0.6) {
      const victim = pick(all);
      victim.signal('SIGKILL');
      trouble.killed++;
    } else if (dice < 0.72) {
      const victim = pick(workers);
      victim.signal('SIGSTOP');
      trouble.frozen++;
      // Longer than Postgres lets a transaction sit idle, and longer than a lease.
      setTimeout(() => victim.signal('SIGCONT'), 13_000);
    } else {
      const { rowCount } = await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [database]).catch(() => ({ rowCount: 0 }));
      trouble.cut += rowCount ?? 0;
    }
  }
}

const problems: string[] = [];
const closing: (() => void)[] = [];
let calm = false;

say(`${CUSTOMERS} customers, 2 APIs, 3 workers, a provider on a bad day, ${SECONDS} seconds of trouble${args.sabotage ? `, sabotaged: ${args.sabotage}` : ''}`);
const desk = operator();
await Promise.all([monkey(), outside.run(began + SECONDS * 1_000), ...Array.from({ length: CUSTOMERS }, (_, n) => customer(n))]);
say(`trouble is over: ${trouble.killed} processes killed, ${trouble.frozen} frozen, ${trouble.cut} database connections cut, ${commands} commands sent`);

// --- Calm down -------------------------------------------------------------------------------------------------------

Object.assign(provider.faults, { errorRate: 0, loseAnswerRate: 0, duplicateWebhookRate: 0, loseWebhookRate: 0 });
const deadline = Date.now() + 60_000;
for (;;) {
  const { rows } = await observer.pool
    .query<{ behind: number; busy: number; held: number }>(
      `select (select sum(p.head - c.position) from cursors c join log_partitions p using (partition)) as behind,
              (select count(*) from tasks where status = 'running' or (status = 'ready' and kind <> 'timer')) as busy,
              (select count(*) from streams, jsonb_each(state->'calls') c where stream like 'conversation/%' and c.value->>'status' = 'held') as held`,
    )
    .catch(() => ({ rows: [] }));
  if (rows[0] && Number(rows[0].behind) + rows[0].busy + rows[0].held === 0) break;
  if (Date.now() > deadline) {
    problems.push(`did not come to rest: ${JSON.stringify(rows[0])}`);
    break;
  }
  await sleep(250);
}
// Long enough for the sessions to fetch the rest.
await sleep(3_000);
calm = true;
await desk;
say('everything has come to rest');

// --- Compare ---------------------------------------------------------------------------------------------------------

const query = async <T>(sql: string): Promise<T[]> => (await observer.pool.query(sql)).rows as T[];
const check = (what: string, found: string[], total: number) => {
  console.log(`  ${found.length === 0 ? 'ok   ' : 'WRONG'}  ${what} (${total})`);
  for (const f of found.slice(0, 5)) console.log(`           ${f}`);
  problems.push(...found);
};
console.log();
for (const p of problems) console.log(`  WRONG  ${p}`);

const ops = new Ops(observer);
const audit = await ops.audit();
check('events numbered without gaps, and every saved state is what its events add up to', audit.problems, audit.events);
check('no event set aside by any consumer', (await ops.parked()).map((p) => `${p.consumer}: ${p.stream} #${p.seq} ${p.last_error}`), audit.events * app.consumers.length);
check('no task stuck', (await ops.stuckTasks()).map((t) => `${t.kind}: ${t.last_error}`), (await query('select id from tasks')).length);

type Money = { id: string; status: string; amount: number; net: number };
const payments = new Map((await query<Money>(`select substr(s.stream, 9) as id, s.state->>'status' as status, (s.state->>'amount')::bigint as amount, coalesce((select sum(case when debit = 'provider' then l.amount else -l.amount end) from ledger l where l.payment_id = substr(s.stream, 9)), 0)::bigint as net from streams s where stream like 'payment/%'`)).map((p) => [p.id, p]));
const wrongPayments: string[] = [];
for (const { payment: wish, who } of wishes) {
  const p = payments.get(wish.id!);
  const charges = provider.charges.filter((c) => c.reference === wish.id);
  const back = provider.refunds.filter((r) => r.charge === wish.id && r.status === 'succeeded').reduce((n, r) => n + r.amount, 0);
  const expected = wish.amount % 100 === 13 ? 'failed' : 'succeeded';
  const taken = expected === 'succeeded' ? wish.amount - back : 0;
  if (!p) wrongPayments.push(`${who} wanted to pay ${wish.amount}, but there is no such payment`);
  else if (charges.length !== 1) wrongPayments.push(`${p.id}: charged ${charges.length} times`);
  else if (charges[0]!.amount !== wish.amount || p.amount !== wish.amount) wrongPayments.push(`${p.id}: wanted ${wish.amount}, recorded ${p.amount}, charged ${charges[0]!.amount}`);
  else if (p.status !== expected) wrongPayments.push(`${p.id}: is ${p.status}, should be ${expected}`);
  else if (p.net !== taken) wrongPayments.push(`${p.id}: our books say ${p.net}, the bank says ${taken}`);
}
check('each payment: wanted once, charged once, for the right amount, and in the books as at the bank', wrongPayments, wishes.length);
check('no payment that nobody wanted', [...payments.keys()].filter((id) => !wishes.some((w) => w.payment.id === id)), payments.size);

const refunds = await query<{ id: string; status: string }>(`select r.key as id, r.value->>'status' as status from streams, jsonb_each(state->'refunds') r where stream like 'payment/%'`);
check('each refund carried out once', refunds.flatMap((r) => { const n = provider.refunds.filter((x) => x.reference === r.id).length; return n === 1 && r.status === 'succeeded' ? [] : [`${r.id}: ${r.status}, ${n} at the bank`]; }), refunds.length);

const posted = (await query<{ text: string }>(`select data->>'text' as text from events where type = 'message.posted' and data->'author'->>'kind' = 'person'`)).map((m) => m.text);
const said = wishes.flatMap((w) => w.messages);
check('each message there once', said.flatMap((m) => { const n = posted.filter((p) => p === m).length; return n === 1 ? [] : [`"${m}" is there ${n} times`]; }), said.length);

const runs = await query<{ id: string; ends: number }>(`select s.data->>'runId' as id, (select count(*) from events f where f.stream = s.stream and f.type = 'agent.run_finished' and f.data->>'runId' = s.data->>'runId') as ends from events s where s.type = 'agent.run_started'`);
check('each run of the agent ended once', runs.filter((r) => r.ends !== 1).map((r) => `${r.id} ended ${r.ends} times`), runs.length);
const mails = new Map<string, number>();
for (const m of provider.mails) mails.set(m.reference, (mails.get(m.reference) ?? 0) + 1);
check('no e-mail sent twice', [...mails].filter(([, n]) => n > 1).map(([id, n]) => `${id} sent ${n} times`), mails.size);
const uncertain = (await query(`select 1 from events where type = 'tool.finished' and data->>'outcome' = 'unknown'`)).length;

const watching: string[] = [];
for (const [who, r] of seen) {
  const shown = await query<{ seq: number }>(`select seq from events where stream = 'conversation/${r.conversationId}' and type in ('conversation.created', 'message.posted') order by seq`);
  const got = new Set(r.seqs);
  const missing = shown.filter((s) => !got.has(s.seq));
  if (missing.length > 0) watching.push(`${who} never saw ${missing.length} of ${shown.length} events`);
  if (r.seqs.some((s, i) => i > 0 && s <= r.seqs[i - 1]!)) watching.push(`${who} saw something twice or out of order`);
}
check('everybody saw every message once and in order, over all broken connections', watching, seen.size);

await outside.compare(check);

console.log(`\n  ${uncertain} e-mail(s) with an unknown outcome were reported as such and not sent again`);
console.log(`  ${all.map((p) => `${p.name}: ${p.deaths} deaths`).join(', ')}\n`);

// --- Clean up --------------------------------------------------------------------------------------------------------

for (const c of closing) c();
for (const p of all) {
  p.done = true;
  p.signal('SIGCONT');
  p.signal('SIGKILL');
}
await observer.close(0);
await provider.close();
await admin.query(`drop database ${database} with (force)`);
await admin.end();
say(problems.length === 0 ? 'nothing lost, nothing doubled' : `${problems.length} problem(s) found`);
process.exit(problems.length === 0 ? 0 : 1);
