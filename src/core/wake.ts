import type pg from 'pg';
import { connect, type Pool } from './db.ts';
import type { Unit } from './log.ts';
import { describe, type Logger } from './logger.ts';

type Channel = 'log' | 'tasks';

/** A passing remark: "Ava is typing", "the answer so far is …". Not stored, and it does no harm if it gets lost. */
export interface Signal {
  stream: string;
  kind: string;
  data: unknown;
}

const MAX_NOTIFY_BYTES = 7_900;
const CHECK_MS = 15_000;

/**
 * Tells the other processes that there is something to look at, through Postgres NOTIFY.
 *
 * A wake-up is a hint and nothing more. It is sent after the commit, because NOTIFY inside a transaction makes all
 * commits of the whole database queue up behind each other. So it can get lost, and everybody who waits for one also
 * looks for themselves once a second. The truth is in the log.
 */
export class Wakeups {
  readonly #pool: Pool;
  readonly #url: string;
  readonly #logger: Logger;
  readonly #versions: Record<Channel, number> = { log: 0, tasks: 0 };
  readonly #waiting: Record<Channel, Set<() => void>> = { log: new Set(), tasks: new Set() };
  /** Sleepers of whom only the first is woken. */
  readonly #line = new Set<() => void>();
  readonly #signalled = new Set<(signal: Signal) => void>();
  #listener: pg.Client | undefined;
  #check: NodeJS.Timeout | undefined;
  #pending = new Set<Channel>();
  #stopped = false;

  constructor(pool: Pool, url: string, logger: Logger) {
    this.#pool = pool;
    this.#url = url;
    this.#logger = logger;
  }

  async start(): Promise<void> {
    await this.#listen();
    // On this connection we only ever listen. If it goes dead, that sounds exactly like nothing happening.
    this.#check = setInterval(() => {
      const client = this.#listener;
      client?.query('select 1').catch(() => void client.end().catch(() => {}));
    }, CHECK_MS);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#check);
    this.nudgeAll();
    await this.#listener?.end().catch(() => {});
  }

  async #listen(): Promise<void> {
    const client = await connect({ url: this.#url, name: 'event-backbone listener', answerWithinMs: 5_000 });
    client.on('notification', ({ channel, payload }) => {
      if (channel === 'bb_log') this.#ring('log');
      else if (channel === 'bb_tasks') this.#ring('tasks');
      else if (channel === 'bb_signal' && payload) {
        const signal = JSON.parse(payload) as Signal;
        for (const listener of this.#signalled) listener(signal);
      }
    });
    try {
      await client.query('listen bb_log; listen bb_tasks; listen bb_signal');
    } catch (error) {
      void client.end().catch(() => {});
      throw error;
    }
    if (this.#stopped) return void client.end().catch(() => {});
    client.once('end', () => {
      if (!this.#stopped) void this.#reconnect();
    });
    this.#listener = client;
    // Whatever was announced while nobody listened.
    this.#ring('log');
    this.#ring('tasks');
  }

  async #reconnect(): Promise<void> {
    for (let wait = 100; !this.#stopped; wait = Math.min(5_000, wait * 2)) {
      await new Promise((r) => setTimeout(r, wait));
      try {
        await this.#listen();
        return;
      } catch (error) {
        this.#logger.warn('cannot listen for wake-ups yet', { error: describe(error) });
      }
    }
  }

  /** Call after the commit. Many commits in a short time share one notification. */
  announce(unit: Unit): void {
    if (unit.touchedPartitions.size > 0) this.#call('log');
    if (unit.queuedTasks) this.#call('tasks');
  }

  #call(channel: Channel): void {
    this.#ring(channel);
    if (this.#pending.size === 0) setTimeout(() => this.#flush(), 2);
    this.#pending.add(channel);
  }

  #flush(): void {
    const channels = [...this.#pending].map((c) => `bb_${c}`);
    this.#pending = new Set();
    this.#pool.query(`select pg_notify(c, '') from unnest($1::text[]) as c`, [channels]).catch(() => {});
  }

  signal(signal: Signal): void {
    const payload = JSON.stringify(signal);
    if (Buffer.byteLength(payload) > MAX_NOTIFY_BYTES) return;
    this.#pool.query(`select pg_notify('bb_signal', $1)`, [payload]).catch(() => {});
  }

  onSignal(listener: (signal: Signal) => void): () => void {
    this.#signalled.add(listener);
    return () => this.#signalled.delete(listener);
  }

  #ring(channel: Channel): void {
    this.#versions[channel]++;
    for (const wake of [...this.#waiting[channel]]) wake();
    if (channel === 'log') this.callNext();
  }

  /** Wakes the next one in line. Whoever finds work calls this, in case there is more than one can do. */
  callNext(): void {
    for (const wake of this.#line) return wake();
  }

  version(channel: Channel): number {
    return this.#versions[channel];
  }

  /**
   * Waits until something was announced after `since`, or the time is up. Take the version before looking for work:
   * a wake-up that arrives between looking and waiting then still counts.
   */
  async wait(channel: Channel, since: number, ms: number): Promise<void> {
    if (this.#versions[channel] === since) await sleepIn(this.#waiting[channel], ms);
  }

  /**
   * The same for workers that all do the same job: a new event wakes one of them, not all, since most of them would
   * only find that there is nothing left to do.
   */
  async waitInLine(since: number, ms: number): Promise<void> {
    if (this.#versions.log === since) await sleepIn(this.#line, ms);
  }

  /** Makes somebody in this process look again. */
  nudge(channel: Channel): void {
    this.#ring(channel);
  }

  nudgeAll(): void {
    this.#ring('log');
    this.#ring('tasks');
    for (const wake of [...this.#line]) wake();
  }
}

function sleepIn(sleepers: Set<() => void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      sleepers.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    sleepers.add(wake);
  });
}
