import pg from 'pg';

/** Anything that can run SQL: the pool, or the one connection of an open transaction. */
export interface Db {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export type Pool = pg.Pool;

const INT8 = 20;

function parseInt8(text: string): number {
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint ${text} does not fit a JavaScript number`);
  return n;
}

const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === INT8 && format !== 'binary' ? parseInt8 : pg.types.getTypeParser(oid, format as 'text')) as never,
};

/**
 * A process that dies drops its connection, and Postgres frees its locks at once. A process that merely hangs does
 * not: it would keep its partition locked, every request for that partition would wait and hold a pooled connection,
 * and soon no request for any other partition would get one either. These limits turn "for ever" into seconds.
 */
const LIMITS = {
  idle_in_transaction_session_timeout: 10_000,
  lock_timeout: 3_000,
  statement_timeout: 15_000,
  // If not even that refusal arrives, the line has gone dead without telling us.
  query_timeout: 20_000,
  // Notices a client that died while its statement was waiting for a lock.
  options: '-c client_connection_check_interval=2000',
};

/** Asks the other side now and then whether it is still there. Without this, a cut cable looks like a quiet evening. */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };

export function createPool(options: { url: string; max: number; name: string; quickCommit?: boolean }): Pool {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.max,
    application_name: options.name,
    connectionTimeoutMillis: 5_000,
    types,
    ...KEEP_ALIVE,
    ...LIMITS,
    ...(options.quickCommit ? { options: `${LIMITS.options} -c synchronous_commit=off` } : {}),
  });
  // Any connection can end at any time (a restart, a failover, the limits above), also one that a transaction is using
  // at that moment. The transaction finds out by its next statement and the pool gets a new connection. But the
  // connection object also emits an `error`, and one without a listener ends the whole process.
  pool.on('connect', (client) => void client.on('error', () => {}));
  pool.on('error', () => {});
  return pool;
}

/**
 * One connection outside the pool, for work that must not queue behind requests (heartbeats, LISTEN) or that is
 * allowed to take long (rebuilds). `answerWithinMs`: for those that are not.
 */
export async function connect(options: { url: string; name: string; answerWithinMs?: number }): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: options.url,
    application_name: options.name,
    connectionTimeoutMillis: options.answerWithinMs ?? 5_000,
    types,
    ...KEEP_ALIVE,
    ...(options.answerWithinMs ? { query_timeout: options.answerWithinMs } : {}),
  });
  client.on('error', () => {});
  await client.connect();
  return client;
}

/**
 * Thrown to walk away from work that does not come to an end. It may still wake up later and use its connection, so
 * that connection must never be given to anybody else.
 */
export class Abandoned extends Error {}

/** Waits for `work`, but not for ever. */
export async function inTime<T>(ms: number, work: T | Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Abandoned(`did not finish within ${ms / 1_000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function transaction<T>(pool: Pool, work: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let unusable = false;
  try {
    await client.query('begin');
    const result = await work(client as unknown as Db);
    const end = await client.query('commit');
    // If a statement failed and somebody swallowed the error, Postgres answers COMMIT with ROLLBACK and no error.
    // Everything would look saved while nothing was.
    if (end.command !== 'COMMIT') throw new Error('transaction was rolled back: an earlier statement failed and its error was swallowed');
    return result;
  } catch (error) {
    if (error instanceof Abandoned || faultOf(error) === 'connection') unusable = true;
    else
      await client.query('rollback').catch(() => {
        unusable = true;
      });
    throw error;
  } finally {
    client.release(unusable);
  }
}

const NETWORK = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * Whose fault a failure is decides what happens next:
 *
 * - `conflict`    a race was lost (deadlock, lock wait, concurrent change): do it again
 * - `connection`  the database went away, or gave up on us: wait and do it again
 * - `system`      the disk is full, the password wrong, newer code has been here: wait, and tell somebody
 * - `event`       the code could not deal with this particular input: set the input aside and go on
 *
 * A broken deployment (a missing column, a typo) looks like the last one, once for every event. The consumers notice
 * that by counting, see `suspectAfter`.
 */
export type Fault = 'conflict' | 'connection' | 'system' | 'event';

export function faultOf(error: unknown): Fault {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string') {
    if (code === '40001' || code === '40P01' || code === '55P03') return 'conflict';
    if (NETWORK.has(code) || code === '25P03' || /^(08|57P)/.test(code)) return 'connection';
    if (/^(28|53|58)[0-9A-Z]{3}$/.test(code) || code === 'NEWER_CODE') return 'system';
  }
  if (typeof message === 'string' && /connection terminated|connection error|timeout exceeded when trying to connect|query read timeout/i.test(message)) return 'connection';
  return 'event';
}

/**
 * JSON for a jsonb column. Postgres refuses NUL characters and half surrogate pairs, both of which turn up in real
 * chat text (an emoji cut in two is enough), and one such string would otherwise poison the event that carries it.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? v.toWellFormed().replaceAll('\u0000', '') : v));
}
