import { connect, createServer, type AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { Backbone, silent, type Application, type BackboneOptions } from '../src/core/index.ts';

export const SERVER = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://backbone:backbone@127.0.0.1:54329/backbone';

const endings = new WeakMap<TestContext, (() => unknown)[]>();

/** Cleans up after a test, last things first: what uses the database is closed before the database is dropped. */
export function atEnd(t: TestContext, work: () => unknown): void {
  const mine = endings.get(t);
  if (mine) return void mine.push(work);
  const all = [work];
  endings.set(t, all);
  t.after(async () => {
    for (const w of all.reverse()) await w();
  });
}

/** A database of its own for each test, dropped afterwards. */
export async function freshDatabase(t: TestContext): Promise<string> {
  const name = `test_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  await onServer(`create database ${name}`);
  atEnd(t, () => onServer(`drop database if exists ${name} with (force)`));
  const url = new URL(SERVER);
  url.pathname = `/${name}`;
  return url.toString();
}

async function onServer(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: SERVER });
  await client.connect();
  await client.query(sql).finally(() => client.end());
}

export async function start(t: TestContext, app: Partial<Application>, options: Partial<BackboneOptions> & { url?: string; work?: number | false } = {}): Promise<Backbone> {
  const { url = await freshDatabase(t), work = 4, ...rest } = options;
  const backbone = await Backbone.open({
    url,
    app: { entities: [], consumers: [], tasks: [], migrations: [], ...app },
    logger: process.env.TEST_LOG ? { info: console.log, warn: console.log, error: console.log } : silent,
    connections: 6,
    ...rest,
  });
  atEnd(t, () => backbone.close(0));
  if (work !== false) backbone.work({ consumers: work });
  return backbone;
}

/** Waits for something to become true, and says what it was waiting for when it does not. */
export async function until<T>(what: string, check: () => Promise<T | false | undefined | null> | T | false | undefined | null, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`gave up waiting: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Until every consumer has read everything and no task is due. */
export async function settled(backbone: Backbone, ms = 15_000): Promise<void> {
  await until(
    'everything to be handled',
    async () => {
      const { rows } = await backbone.pool.query<{ busy: boolean }>(
        `select exists (select 1 from cursors c join log_partitions p using (partition) where p.head > c.position)
             or exists (select 1 from tasks where status = 'running' or (status = 'ready' and run_at <= now() + interval '100 milliseconds')) as busy`,
      );
      return !rows[0]!.busy;
    },
    ms,
  );
}

/**
 * A way to Postgres on which connections can go dead without anybody being told, as they do behind a firewall that
 * forgets about them. `silence` does that to all connections that are open now under this application name.
 */
export async function fragileLine(t: TestContext, url: string): Promise<{ url: string; silence(name: string): number }> {
  const target = new URL(url);
  const lines = new Set<{ name: string; dead: boolean }>();
  const server = createServer((client) => {
    const line = { name: '', dead: false };
    lines.add(line);
    const upstream = connect(Number(target.port), target.hostname);
    client.on('data', (chunk) => {
      line.name ||= /application_name\0([^\0]*)/.exec(chunk.toString('latin1'))?.[1] ?? '?';
      if (!line.dead) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => line.dead || client.write(chunk));
    const end = () => (lines.delete(line), client.destroy(), upstream.destroy());
    for (const socket of [client, upstream]) socket.on('error', end).on('close', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  atEnd(t, () => void server.close());
  const through = new URL(url);
  through.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: through.toString(),
    silence(name) {
      const chosen = [...lines].filter((l) => l.name === name && !l.dead);
      for (const line of chosen) line.dead = true;
      return chosen.length;
    },
  };
}
