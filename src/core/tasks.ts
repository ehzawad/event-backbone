import { connect, faultOf, toJson, transaction, type Db, type Pool } from './db.ts';
import { Rejection, type CommandRef } from './entity.ts';
import type { StoredEvent } from './events.ts';
import { derivedId } from './ids.ts';
import { Unit, type Applied, type Log, type Meta } from './log.ts';
import { describe, type Logger } from './logger.ts';
import type { Signal } from './wake.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Definitions

export interface TaskRequest {
  kind: string;
  /** Ids and numbers, never a person's words: this row outlives a deleted message. Load the text when the task runs. */
  input: unknown;
  /** What the task belongs to. `{ cancel: scope }` calls off all of it. */
  scope?: string;
  delayMs?: number;
}

export interface TaskContext {
  /** Stays the same over all attempts. Pass it, or an id derived from it, to outside services as idempotency key. */
  id: string;
  attempt: number;
  /** When the task was created. Nothing can have been sent for it before this. */
  createdAt: Date;
  /** Fires when the task was cancelled, lost its lease or the process is stopping. */
  signal: AbortSignal;
  db: Db;
  state<S>(entity: { name: string; initial: () => S; stream(id: string): string }, id: string): Promise<S>;
  /** The events of a stream from `first` to `last`, both included. */
  events(stream: string, first: number, last: number): Promise<StoredEvent[]>;
  /** Carries out a command in the middle of the task, for example to announce that the effect is about to start. */
  execute(command: CommandRef, label: string): Promise<Applied>;
  /** Says something in passing to whoever is watching. Not stored. */
  say(signal: Signal): void;
}

export type Failure = { reason: 'error' | 'exhausted' | 'lost'; message: string };

export interface TaskDefinition<I = unknown, O = unknown> {
  kind: string;
  /** How many of these one process runs at the same time. Slow kinds cannot take the slots of the others. */
  concurrency: number;
  /** Tries before giving up. `Infinity` for things that must not be given up, such as finding out where money went. */
  attempts: number;
  backoff: { firstMs: number; maxMs: number };
  timeoutMs: number;
  /**
   * The worker vanished half-way, or the call broke off, and nobody knows whether the effect took place. `retry` is
   * right only if doing it twice does no harm. Otherwise `report`: it is not run again, and the owner hears that the
   * outcome is unknown. (Throwing `RetryAfter` says for certain that nothing happened, and is always retried.)
   */
  whenLost: 'retry' | 'report';
  /** Does the work. May be called more than once for the same task. */
  run(input: I, ctx: TaskContext): Promise<O>;
  /** The three ways to tell the owner. A task always reports back: nothing waits for an answer that never comes. */
  done?(input: I, output: O): CommandRef | undefined;
  failed?(input: I, failure: Failure): CommandRef | undefined;
  /** Still trying after this many attempts. */
  delayed?(input: I, info: { attempt: number; message: string }): CommandRef | undefined;
}

export type AnyTask = TaskDefinition<any, any>;

export function defineTask<I, O>(definition: TaskDefinition<I, O>): TaskDefinition<I, O> & { with(input: I, options?: { scope?: string; delayMs?: number }): { task: TaskRequest } } {
  return { ...definition, with: (input, options = {}) => ({ task: { kind: definition.kind, input, ...options } }) };
}

/** Try again, but not before this much time has passed. For services that say how long to wait. */
export class RetryAfter extends Error {
  readonly ms: number;
  constructor(ms: number, message: string) {
    super(message);
    this.name = 'RetryAfter';
    // Often comes from a header somebody else has written.
    this.ms = ms > 0 && ms < Infinity ? ms : 0;
  }
}

/** Trying again cannot help. */
export class GiveUp extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GiveUp';
  }
}

/**
 * Carries out a command later. If the world has moved on by then (the ride was accepted, the approval given), the
 * entity declines, and that is the end of it.
 */
export function timer(command: CommandRef, delayMs: number, scope?: string): { task: TaskRequest } {
  return { task: { kind: TIMER.kind, input: command, delayMs, ...(scope ? { scope } : {}) } };
}

const TIMER: TaskDefinition<CommandRef, null> = {
  kind: 'timer',
  concurrency: 10,
  attempts: 20,
  backoff: { firstMs: 500, maxMs: 60_000 },
  timeoutMs: 10_000,
  whenLost: 'retry',
  run: async () => null,
  done: (command) => command,
};

// ---------------------------------------------------------------------------------------------------------------------
// Queue: what a transaction can do with tasks

export class TaskQueue {
  readonly #known = new Set<string>([TIMER.kind]);

  constructor(definitions: readonly AnyTask[]) {
    for (const d of definitions) {
      if (this.#known.has(d.kind)) throw new Error(`task ${d.kind} is defined twice`);
      this.#known.add(d.kind);
    }
  }

  async enqueue(unit: Unit, request: TaskRequest, meta: Meta, id: string): Promise<void> {
    if (!this.#known.has(request.kind)) throw new Error(`unknown task ${request.kind}`);
    const delay = request.delayMs ?? 0;
    // A chain that waits is a schedule, not a runaway loop: start counting again.
    const hops = delay >= 1_000 ? 0 : meta.hops;
    await unit.db.query(
      `insert into tasks (id, kind, scope, input, run_at, actor, correlation_id, causation_id, hops)
       values ($1, $2, $3, $4, now() + $5 * interval '1 millisecond', $6, $7, $8, $9)
       on conflict (id) do nothing`,
      [id, request.kind, request.scope ?? null, toJson(request.input), delay, meta.actor, meta.correlationId, meta.causationId, hops],
    );
    unit.queuedTasks = true;
  }

  async cancel(unit: Unit, scope: string): Promise<void> {
    // Always in the same order, so that two transactions locking several of these rows cannot deadlock.
    await unit.db.query(
      `with doomed as (select id from tasks where scope = $1 and status in ('ready', 'running') order by id for update)
       update tasks t set status = 'cancelled', finished_at = now(), output = null from doomed where t.id = doomed.id`,
      [scope],
    );
    unit.queuedTasks = true;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Runner: carries them out

/** What came of a task. Kept until its owner has taken it. */
type Outcome = { value: unknown } | { failure: Failure };

interface TaskRow {
  id: string;
  kind: string;
  input: unknown;
  status: string;
  attempt: number;
  lease_token: string;
  output: (Outcome & { reports: number }) | null;
  actor: string;
  correlation_id: string;
  causation_id: string | null;
  hops: number;
  created_at: Date;
}

export interface TaskOptions {
  /** A task whose worker has not been heard from for this long is taken away from it. */
  leaseMs: number;
  heartbeatMs: number;
  /** How often to look for such tasks. */
  reapMs: number;
  /** First wait when a result cannot be handed to its owner. Doubles each time, eight times over. */
  reportMs: number;
}

/**
 * How long people wait when a worker dies in the middle of something. Shorter is quicker, but takes tasks away from
 * workers that are merely slow. That does no harm, thanks to the fence, except that the work is paid for twice.
 */
export const TASK_DEFAULTS: TaskOptions = { leaseMs: 10_000, heartbeatMs: 2_500, reapMs: 1_000, reportMs: 200 };

const MAX_REPORTS = 8;

export class TaskRunner {
  readonly #pool: Pool;
  readonly #url: string;
  readonly #log: Log;
  readonly #logger: Logger;
  readonly #options: TaskOptions;
  readonly #afterCommit: (unit: Unit) => void;
  readonly #say: (signal: Signal) => void;
  readonly #definitions = new Map<string, AnyTask>([[TIMER.kind, TIMER]]);
  /** By lease token, not by task: after a lost lease the same process may hold the same task twice for a moment. */
  readonly #running = new Map<string, { row: TaskRow; controller: AbortController; renewedAt: number; finished: Promise<void> }>();
  #heartbeat: Awaited<ReturnType<typeof connect>> | undefined;
  #stopping = false;
  #stopped = false;
  #claiming: Promise<unknown> = Promise.resolve();
  /** Called when a slot becomes free. */
  onFree: () => void = () => {};

  constructor(deps: { pool: Pool; url: string; log: Log; logger: Logger; options: TaskOptions; afterCommit: (unit: Unit) => void; say: (signal: Signal) => void; definitions: readonly AnyTask[] }) {
    this.#pool = deps.pool;
    this.#url = deps.url;
    this.#log = deps.log;
    this.#logger = deps.logger;
    this.#options = deps.options;
    this.#afterCommit = deps.afterCommit;
    this.#say = deps.say;
    for (const d of deps.definitions) this.#definitions.set(d.kind, d);
  }

  get running(): number {
    return this.#running.size;
  }

  /** How many more of each kind this process can take on. */
  #free(): Map<string, number> {
    const free = new Map([...this.#definitions.values()].map((d) => [d.kind, d.concurrency]));
    for (const { row } of this.#running.values()) free.set(row.kind, free.get(row.kind)! - 1);
    for (const [kind, slots] of free) if (slots <= 0) free.delete(kind);
    return free;
  }

  /** Takes as many due tasks as there are free slots and starts them. Returns how many. */
  claim(): Promise<number> {
    if (this.#stopping) return Promise.resolve(0);
    const claiming = this.#claim();
    this.#claiming = claiming.catch(() => {});
    return claiming;
  }

  async #claim(): Promise<number> {
    const free = this.#free();
    if (free.size === 0) return 0;
    const { rows } = await this.#pool.query<TaskRow>(
      `with due as (
         select d.id from unnest($1::text[], $2::int[]) as w (kind, free)
          cross join lateral (
            select t.id from tasks t
             where t.kind = w.kind and t.status = 'ready' and t.run_at <= now()
             order by t.run_at limit w.free for update skip locked
          ) d
       )
       update tasks t
          set status = 'running', attempt = t.attempt + 1, lease_token = gen_random_uuid(), lease_until = now() + $3 * interval '1 millisecond'
         from due where t.id = due.id
       returning t.id, t.kind, t.input, t.status, t.attempt, t.lease_token, t.output, t.actor, t.correlation_id, t.causation_id, t.hops, t.created_at`,
      [[...free.keys()], [...free.values()], this.#options.leaseMs],
    );
    for (const row of rows) {
      const controller = new AbortController();
      const entry = { row, controller, renewedAt: performance.now(), finished: Promise.resolve() };
      this.#running.set(row.lease_token, entry);
      entry.finished = this.#carryOut(row, controller).finally(() => {
        this.#running.delete(row.lease_token);
        this.onFree();
      });
    }
    return rows.length;
  }

  /** Milliseconds until the next task is due that this process could take, at most `max`. */
  async untilNextDue(max: number): Promise<number> {
    const { rows } = await this.#pool.query<{ ms: number | null }>(
      `select (extract(epoch from min(run_at) - now()) * 1000)::float8 as ms from tasks where status = 'ready' and kind = any ($1)`,
      [[...this.#free().keys()]],
    );
    return Math.min(max, Math.max(1, Math.ceil(rows[0]?.ms ?? max)));
  }

  async #carryOut(row: TaskRow, controller: AbortController): Promise<void> {
    const definition = this.#definitions.get(row.kind)!;
    try {
      const outcome = row.output ?? (await this.#attempt(row, definition, controller));
      if (outcome) await this.#report(row, definition, outcome);
    } catch (error) {
      // Nothing at all could be stored. The lease runs out and another worker picks it up.
      this.#logger.error('task could not be settled, its lease will run out', { task: row.id, kind: row.kind, error: describe(error) });
    }
  }

  /** Does the work. Returns nothing if there is nothing to report yet, or nobody who wants to know. */
  async #attempt(row: TaskRow, definition: AnyTask, controller: AbortController): Promise<Outcome | undefined> {
    const db = this.#pool as unknown as Db;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(definition.timeoutMs)]);
    const context: TaskContext = {
      id: row.id,
      attempt: row.attempt,
      createdAt: row.created_at,
      signal,
      db,
      state: async (entity, id) => (await this.#log.state(db, entity, id)).state,
      events: (stream, first, last) => this.#log.readStream(db, stream, first - 1, last - first + 1),
      say: this.#say,
      execute: (command, label) => this.#execute(command, metaOf(row), derivedId('task', row.id, label)),
    };
    try {
      const value: unknown = await abortable(signal, definition.run(row.input, context));
      return { value: value ?? null };
    } catch (error) {
      const reason = controller.signal.aborted ? (controller.signal.reason as string) : undefined;
      if (reason === 'cancelled' || reason === 'taken over') return undefined;
      if (reason === 'stopping' && definition.whenLost === 'retry') {
        // Nothing went wrong, we are just leaving. Hand it back without counting the attempt.
        await this.#pool.query(
          `update tasks set status = 'ready', run_at = now(), attempt = attempt - 1, lease_until = null where id = $1 and lease_token = $2 and status = 'running'`,
          [row.id, row.lease_token],
        );
        return undefined;
      }
      const certain = error instanceof GiveUp || error instanceof Rejection;
      const lost = definition.whenLost === 'report' && !certain && !(error instanceof RetryAfter);
      if (lost || certain || row.attempt >= definition.attempts) return { failure: { reason: lost ? 'lost' : certain ? 'error' : 'exhausted', message: describe(error) } };
      await this.#tryLater(row, definition, error);
      return undefined;
    }
  }

  async #execute(command: CommandRef, meta: Meta, id: string): Promise<Applied> {
    const { applied, unit } = await transaction(this.#pool, async (db) => {
      const u = new Unit(db);
      return { applied: await this.#log.apply(u, command, meta, id), unit: u };
    });
    this.#afterCommit(unit);
    return applied;
  }

  /** Tells the owner what came of the task. If the owner cannot take it, the outcome is kept and told again later. */
  async #report(row: TaskRow, definition: AnyTask, outcome: Outcome): Promise<void> {
    try {
      if ('failure' in outcome) {
        const { reason, message } = outcome.failure;
        this.#logger.warn('task failed for good', { task: row.id, kind: row.kind, attempt: row.attempt, reason, message });
        await this.#finish(row, reason === 'lost' ? 'lost' : 'failed', definition.failed?.(row.input, outcome.failure), message);
      } else {
        await this.#finish(row, 'done', definition.done?.(row.input, outcome.value));
      }
    } catch (error) {
      await this.#keep(row, definition, outcome, error);
    }
  }

  /**
   * Ends the task and tells its owner, in one transaction. The lease token is the fence: a worker that was declared
   * dead and comes back finds that the task is no longer its own, and its result goes nowhere. So however often the
   * effect ran, its outcome is recorded once.
   *
   * One exception: if the task was declared `lost` and nobody ran it again, the late answer is the truth. It counts,
   * whether it is a yes or a no.
   */
  async #finish(row: TaskRow, status: 'done' | 'failed' | 'lost', command: CommandRef | undefined, error?: string): Promise<void> {
    const unit = await this.#persistently(async (db) => {
      const u = new Unit(db);
      const { rowCount } = await db.query(
        `update tasks set status = $3, finished_at = now(), output = null, last_error = $4
          where id = $1 and lease_token = $2 and status in ('running', 'lost')`,
        [row.id, row.lease_token, status, error ?? null],
      );
      if (rowCount !== 1) return undefined;
      if (command) await this.#tell(u, row, command, derivedId('task', row.id, status));
      return u;
    });
    if (unit) this.#afterCommit(unit);
    else this.#logger.info('result dropped: the task was cancelled or taken over', { task: row.id, kind: row.kind });
  }

  /** The owner may have moved on and say no. That is an answer too. */
  async #tell(unit: Unit, row: TaskRow, command: CommandRef, id: string): Promise<void> {
    try {
      await this.#log.apply(unit, command, metaOf(row), id);
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      this.#logger.info('result declined', { task: row.id, kind: row.kind, command: `${command.entity}.${command.command}`, code: error.code });
    }
  }

  /**
   * The work is done and the result is in our hands. If the database is away for a moment, wait for it: the
   * alternative is to do the work, and pay for it, once more.
   */
  async #persistently<T>(work: (db: Db) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(this.#pool, work);
      } catch (error) {
        if (attempt >= 7 || faultOf(error) === 'event') throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt * (0.5 + Math.random() / 2)));
      }
    }
  }

  /**
   * The work is done, only telling the owner failed. Keeps the outcome, so that an LLM answer or a charge is not bought
   * a second time because of a mistake in the code that receives it.
   */
  async #keep(row: TaskRow, definition: AnyTask, outcome: Outcome, error: unknown): Promise<void> {
    const message = describe(error);
    const reports = (row.output?.reports ?? 0) + 1;
    const stuck = reports >= MAX_REPORTS && faultOf(error) === 'event';
    const keep = async (db: Db) =>
      db.query(
        `update tasks set status = $3, output = $4, last_error = $5, run_at = now() + $6 * interval '1 millisecond', lease_until = null, finished_at = null
          where id = $1 and lease_token = $2 and status in ('running', 'lost')`,
        [row.id, row.lease_token, stuck ? 'stuck' : 'ready', toJson({ ...outcome, reports }), message, Math.min(60_000, this.#options.reportMs * 2 ** reports)],
      );
    const fields = { task: row.id, kind: row.kind, error: message };
    if (!stuck) {
      await this.#persistently(keep);
      this.#logger.warn('task finished, reporting it failed, trying again', fields);
      return;
    }
    this.#logger.error('task finished but its owner cannot take the result: needs a person. npm run ops -- tasks', fields);
    try {
      // The owner should not wait for ever because of it. As far as the owner is concerned, the result is lost.
      const command = 'value' in outcome ? definition.failed?.(row.input, { reason: 'lost', message: `the result could not be taken: ${message}` }) : undefined;
      const unit = await transaction(this.#pool, async (db) => {
        const u = new Unit(db);
        if ((await keep(db)).rowCount === 1 && command) await this.#tell(u, row, command, derivedId('task', row.id, 'lost'));
        return u;
      });
      this.#afterCommit(unit);
    } catch {
      await this.#persistently(keep);
    }
  }

  async #tryLater(row: TaskRow, definition: AnyTask, error: unknown): Promise<void> {
    const { firstMs, maxMs } = definition.backoff;
    // Jitter, so that a thousand tasks that failed together do not all come back together.
    const backoff = Math.min(maxMs, firstMs * 2 ** Math.min(row.attempt - 1, 20)) * (0.5 + Math.random() / 2);
    const wait = error instanceof RetryAfter ? Math.max(error.ms, backoff) : backoff;
    const message = describe(error);
    const postpone = (andTell: boolean) =>
      this.#persistently(async (db) => {
        const u = new Unit(db);
        const { rowCount } = await db.query(
          `update tasks set status = 'ready', run_at = now() + $3 * interval '1 millisecond', last_error = $4, lease_until = null
            where id = $1 and lease_token = $2 and status = 'running'`,
          [row.id, row.lease_token, wait, message],
        );
        const command = andTell && rowCount === 1 ? definition.delayed?.(row.input, { attempt: row.attempt, message }) : undefined;
        if (command) await this.#tell(u, row, command, derivedId('task', row.id, 'delayed', row.attempt));
        return u;
      });
    let unit: Unit;
    try {
      unit = await postpone(true);
    } catch (second) {
      if (faultOf(second) !== 'event') throw second;
      // Telling the owner of a delay is a courtesy. Whether the task goes on must not depend on it.
      this.#logger.error('the owner of a task cannot be told that it is delayed', { task: row.id, kind: row.kind, error: describe(second) });
      unit = await postpone(false);
    }
    this.#afterCommit(unit);
    this.#logger.info('task will be tried again', { task: row.id, kind: row.kind, attempt: row.attempt, inMs: Math.round(wait), error: message });
  }

  /**
   * Renews the leases of everything running here and finds out what was cancelled meanwhile. Uses its own connection:
   * waiting for a pooled one behind blocked requests would let every lease expire at once.
   */
  async beat(): Promise<void> {
    if (this.#running.size === 0) return;
    const now = performance.now();
    for (const r of this.#running.values()) {
      // This process was frozen for longer than the lease (a sleeping laptop, a stopped container). Somebody else is
      // doing this again by now, unless it is something that is never done twice: then the outcome here still counts.
      if (now - r.renewedAt > this.#options.leaseMs && this.#definitions.get(r.row.kind)!.whenLost === 'retry') r.controller.abort('taken over');
    }
    try {
      // This line may go dead without a sign. Noticing it and making a new one has to fit into one lease.
      this.#heartbeat ??= await connect({ url: this.#url, name: 'event-backbone heartbeat', answerWithinMs: this.#options.leaseMs / 4 });
      if (this.#stopped) return void (await this.#heartbeat.end());
      const mine = [...this.#running.values()];
      const ids = mine.map((r) => r.row.id);
      const tokens = mine.map((r) => r.row.lease_token);
      // A row that is locked right now belongs to a task that is just finishing. Skipping it keeps the other renewals
      // from waiting behind it.
      await this.#heartbeat.query(
        `with mine as (select t.id from tasks t join unnest($1::uuid[], $2::uuid[]) as m (id, token) on m.id = t.id and m.token = t.lease_token
                        where t.status = 'running' order by t.id for update of t skip locked)
         update tasks t set lease_until = now() + $3 * interval '1 millisecond' from mine where t.id = mine.id`,
        [ids, tokens, this.#options.leaseMs],
      );
      const { rows } = await this.#heartbeat.query<{ id: string; status: string; lease_token: string }>('select id, status, lease_token from tasks where id = any ($1)', [ids]);
      const current = new Map(rows.map((row) => [row.id, row]));
      for (const r of mine) {
        const row = current.get(r.row.id);
        if (row?.lease_token === r.row.lease_token && row.status === 'running') r.renewedAt = now;
        else if (row?.status === 'cancelled') r.controller.abort('cancelled');
        else if (row?.lease_token !== r.row.lease_token) r.controller.abort('taken over');
      }
    } catch (error) {
      void this.#heartbeat?.end().catch(() => {});
      this.#heartbeat = undefined;
      throw error;
    }
  }

  /** Deals with one task whose worker has gone. False when there is none. */
  async reap(): Promise<boolean> {
    const { rows } = await this.#pool.query<TaskRow>(
      `with gone as (
         select id from tasks where status = 'running' and lease_until < now() and kind = any ($1)
          order by lease_until limit 1 for update skip locked
       )
       update tasks t
          set lease_token = case when t.kind = any ($3) then gen_random_uuid() else t.lease_token end,
              lease_until = now() + $2 * interval '1 millisecond'
         from gone where t.id = gone.id
       returning t.id, t.kind, t.input, t.status, t.attempt, t.lease_token, t.output, t.actor, t.correlation_id, t.causation_id, t.hops, t.created_at`,
      [[...this.#definitions.keys()], this.#options.leaseMs, [...this.#definitions.values()].filter((d) => d.whenLost === 'retry').map((d) => d.kind)],
    );
    const row = rows[0];
    if (!row) return false;
    const definition = this.#definitions.get(row.kind)!;
    const message = 'the worker disappeared while the task was running';
    this.#logger.warn('found a task without a worker', { task: row.id, kind: row.kind, attempt: row.attempt, whenLost: definition.whenLost });
    // The work itself was done; the worker went while it was telling the owner.
    if (row.output) await this.#keep(row, definition, row.output, new Error(message));
    else if (definition.whenLost === 'report') await this.#report(row, definition, { failure: { reason: 'lost', message } });
    else if (row.attempt >= definition.attempts) await this.#report(row, definition, { failure: { reason: 'exhausted', message } });
    else await this.#tryLater(row, definition, new Error(message));
    return true;
  }

  /** Finished tasks are kept for a week, for tracing. Stuck ones stay until somebody has dealt with them. */
  async tidy(): Promise<number> {
    const { rowCount } = await this.#pool.query(
      `delete from tasks where id in (select id from tasks where finished_at < now() - interval '7 days' and status <> 'stuck' limit 5000)`,
    );
    return rowCount ?? 0;
  }

  /** Takes on nothing new, gives running tasks a chance to finish, then hands the rest back. */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    // A claim that is on its way to the database may still bring something in.
    await this.#claiming;
    const all = () => Promise.all([...this.#running.values()].map((r) => r.finished));
    const timeout = AbortSignal.timeout(Math.max(1, graceMs));
    await abortable(timeout, all()).catch(() => {});
    for (const r of this.#running.values()) r.controller.abort('stopping');
    await all();
    this.#stopped = true;
    await this.#heartbeat?.end().catch(() => {});
    this.#heartbeat = undefined;
  }
}

/** What a task causes goes back to the task, and through it to what caused the task. */
function metaOf(row: TaskRow): Meta {
  return { actor: row.actor, correlationId: row.correlation_id, causationId: row.id, hops: row.hops + 1 };
}

/** Stops waiting when the signal fires, even if the work itself pays no attention to it. */
function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, rejectWith) => {
    const stop = () => rejectWith(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, rejectWith).finally(() => signal.removeEventListener('abort', stop));
  });
}
