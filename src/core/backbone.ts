import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CONSUMER_DEFAULTS, ConsumerRunner, type Consumer, type ConsumerOptions } from './consumers.ts';
import { connect, createPool, faultOf, transaction, type Db, type Pool } from './db.ts';
import type { AnyEntity, CommandRef } from './entity.ts';
import { derivedId, newId } from './ids.ts';
import { LiveFeed } from './live.ts';
import { Log, Unit, type Applied } from './log.ts';
import { describe, silent, type Logger } from './logger.ts';
import { TASK_DEFAULTS, TaskQueue, TaskRunner, type AnyTask, type TaskOptions } from './tasks.ts';
import { Wakeups } from './wake.ts';

export interface Application {
  entities: readonly AnyEntity[];
  consumers: readonly Consumer[];
  tasks: readonly AnyTask[];
  /** Applied once each, in this order. Never edit one that has been applied; add another. */
  migrations: readonly { name: string; sql: string }[];
}

export interface BackboneOptions {
  url: string;
  app: Application;
  logger?: Logger;
  /** Connections in the pool. Each process also uses up to five outside it. */
  connections?: number;
  consumers?: Partial<ConsumerOptions>;
  tasks?: Partial<TaskOptions>;
  /**
   * For tools of the person on duty: changes nothing in the database by opening it. Otherwise a look from a computer
   * with newer code would upgrade the consumers, and the workers that are running would stop.
   */
  justLooking?: boolean;
}

const BOOTSTRAP_LOCK = 7_203_114;

/** The running system: one log, the consumers and tasks that live from it, and the feed for people watching. */
export class Backbone {
  readonly pool: Pool;
  readonly log = new Log();
  readonly wake: Wakeups;
  readonly live: LiveFeed;
  readonly consumers: ConsumerRunner;
  readonly tasks: TaskRunner;
  readonly logger: Logger;
  readonly #taskOptions: TaskOptions;
  readonly #loops: Promise<void>[] = [];
  readonly #timers: NodeJS.Timeout[] = [];
  #stopping = false;
  #following = false;
  readonly #beat = oneAtATime(
    () => this.tasks.beat(),
    (error) => this.logger.warn('could not renew leases', { error: describe(error) }),
  );
  readonly #reap = oneAtATime(
    async () => {
      while (!this.#stopping && (await this.tasks.reap()));
    },
    (error) => this.logger.warn('could not look for lost tasks', { error: describe(error) }),
  );

  private constructor(options: BackboneOptions) {
    const { url, app } = options;
    this.logger = options.logger ?? silent;
    this.pool = createPool({ url, max: options.connections ?? 12, name: 'event-backbone' });
    this.wake = new Wakeups(this.pool, url, this.logger);
    this.live = new LiveFeed(this.pool, this.log, this.wake, this.logger);
    for (const entity of app.entities) this.log.add(entity);
    const shared = { pool: this.pool, url, log: this.log, logger: this.logger, afterCommit: (unit: Unit) => this.wake.announce(unit) };
    this.#taskOptions = { ...TASK_DEFAULTS, ...options.tasks };
    this.tasks = new TaskRunner({ ...shared, options: this.#taskOptions, say: (signal) => this.wake.signal(signal), definitions: app.tasks });
    this.consumers = new ConsumerRunner({ ...shared, options: { ...CONSUMER_DEFAULTS, ...options.consumers }, tasks: new TaskQueue(app.tasks), consumers: app.consumers });
  }

  /** Connects, brings the database up to date and registers the consumers. After this, commands are accepted. */
  static async open(options: BackboneOptions): Promise<Backbone> {
    const backbone = new Backbone(options);
    try {
      await backbone.#prepare(options);
      await backbone.wake.start();
    } catch (error) {
      await backbone.close(0);
      throw error;
    }
    return backbone;
  }

  async #prepare({ url, app, justLooking = false }: BackboneOptions): Promise<void> {
    const client = await connect({ url, name: 'event-backbone bootstrap' });
    const migrations = [{ name: 'core/001', sql: readFileSync(new URL('./schema.sql', import.meta.url), 'utf8') }, ...app.migrations];
    try {
      if (justLooking) {
        const { rows } = await client.query<{ there: boolean }>(`select to_regclass('migrations') is not null as there`);
        const applied = rows[0]!.there ? (await client.query<{ name: string }>('select name from migrations')).rows.map((r) => r.name) : [];
        const missing = migrations.filter((m) => !applied.includes(m.name)).map((m) => m.name);
        if (missing.length > 0) throw new Error(`this version of the code has not been started on this database yet (missing: ${missing.join(', ')}). Start the API or a worker first`);
        await this.log.loadPartitions(client);
        await this.consumers.register(client, { justLooking });
        return;
      }
      // Several processes start at the same moment; one does the work, the others wait here and find it done.
      await client.query('select pg_advisory_lock($1)', [BOOTSTRAP_LOCK]);
      await client.query('create table if not exists migrations (name text primary key, hash text not null, applied_at timestamptz not null default now())');
      for (const { name, sql } of migrations) {
        const hash = createHash('sha256').update(sql).digest('hex');
        const { rows } = await client.query<{ hash: string }>('select hash from migrations where name = $1', [name]);
        if (rows[0]) {
          if (rows[0].hash !== hash) throw new Error(`migration ${name} was changed after it had been applied. Undo the change and add a new migration instead (in development: drop the database)`);
          continue;
        }
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into migrations (name, hash) values ($1, $2)', [name, hash]);
        await client.query('commit');
        this.logger.info('migration applied', { name });
      }
      await this.log.loadPartitions(client);
      await this.consumers.register(client);
    } finally {
      await client.end();
    }
  }

  /**
   * Carries out a request from outside.
   *
   * `key` names the request. The same actor sending the same key again gets the answer of the first time, however
   * often and however much later, because the ids of the events are derived from it. The same key with a different
   * request is refused. Pass `said` if the command contains more than what the client sent, such as today's settings:
   * then only that is compared.
   */
  async command(ref: CommandRef, request: { actor: string; key: string; said?: unknown; correlationId?: string }): Promise<Applied> {
    const commandId = derivedId('request', request.actor, request.key);
    const fingerprint = createHash('sha256').update(canonical(request.said === undefined ? ref : { ...ref, input: request.said })).digest('hex').slice(0, 32);
    const meta = { actor: request.actor, correlationId: request.correlationId ?? newId(), causationId: `request/${fingerprint}`, hops: 0 };
    for (let attempt = 1; ; attempt++) {
      try {
        const unit = await transaction(this.pool, async (db) => {
          const u = new Unit(db);
          return Object.assign(u, { applied: await this.log.apply(u, ref, meta, commandId) });
        });
        this.wake.announce(unit);
        return unit.applied;
      } catch (error) {
        if (faultOf(error) !== 'conflict' || attempt >= 4) throw error;
        await sleep(attempt * 5 * Math.random());
      }
    }
  }

  async state<S>(entity: { name: string; initial: () => S; stream(id: string): string }, id: string, db: Db = this.pool as unknown as Db): Promise<{ seq: number; state: S }> {
    return this.log.state(db, entity, id);
  }

  /**
   * Waits until a projection has got past everything that is in the log now, for a page that must show what its reader
   * has just done. False if it did not get there in time. What had to be set aside does not count: a page should not
   * wait for something that waits for a person.
   */
  async caughtUp(consumer: string, withinMs: number): Promise<boolean> {
    if (!this.consumers.has(consumer)) throw new Error(`there is no consumer called ${consumer}`);
    const { rows } = await this.pool.query<{ partition: number; head: number }>('select partition, head from log_partitions');
    const deadline = Date.now() + withinMs;
    for (let wait = 2; ; wait = Math.min(50, wait * 2)) {
      const { rows: behind } = await this.pool.query(
        `select 1 from cursors c join unnest($2::int[], $3::bigint[]) as h (partition, head) on h.partition = c.partition where c.consumer = $1 and c.position < h.head limit 1`,
        [consumer, rows.map((r) => r.partition), rows.map((r) => r.head)],
      );
      if (behind.length === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(wait);
    }
  }

  /** Starts feeding live followers. Only processes that serve people need this. */
  async follow(): Promise<void> {
    this.#following = true;
    await this.live.start();
  }

  /** Starts handling events and carrying out tasks. */
  work(options: { consumers?: number } = {}): void {
    for (let i = 0; i < (options.consumers ?? 4); i++) this.#loops.push(this.#loop('consumer', () => this.#consume()));
    this.#loops.push(this.#loop('tasks', () => this.#runTasks()));
    this.tasks.onFree = () => this.wake.nudge('tasks');
    this.#timers.push(setInterval(this.#beat, this.#taskOptions.heartbeatMs));
    this.#timers.push(setInterval(this.#reap, this.#taskOptions.reapMs));
    this.#timers.push(setInterval(() => void this.tasks.tidy().catch(() => {}), 10 * 60_000));
  }

  async #consume(): Promise<void> {
    const since = this.wake.version('log');
    if (await this.consumers.step()) this.wake.callNext();
    else await this.wake.waitInLine(since, this.consumers.idleFor(1_000));
  }

  async #runTasks(): Promise<void> {
    const since = this.wake.version('tasks');
    if ((await this.tasks.claim()) > 0) return;
    await this.wake.wait('tasks', since, await this.tasks.untilNextDue(1_000));
    // Being woken may mean that something running here was called off. Not worth waiting for: new tasks come first.
    if (this.tasks.running > 0) this.#beat();
  }

  async #loop(name: string, once: () => Promise<void>): Promise<void> {
    let failures = 0;
    while (!this.#stopping) {
      try {
        await once();
        failures = 0;
      } catch (error) {
        failures++;
        const wait = Math.min(5_000, 100 * 2 ** failures) * (0.5 + Math.random() / 2);
        this.logger.warn('worker loop interrupted', { loop: name, failures, waitMs: Math.round(wait), error: describe(error) });
        await sleep(wait);
      }
    }
  }

  /** Stops taking on work, lets what is running finish for up to `graceMs`, hands the rest back. */
  async close(graceMs = 10_000): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    await this.tasks.stop(graceMs);
    for (const t of this.#timers) clearInterval(t);
    this.wake.nudgeAll();
    await Promise.all(this.#loops);
    if (this.#following) await this.live.stop();
    await this.wake.stop();
    await this.consumers.close();
    await this.pool.end();
  }
}

/** JSON with sorted keys: the same request always looks the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** Makes sure that something is never done twice at the same time. Asked again while it is at it, it does it once more. */
function oneAtATime(work: () => Promise<void>, failed: (error: unknown) => void): () => void {
  let wanted = false;
  let busy = false;
  return () => {
    wanted = true;
    if (busy) return;
    busy = true;
    void (async () => {
      while (wanted) {
        wanted = false;
        await work().catch(failed);
      }
      busy = false;
    })();
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
