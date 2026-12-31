import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { ApiClient } from '../client/api.js';
import { createApp, partsFrom } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { Backbone, describe, Ops, type StoredEvent } from '../src/core/index.ts';
import { issueToken } from '../src/http/auth.ts';
import { Sessions } from '../src/sessions/sessions.ts';
import { Child } from './children.ts';
import { startProvider } from './provider.ts';
import { startSessions } from './sessions.ts';

// Starts everything on one machine and serves a page on which it can be watched, and broken on purpose. None of this
// is part of the system itself: `src/api.ts` and `src/worker.ts` know nothing about it.

const PORT = 4_000;
const root = fileURLToPath(new URL('..', import.meta.url));

// --- Configuration ---------------------------------------------------------------------------------------------------

const envFile = join(root, '.env');
completeEnv(envFile);
// What is set in the shell wins over the file.
const env = { ...parseEnv(readFileSync(envFile, 'utf8')), ...process.env };
const config = readConfig(env);

// --- Start the parts -------------------------------------------------------------------------------------------------

const { conversation, agents: _, ...app } = createApp(config, partsFrom(config));
const backbone = await Backbone.open({ url: config.DATABASE_URL, app, connections: 4 }).catch((error: unknown) => {
  const url = new URL(config.DATABASE_URL);
  console.error(`\nCannot use the Postgres at ${url.host}: ${describe(error)}\n\nStart one with   docker compose up -d   or put the address of your own into .env as DATABASE_URL.\n`);
  process.exit(1);
});
const ops = new Ops(backbone);

// The bank's books belong to one database. With another one, or after emptying it, both sides begin at zero again.
const { rows: began } = await backbone.pool.query<{ at: number }>('select (extract(epoch from min(applied_at)) * 1000)::bigint as at from migrations');

const provider = await startProvider({
  port: Number(new URL(config.PROVIDER_URL).port),
  webhookSecret: config.PROVIDER_WEBHOOK_SECRET,
  webhookUrl: `http://127.0.0.1:${config.PORT}/hooks/provider`,
  faults: { latencyMs: [150, 500] },
  file: join(root, `.demo-provider-${began[0]!.at.toString(36)}.json`),
});
const print = (line: string) => line && console.log(`  ${line}`);
const api = new Child('api', '../src/api.ts', env, print);
const workers = [1, 2].map((n) => new Child(`worker ${n}`, '../src/worker.ts', env, print));
const children = [api, ...workers];

// --- Two people and something to talk about --------------------------------------------------------------------------

const people = { ava: { id: 'ava', name: 'Ava', staff: false }, omar: { id: 'omar', name: 'Omar', staff: true } };
const signIn = (p: (typeof people)['ava']) => ({ ...p, token: issueToken(config.AUTH_SECRET, p, 7 * 86_400_000) });
const session = { ava: signIn(people.ava), omar: signIn(people.omar) };
const apiUrl = `http://127.0.0.1:${config.PORT}`;
const ava = new ApiClient({ url: apiUrl, token: session.ava.token });
// The keys never change, so starting again finds the same conversation instead of making another one.
const { id: conversationId } = (await ava.command('POST', '/v1/conversations', { title: 'Tickets for Saturday' }, { key: 'demo-conversation' })) as { id: string };
await ava.command('POST', '/v1/payments', { amount: 12_000, currency: 'EUR', description: 'Order 1042', conversationId }, { key: 'demo-payment' });

// --- The page --------------------------------------------------------------------------------------------------------

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
const FILES: Record<string, string> = {
  '/vendor/preact.mjs': 'node_modules/preact/dist/preact.mjs',
  '/vendor/hooks.mjs': 'node_modules/preact/hooks/dist/hooks.mjs',
  '/vendor/htm.mjs': 'node_modules/htm/dist/htm.module.js',
  '/vendor/htm-preact.mjs': 'node_modules/htm/preact/index.module.js',
  '/vendor/overpass.woff2': 'node_modules/@fontsource-variable/overpass/files/overpass-latin-wght-normal.woff2',
  '/client/api.js': 'client/api.js',
  '/client/live.js': 'client/live.js',
};

const watchers = new Set<ServerResponse>();
const push = (event: string, data: unknown) => {
  for (const w of watchers) w.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

/** An event without its content: enough for the map and the log, and nothing that would outlive a deleted message. */
const outline = (e: StoredEvent) => ({ id: e.id, stream: e.stream, seq: e.seq, type: e.type, actor: e.actor, at: e.at, correlationId: e.correlationId, causationId: e.causationId });

// --- Two AI sessions -------------------------------------------------------------------------------------------------

const pair = await startSessions(new Sessions(backbone.pool), apiUrl, () => showSessions());
const sessionState = () => ({
  sessions: pair.all.map(({ id, name, connected, lines }) => ({ id, name, connected, lines })),
});
let showing = false;
function showSessions(): void {
  if (showing) return;
  showing = true;
  setTimeout(() => ((showing = false), push('sessions', sessionState())), 50);
}

backbone.live.onEvent((e) => push('log', outline(e)));
await backbone.follow();

async function books(): Promise<{ ours: number; provider: number }> {
  const { rows } = await backbone.pool.query<{ balance: number }>(`select coalesce(sum(balance), 0)::bigint as balance from ledger_balances where account = 'provider' and currency = 'EUR'`);
  const sum = (records: { amount: number; status: string }[]) => records.reduce((total, r) => (r.status === 'succeeded' ? total + r.amount : total), 0);
  return { ours: rows[0]!.balance, provider: sum(provider.charges) - sum(provider.refunds) };
}

setInterval(async () => {
  if (watchers.size === 0) return;
  const processes = children.map((c) => c.info);
  try {
    const { consumers, tasks, events } = await ops.overview();
    push('state', {
      processes,
      faults: { loseAnswers: provider.faults.loseAnswerRate > 0, down: provider.faults.down },
      books: await books(),
      events,
      unfinished: consumers.reduce((n, c) => n + c.behind + c.parkedEvents, 0) + tasks.reduce((n, t) => n + t.underWay, 0),
    });
  } catch {
    push('state', { processes, databaseDown: true });
  }
}, 700);

/** Ways to break things. Each says what to expect, so that one can look for it. */
const ACTIONS: Record<string, (on: boolean) => Promise<string> | string> = {
  'kill-worker'() {
    const victim = workers.find((w) => w.info.state === 'running');
    if (!victim) return 'Both workers are down already. What they were doing waits in the database.';
    victim.kill();
    return `Pulled the plug on ${victim.name}. The other worker goes on with its work, and a new process takes its place.`;
  },
  'freeze-worker'() {
    const victim = workers.find((w) => w.info.state === 'running');
    if (!victim) return 'There is no worker left to freeze.';
    victim.freeze();
    return `Froze ${victim.name}: it is still there but does nothing. Postgres takes its locks away after 10 seconds, and after 15 it is replaced.`;
  },
  'kill-api'() {
    api.kill();
    return 'Pulled the plug on the API. The page loses its connection, comes back, and asks for what it has missed.';
  },
  async 'cut-database'() {
    const { rowCount } = await backbone.pool.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()');
    return `Cut ${rowCount} database connections in the middle of whatever they were doing. Unfinished work is undone and done again.`;
  },
  'lose-answers'(on) {
    provider.faults.loseAnswerRate = on ? 0.8 : 0;
    provider.faults.loseWebhookRate = on ? 0.5 : 0;
    return on ? 'The provider now takes the money but loses most of its answers. We cannot know, so we look it up before asking again.' : 'The provider answers again.';
  },
  'provider-down'(on) {
    provider.faults.down = on;
    return on ? 'The provider is down. Payments wait and are not reported as failed, because nobody knows yet.' : 'The provider is back. Waiting payments go through at the next attempt.';
  },
  async 'begin-sessions'() {
    await pair.begin();
    return 'The build session passes on what the docs session has to know. Kill something, and start again: nothing gets lost.';
  },
  'bank-returns'() {
    const last = provider.refunds.findLast((r) => r.status === 'succeeded');
    if (!last) return 'There is no refund to send back yet. Ask the agent for one first.';
    provider.returnRefund(last.reference);
    return 'The bank sends the last refund back, days after it had gone through. The books follow.';
  },
};

const server = createServer(async (request, response) => {
  const json = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  try {
    // This server hands out tokens and kills processes. It listens on this machine only, and this keeps other web
    // pages that happen to be open in the same browser from talking to it.
    const host = request.headers.host ?? '';
    const { origin } = request.headers;
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host) || (origin && origin !== `http://${host}`)) return void json(403, { error: 'not from here' });
    const url = new URL(request.url!, 'http://localhost');

    if (url.pathname === '/demo/session') return void json(200, { apiUrl: `http://${host.split(':')[0]}:${config.PORT}`, people: session, conversationId, model: config.AGENT_MODEL });
    if (url.pathname === '/demo/stream') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const { rows } = await backbone.pool.query<{ partition: number; offset: number }>('select partition, "offset" from events order by at desc, "offset" desc limit 60');
      const recent = [];
      for (const r of rows) recent.push(...(await backbone.pool.query('select id, stream, seq, type, actor, at, correlation_id as "correlationId", causation_id as "causationId" from events where partition = $1 and "offset" = $2', [r.partition, r.offset])).rows);
      response.write(`event: recent\ndata: ${JSON.stringify(recent.reverse())}\n\n`);
      response.write(`event: sessions\ndata: ${JSON.stringify(sessionState())}\n\n`);
      watchers.add(response);
      request.on('close', () => watchers.delete(response));
      return;
    }
    const trace = /^\/demo\/trace\/([\w-]+)$/.exec(url.pathname);
    if (trace) return void json(200, await ops.trace(trace[1]!));
    const action = /^\/demo\/do\/([\w-]+)$/.exec(url.pathname);
    if (action && request.method === 'POST') {
      const work = ACTIONS[action[1]!];
      return void (work ? json(200, { message: await work(url.searchParams.get('on') !== 'false') }) : json(404, { error: 'unknown' }));
    }

    const path = FILES[url.pathname] ?? join('demo/web', url.pathname === '/' ? 'index.html' : url.pathname === '/sessions' ? 'sessions.html' : normalize(url.pathname));
    const file = join(root, path);
    const allowed = url.pathname in FILES || file.startsWith(join(root, 'demo/web/'));
    if (!allowed || !existsSync(file)) return void json(404, { error: 'not found' });
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(readFileSync(file));
  } catch (error) {
    if (!response.headersSent) json(500, { error: describe(error) });
  }
});

server.once('error', (error) => {
  console.error(`Cannot listen on port ${PORT}: ${describe(error)}`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log(`\n  Open http://localhost:${PORT}          chat, agent and payments\n       http://localhost:${PORT}/sessions   AI sessions that pass on their context to each other\n\n  Ctrl+C stops everything. VERBOSE=1 shows more of what the processes say.\n`));

/** Fills in what is missing or empty, with fresh secrets. What is there stays as it is. */
function completeEnv(file: string): void {
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const there = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const has = parseEnv(there ?? '');
  const wanted = { ...parseEnv(example), AUTH_SECRET: randomBytes(24).toString('hex'), PROVIDER_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString('base64')}` };
  const missing = Object.entries(wanted).filter(([name, value]) => value && (!has[name] || has[name] === 'whsec_'));
  if (missing.length === 0) return;
  let text = there ?? example;
  for (const [name, value] of missing) {
    const line = new RegExp(`^${name}=.*$`, 'm');
    text = line.test(text) ? text.replace(line, () => `${name}=${value}`) : `${text.trimEnd()}\n${name}=${value}\n`;
  }
  writeFileSync(file, text, { mode: 0o600 });
  console.log(there === undefined ? 'Wrote .env with fresh secrets.' : `Added to .env: ${missing.map(([name]) => name).join(', ')}.`);
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void Promise.all(children.map((c) => c.stop())).then(() => process.exit(0));
  });
}
