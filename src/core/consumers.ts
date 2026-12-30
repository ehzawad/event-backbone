import { Abandoned, connect, createPool, faultOf, inTime, transaction, type Db, type Pool } from './db.ts';
import { Rejection, type CommandRef } from './entity.ts';
import type { AnyEventType, StoredEvent, StoredOf } from './events.ts';
import { derivedId } from './ids.ts';
import { COLUMNS, Unit, type EventRow, type Log, type Meta } from './log.ts';
import { describe, type Logger } from './logger.ts';
import type { TaskQueue, TaskRequest } from './tasks.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Definitions

export interface Handler<C, R> {
  types: string[];
  handle: (event: StoredEvent, ctx: C) => R | Promise<R>;
}

/** Ties a handler to one or more event types, so that `event.data` is typed. */
export function on<E extends AnyEventType, C, R>(types: E | readonly E[], handle: (event: StoredOf<E>, ctx: C) => R | Promise<R>): Handler<C, R> {
  const list = (Array.isArray(types) ? types : [types]) as readonly E[];
  return { types: list.map((t) => t.type), handle: handle as unknown as Handler<C, R>['handle'] };
}

/**
 * Turns events into tables that are easy to read. Can be thrown away and rebuilt at any time, so it may write to its
 * own tables and nothing else.
 *
 * Partitions are handled in parallel. Rows that belong to one stream, or are only ever inserted, are safe. If two
 * streams can update the same row (a grand total, a count per customer), set `shared`.
 */
export interface Projection {
  kind: 'projection';
  name: string;
  /** Raise it when the handlers or the tables change: the projection is then rebuilt from the first event. */
  revision: number;
  tables: string[];
  /** Different streams update the same rows. Handles one batch at a time; without it, parallel batches deadlock or lose updates. */
  shared?: boolean;
  handlers: Handler<{ db: Db }, void>[];
}

export interface ReactorContext {
  db: Db;
  /** The state of an entity, never older than the event being handled. Projections may lag behind it; this does not. */
  state<S>(entity: { name: string; initial: () => S; stream(id: string): string }, id: string): Promise<S>;
}

export type Reaction =
  /**
   * At most one per event. If the entity rejects it, that was the answer and the matter is closed. When the sender has
   * to hear about a "no", let the entity say it as an event (`driver.busy`) and react to that.
   */
  | { command: CommandRef }
  | { task: TaskRequest }
  /** Calls off everything queued or running in a scope. */
  | { cancel: string };

/**
 * Makes things happen because something happened. Runs once per event and is never replayed: rebuilding a table is
 * harmless, sending last year's e-mails again is not.
 */
export interface Reactor {
  kind: 'reactor';
  name: string;
  revision: number;
  /** Where a reactor starts that is new to an existing log. From the beginning means: react to everything that ever happened. */
  startFrom: 'now' | 'beginning';
  handlers: Handler<ReactorContext, Reaction[] | void>[];
}

export type Consumer = Projection | Reactor;

export function defineProjection(p: Omit<Projection, 'kind' | 'revision'> & { revision?: number }): Projection {
  return { kind: 'projection', revision: 1, ...p };
}

export function defineReactor(r: Omit<Reactor, 'kind' | 'revision' | 'startFrom'> & { revision?: number; startFrom?: Reactor['startFrom'] }): Reactor {
  return { kind: 'reactor', revision: 1, startFrom: 'now', ...r };
}

// ---------------------------------------------------------------------------------------------------------------------
// Runtime

export interface ConsumerOptions {
  /** Wait after the 1st, 2nd … failure of the same event. When the list runs out, a person has to look. */
  retryDelaysMs: number[];
  batchSize: number;
  /** After this many different streams have failed and nothing has worked in between, the fault is ours, not theirs. */
  suspectAfter: number;
  /** How long a partition then rests before its next event is tried again. Doubles each time, up to five minutes. */
  suspectPauseMs: number;
  /** Handlers only talk to the database. One that takes longer than this is not going to finish. */
  handlerMs: number;
}

export const CONSUMER_DEFAULTS: ConsumerOptions = {
  retryDelaysMs: [1_000, 5_000, 30_000, 120_000, 600_000, 3_600_000, 6 * 3_600_000, 12 * 3_600_000],
  batchSize: 200,
  suspectAfter: 5,
  suspectPauseMs: 5_000,
  // Has to be less than the time after which Postgres ends an idle transaction, see `LIMITS`.
  handlerMs: 8_000,
};

/** An event that was being handled when its worker died this many times is not given a further chance. */
const MAX_DEATHS = 3;
/** The same if only the connection broke. That is hardly ever the event's fault, but some statements crash Postgres itself. */
const MAX_LOSSES = 10;

class Deadly extends Error {
  constructor(note: Note) {
    super(note.starts > MAX_DEATHS ? `the worker died ${MAX_DEATHS} times while handling this event` : `the database connection broke ${MAX_LOSSES} times while handling this event`);
    this.name = 'Deadly';
  }
}

/** What is known about the last attempt at a piece of work, see `#note`. */
interface Note {
  /** How often it was started without ever coming to an end. */
  starts: number;
  losses: number;
  /** Something in this stretch failed before: one event at a time, so that only the guilty one is set aside. */
  careful: boolean;
}

/** Where to work: one consumer, one partition. */
interface Place {
  consumer: Registered;
  partition: number;
}

/** What one step has come to so far. Kept outside the transaction, because it is needed most when that fails. */
interface Turn {
  at?: Place;
  /** As they stand in the log. Lifting an old one to its new form can fail too, and must only hurt that one. */
  events: EventRow[];
  /** These events had been set aside and are due again. Otherwise they are new. */
  parked: boolean;
  /** There is a note about them, see `#note`. */
  noted: boolean;
  handled: number;
  unit?: Unit;
  leave: () => void;
}

/**
 * Many side by side, or one alone. When a process dies, everything it was doing is a suspect. So a suspect is tried
 * alone the next time: if the process dies again, there is no doubt who did it, and nobody innocent is set aside.
 */
class Room {
  #inside = 0;
  #alone = 0;
  #waiting: (() => void)[] = [];

  async enter(alone: boolean): Promise<() => void> {
    if (alone) {
      // Nobody new gets in from now on; wait for the others to leave.
      while (this.#alone > 0) await this.#change();
      this.#alone = 1;
      while (this.#inside > 0) await this.#change();
      return () => this.#leave(() => (this.#alone = 0));
    }
    while (this.#alone > 0) await this.#change();
    this.#inside++;
    return () => this.#leave(() => this.#inside--);
  }

  #change(): Promise<void> {
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  #leave(update: () => void): void {
    update();
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const go of waiting) go();
  }
}

/** A consumer with its handlers looked up by event type. */
type Registered = { [K in Consumer['kind']]: Extract<Consumer, { kind: K }> & { on: Map<string, Extract<Consumer, { kind: K }>['handlers'][number]['handle']>; types: string[] } }[Consumer['kind']];

function prepare(consumer: Consumer): Registered {
  const handlers = new Map<string, unknown>();
  for (const h of consumer.handlers) {
    for (const type of h.types) {
      if (handlers.has(type)) throw new Error(`consumer ${consumer.name} handles ${type} twice`);
      handlers.set(type, h.handle);
    }
  }
  return { ...consumer, on: handlers, types: [...handlers.keys()] } as Registered;
}

/** What has gone wrong for a consumer since anything last went right. */
interface Streak {
  streams: Set<string>;
  /** Partitions that were sent to rest because of it: how often, and until when. */
  rests: Map<number, { times: number; until: number }>;
}

export class ConsumerRunner {
  readonly #pool: Pool;
  /** Its own small pool: its commits skip the disk flush, which is fine for a note that only has to outlive a process. */
  readonly #notes: Pool;
  readonly #url: string;
  readonly #log: Log;
  readonly #tasks: TaskQueue;
  readonly #logger: Logger;
  readonly #options: ConsumerOptions;
  readonly #afterCommit: (unit: Unit) => void;
  readonly #consumers = new Map<string, Registered>();
  /** Consumers whose stored revision is newer than this process's code. */
  readonly refused = new Map<string, string>();
  readonly #streaks = new Map<string, Streak>();
  /** Where the last piece of work was a parked one. New events have their turn next. */
  readonly #wasParked = new Set<string>();
  readonly #resting = new Map<string, { until: number; failures: number }>();
  readonly #room = new Room();

  constructor(deps: {
    pool: Pool;
    url: string;
    log: Log;
    tasks: TaskQueue;
    logger: Logger;
    options: ConsumerOptions;
    afterCommit: (unit: Unit) => void;
    consumers: readonly Consumer[];
  }) {
    this.#pool = deps.pool;
    this.#url = deps.url;
    this.#log = deps.log;
    this.#tasks = deps.tasks;
    this.#logger = deps.logger;
    this.#options = deps.options;
    this.#afterCommit = deps.afterCommit;
    this.#notes = createPool({ url: deps.url, max: 2, name: 'event-backbone notes', quickCommit: true });
    for (const c of deps.consumers) {
      if (this.#consumers.has(c.name)) throw new Error(`consumer ${c.name} is defined twice`);
      const registered = prepare(c);
      for (const type of registered.types) if (!deps.log.registry.get(type)) throw new Error(`consumer ${c.name} listens for ${type}, which no entity declares`);
      this.#consumers.set(c.name, registered);
    }
  }

  async close(): Promise<void> {
    await this.#notes.end();
  }

  has(name: string): boolean {
    return this.#consumers.has(name);
  }

  /**
   * Creates the cursors of consumers the database has not seen, and brings the others up to this revision. Has to
   * finish before the first command is accepted: a reactor that starts from "now" must not miss the first event.
   *
   * With `justLooking` it changes nothing: somebody who only wants to see how things are must not upgrade anything
   * and thereby stop the workers that are running.
   */
  async register(db: Db, { justLooking = false } = {}): Promise<void> {
    for (const c of this.#consumers.values()) {
      const { rows } = await db.query<{ revision: number }>('select max(revision) as revision from cursors where consumer = $1 having count(*) > 0', [c.name]);
      const stored = rows[0]?.revision;
      if (justLooking) {
        if ((stored ?? 0) > c.revision) this.refused.set(c.name, `the database has revision ${stored}, this code has ${c.revision}`);
        continue;
      }
      // Partitions that were added since. Nothing can be in them yet that this consumer has not seen.
      if (stored !== undefined) await db.query('insert into cursors (consumer, partition, position, revision) select $1, partition, 0, $2 from log_partitions on conflict do nothing', [c.name, stored]);
      if (stored === undefined) {
        const fromNow = c.kind === 'reactor' && c.startFrom === 'now';
        await db.query(
          `insert into cursors (consumer, partition, position, revision)
           select $1, partition, case when $2 then head else 0 end, $3 from log_partitions on conflict do nothing`,
          [c.name, fromNow, c.revision],
        );
        this.#logger.info('new consumer', { consumer: c.name, startsFrom: fromNow ? 'now' : 'beginning' });
      } else if (stored > c.revision) {
        const why = `the database has revision ${stored}, this code has ${c.revision}`;
        this.refused.set(c.name, why);
        this.#logger.error('consumer not started: newer code has been here. Its events wait. To go back on purpose: npm run ops -- take-back', { consumer: c.name, why });
      } else if (stored < c.revision) {
        if (c.kind === 'projection') await this.rebuild(c.name);
        else await db.query('update cursors set revision = $2 where consumer = $1', [c.name, c.revision]);
        this.#logger.info('consumer upgraded', { consumer: c.name, from: stored, to: c.revision });
      }
    }
  }

  /**
   * Rebuilds a projection from the first event, in one transaction: readers go on seeing the old tables until the new
   * ones are complete. Emptying them with TRUNCATE would show everybody an empty page in the meantime.
   *
   * An event that cannot be handled is set aside here too. If that happens to several streams, it is the code, and
   * everything stays as it was.
   */
  async rebuild(name: string): Promise<number> {
    const projection = this.#consumers.get(name);
    if (projection?.kind !== 'projection') throw new Error(`${name} is not a projection of this application`);
    const client = await connect({ url: this.#url, name: `rebuild ${name}` });
    const failed = new Map<string, string>();
    let handled = 0;
    let worked = 0;
    try {
      await client.query('begin');
      const { rows: cursors } = await client.query<{ partition: number }>('select partition from cursors where consumer = $1 order by partition for update', [name]);
      for (const table of projection.tables) await client.query(`delete from ${table}`);
      await client.query('delete from parked_events where consumer = $1', [name]);
      const tooMuch = () => `rebuilding ${name} was called off and nothing was changed, because the code seems to be at fault:\n  ${[...failed.values()].join('\n  ')}`;
      const once = async (row: EventRow) => {
        if (failed.has(row.stream)) await this.#queueUp(client, name, row);
        else await inTime(this.#options.handlerMs, projection.on.get(row.type)!(this.#log.toEvent(row), { db: client }));
      };
      /** False if it failed. The transaction is then as if nothing had been tried. */
      const attempt = async (events: EventRow[]): Promise<{ error: unknown } | undefined> => {
        await client.query('savepoint attempt');
        try {
          for (const event of events) await once(event);
          await client.query('release savepoint attempt');
          worked += events.filter((e) => !failed.has(e.stream)).length;
          return undefined;
        } catch (error) {
          if (faultOf(error) !== 'event' || error instanceof Abandoned) throw error;
          await client.query('rollback to savepoint attempt');
          return { error };
        }
      };
      for (const { partition } of cursors) {
        const { rows } = await client.query<{ head: number }>('select head from log_partitions where partition = $1', [partition]);
        const head = rows[0]!.head;
        let position = 0;
        while (position < head) {
          const events = await this.#read(client, partition, position, head, projection.types, 1_000);
          if (events.length > 0 && (await attempt(events))) {
            // One of them is the reason. Go through them one by one to find it.
            for (const event of events) {
              const failure = await attempt([event]);
              if (!failure) continue;
              failed.set(event.stream, `${event.stream} #${event.seq} (${event.type}): ${describe(failure.error)}`);
              if (failed.size >= this.#options.suspectAfter) throw new Error(tooMuch());
              await this.#setAside(client, name, event, 1, describe(failure.error), this.#options.retryDelaysMs[0]);
            }
          }
          handled += events.length;
          position = events.length < 1_000 ? head : events.at(-1)!.offset;
        }
        await client.query('update cursors set position = $3, revision = $4 where consumer = $1 and partition = $2', [name, partition, head, projection.revision]);
      }
      if (failed.size > 0 && worked === 0) throw new Error(tooMuch());
      await client.query('commit');
    } finally {
      await client.end();
    }
    for (const event of failed.values()) this.#logger.error('an event could not be handled during a rebuild and was set aside', { consumer: name, event });
    return handled;
  }

  /** Finds a partition with work for one of this process's consumers and does a piece of it. False when there is nothing to do. */
  async step(): Promise<boolean> {
    const turn: Turn = { events: [], parked: false, noted: false, handled: 0, leave: () => {} };
    try {
      const worked = await transaction(this.#pool, (db) =>
        this.#take(db, turn).catch((error: unknown) => {
          // Before the lock is given back. Otherwise the next loop would run into the same thing at once.
          if (turn.at) this.#resting.set(key(turn.at), { failures: 0, ...this.#resting.get(key(turn.at)), until: Infinity });
          throw error;
        }),
        // Also when it failed: whoever waits at the door may hold the very lock that is needed next.
      ).finally(() => turn.leave());
      if (turn.at) {
        this.#resting.delete(key(turn.at));
        // Merely queueing events behind a parked one proves nothing about the code.
        if (turn.handled > 0) this.#acquit(turn.at.consumer);
      }
      if (turn.unit) this.#afterCommit(turn.unit);
      return worked;
    } catch (error) {
      if (!turn.at) throw error;
      await this.#failed(turn.at, turn, error);
      return true;
    }
  }

  async #take(db: Db, turn: Turn): Promise<boolean> {
    const mine = [...this.#consumers.values()].filter((c) => !this.refused.has(c.name));
    const now = Date.now();
    const resting = [...this.#resting].filter(([, rest]) => rest.until > now).map(([k]) => k);
    // Only WHICH cursor was locked can be trusted from this statement. When it had to look twice at a row that had
    // just changed, the other tables it joined are still seen as they were before.
    const { rows } = await db.query<{ consumer: string; partition: number }>(
      `select c.consumer, c.partition
         from cursors c
         join unnest($1::text[], $2::int[]) as mine (consumer, revision) on mine.consumer = c.consumer and mine.revision = c.revision
         join log_partitions p on p.partition = c.partition
        where (p.head > c.position or exists (select 1 from parked_events e where e.consumer = c.consumer and e.partition = c.partition and ${DUE_HEAD}))
          and c.consumer || '/' || c.partition <> all ($3)
        order by c.touched_at
        limit 1
          for update of c skip locked`,
      [mine.map((c) => c.name), mine.map((c) => c.revision), resting],
    );
    if (!rows[0]) return false;
    const consumer = this.#consumers.get(rows[0].consumer)!;
    const at: Place = { consumer, partition: rows[0].partition };
    turn.at = at;
    if (consumer.kind === 'projection' && consumer.shared) await db.query('select pg_advisory_xact_lock(hashtext($1))', [`projection ${consumer.name}`]);

    const { rows: places } = await db.query<{ position: number; head: number; parked: string[] | null }>(
      `select c.position, p.head,
              (select array_agg(distinct stream) from parked_events e where e.consumer = c.consumer and e.partition = c.partition) as parked
         from cursors c join log_partitions p using (partition)
        where c.consumer = $1 and c.partition = $2`,
      [consumer.name, at.partition],
    );
    const { position, head, parked } = places[0]!;
    const blocked = new Set(parked);
    const unit = new Unit(db);
    turn.unit = unit;

    const limit = consumer.kind === 'projection' ? this.#options.batchSize : Math.min(50, this.#options.batchSize);
    // Old and new take turns. Otherwise a stream with a long backlog would hold up its neighbours until it is done.
    const newFirst = this.#wasParked.delete(key(at)) && head > position;
    const due = blocked.size > 0 && !newFirst ? await this.#dueParked(db, at, limit) : [];
    turn.parked = due.length > 0;
    turn.events = turn.parked ? due : await this.#read(db, at.partition, position, head, consumer.types, limit);
    if (turn.parked) this.#wasParked.add(key(at));

    let reached = turn.events.length < limit ? head : turn.events.at(-1)!.offset;
    const finished: number[] = [];
    if (turn.events.length > 0) {
      // First in, then the note. What still waits at the door when the process dies has nothing to do with it.
      turn.leave = await this.#room.enter(await this.#isSuspect(at, turn));
      const note = await this.#note(at, turn);
      turn.noted = true;
      if (note.careful && turn.events.length > 1) {
        turn.events = [turn.events[0]!];
        reached = turn.events[0]!.offset;
      }
      if (turn.events.length === 1 && (note.starts > MAX_DEATHS || note.losses >= MAX_LOSSES)) throw new Deadly(note);
      for (const event of turn.events) {
        if (!turn.parked && blocked.has(event.stream)) {
          await this.#queueUp(db, consumer.name, event);
          continue;
        }
        const wrote = await this.#handle(consumer, event, unit);
        turn.handled++;
        finished.push(event.offset);
        if (wrote) {
          // It wrote to a stream and holds that partition's lock. Commit before touching anything else.
          reached = event === turn.events.at(-1) ? reached : event.offset;
          break;
        }
      }
    }
    if (turn.parked) await db.query('delete from parked_events where consumer = $1 and partition = $2 and "offset" = any ($3)', [consumer.name, at.partition, finished]);
    await db.query('update cursors set position = $3, touched_at = clock_timestamp() where consumer = $1 and partition = $2', [consumer.name, at.partition, turn.parked ? position : reached]);
    return true;
  }

  /** Runs the handler. True when it wrote to a stream, after which this transaction must not go on to another event. */
  async #handle(consumer: Registered, row: EventRow, unit: Unit): Promise<boolean> {
    const event = this.#log.toEvent(row);
    const { handlerMs } = this.#options;
    if (consumer.kind === 'projection') {
      await inTime(handlerMs, consumer.on.get(event.type)!(event, { db: unit.db }));
      return false;
    }
    const ctx: ReactorContext = { db: unit.db, state: async (entity, id) => (await this.#log.state(unit.db, entity, id)).state };
    const reactions = (await inTime(handlerMs, consumer.on.get(event.type)!(event, ctx))) ?? [];
    const commands = reactions.filter((r) => 'command' in r);
    if (commands.length > 1) throw new Error(`reactor ${consumer.name} answered ${event.type} with ${commands.length} commands: send one, and let its event cause the next`);

    const meta: Meta = { actor: `system/${consumer.name}`, correlationId: event.correlationId, causationId: event.id, hops: event.hops + 1 };
    // Tasks first: a finishing task locks its own row before the partition, so this has to go the same way round.
    for (const [i, r] of reactions.entries()) {
      if ('cancel' in r) await this.#tasks.cancel(unit, r.cancel);
      else if ('task' in r) await this.#tasks.enqueue(unit, r.task, meta, derivedId('reaction', consumer.name, event.id, i));
    }
    const wanted = commands[0];
    if (!wanted) return false;
    try {
      await this.#log.apply(unit, wanted.command, meta, derivedId('reaction', consumer.name, event.id, 'command'));
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      this.#logger.info('command declined', { consumer: consumer.name, command: `${wanted.command.entity}.${wanted.command.command}`, code: error.code });
    }
    return true;
  }

  async #read(db: Db, partition: number, after: number, upto: number, types: string[], limit: number): Promise<EventRow[]> {
    const { rows } = await db.query<EventRow>(
      `select ${COLUMNS} from events where partition = $1 and "offset" > $2 and "offset" <= $3 and type = any ($4) order by "offset" limit $5`,
      [partition, after, upto, types, limit],
    );
    return rows;
  }

  /**
   * The parked event whose turn it is. If it has not failed itself but was only waiting behind one that had, the events
   * waiting behind it come along: a long queue one by one would take for ever.
   */
  async #dueParked(db: Db, { consumer, partition }: Place, limit: number): Promise<EventRow[]> {
    const { rows } = await db.query<{ stream: string; offset: number; attempts: number }>(
      `select stream, "offset", attempts from parked_events e where e.consumer = $1 and e.partition = $2 and ${DUE_HEAD} order by e."offset" limit 1`,
      [consumer.name, partition],
    );
    const first = rows[0];
    if (!first) return [];
    const { rows: events } = await db.query<EventRow>(
      `select ${COLUMNS.split(', ').map((c) => `l.${c}`).join(', ')}
         from parked_events e join events l on l.partition = e.partition and l."offset" = e."offset"
        where e.consumer = $1 and e.stream = $2 and e."offset" >= $3 order by e."offset" limit $4`,
      [consumer.name, first.stream, first.offset, first.attempts > 0 ? 1 : limit],
    );
    return events;
  }

  async #isSuspect({ consumer, partition }: Place, { events, parked }: Turn): Promise<boolean> {
    const { rows } = await this.#notes.query('select 1 from inflight where consumer = $1 and partition = $2 and parked = $3 and "offset" = $4 and starts > 0', [consumer.name, partition, parked, events[0]!.offset]);
    return rows.length > 0;
  }

  /**
   * Leaves a note of what is about to be handled, before it is. If the same note is found again, the attempt before
   * this one never finished. `careful` stays on until everything that was in that attempt has been got past.
   */
  async #note({ consumer, partition }: Place, { events, parked }: Turn): Promise<Note> {
    const { rows } = await this.#notes.query<Note>(
      `insert into inflight as i (consumer, partition, parked, "offset", upto, starts) values ($1, $2, $3, $4, $5, 1)
       on conflict (consumer, partition, parked) do update set
         "offset" = excluded."offset",
         upto = excluded.upto,
         starts = case when i."offset" = excluded."offset" then i.starts + 1 else 1 end,
         losses = case when i."offset" = excluded."offset" then i.losses else 0 end,
         careful_until = case when i."offset" = excluded."offset" and i.starts > 0 then greatest(i.careful_until, i.upto) else i.careful_until end
       returning starts, losses, careful_until >= "offset" as careful`,
      [consumer.name, partition, parked, events[0]!.offset, events.at(-1)!.offset],
    );
    return rows[0]!;
  }

  /** This attempt failed, but the process is still here to tell the tale. So whatever it was, it was not deadly. */
  async #survived({ consumer, partition }: Place, { events, parked }: Turn, changes: string): Promise<void> {
    const where = [consumer.name, partition, parked, events[0]!.offset, events.at(-1)!.offset];
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#notes.query(`update inflight set ${changes} where consumer = $1 and partition = $2 and parked = $3 and "offset" = $4 and upto >= $5`, where);
        return;
      } catch {
        // Then the note stays as it is, and the event is one step closer to being called deadly.
        if (attempt >= 7) return;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }

  async #failed(at: Place, turn: Turn, error: unknown): Promise<void> {
    const failures = (this.#resting.get(key(at))?.failures ?? 0) + 1;
    // Nobody else in this process goes there until it is clear what to do.
    this.#resting.set(key(at), { until: Infinity, failures });
    let pause = 1_000;
    try {
      pause = await this.#dealWith(at, turn, error, failures);
    } finally {
      this.#resting.set(key(at), { until: Date.now() + pause, failures });
    }
  }

  /** Returns for how long to leave this partition alone. Without that, one that keeps failing would starve the others. */
  async #dealWith(at: Place, turn: Turn, error: unknown, failures: number): Promise<number> {
    const { consumer, partition } = at;
    const { events } = turn;
    const fault = faultOf(error);
    const where = { consumer: consumer.name, partition, error: describe(error) };
    const backoff = (firstMs: number) => Math.min(10_000, firstMs * 2 ** Math.min(failures - 1, 10)) * (0.5 + Math.random());

    if (fault === 'connection') {
      this.#logger.warn('lost the database connection', where);
      if (turn.noted) await this.#survived(at, turn, 'starts = greatest(0, starts - 1), losses = losses + 1');
      return backoff(200);
    }
    if (error instanceof Deadly) {
      // No further attempts by itself: each one would cost a process, and everything that process is doing. Set it
      // aside first and forget about its past afterwards. The other way round, somebody could still pick it up.
      await this.#park(consumer, events[0]!, describe(error), true);
      await this.#survived(at, turn, 'starts = 0, losses = 0');
      return 0;
    }
    if (!turn.noted) {
      if (fault !== 'conflict') this.#logger.error('could not look for the next events, trying again', where);
      return backoff(fault === 'conflict' ? 5 : 200);
    }
    // After a failed batch, go through it one event at a time.
    await this.#survived(at, turn, `starts = 0, losses = 0${events.length > 1 ? ', careful_until = greatest(careful_until, $5)' : ''}`);
    if (fault === 'conflict') {
      if (consumer.kind === 'projection' && !consumer.shared) this.#logger.warn('two streams updated the same row of a projection: if this keeps happening, define it with `shared: true`', where);
      return backoff(5);
    }
    if (fault === 'system') {
      this.#logger.error('this would have hit any event: nothing was set aside, trying again', where);
      return backoff(200);
    }
    if (events.length > 1) return 0;

    const event = events[0]!;
    const streak = this.#streaks.get(consumer.name) ?? { streams: new Set(), rests: new Map() };
    this.#streaks.set(consumer.name, streak);
    streak.streams.add(event.stream);
    if (streak.streams.size < this.#options.suspectAfter) {
      await this.#park(consumer, event, describe(error));
      return 0;
    }
    const rest = streak.rests.get(partition) ?? { times: 0, until: 0 };
    streak.rests.set(partition, rest);
    // Two loops may run into it at the same moment. That counts once.
    if (rest.until <= Date.now()) {
      const pause = Math.min(300_000, this.#options.suspectPauseMs * 2 ** rest.times++);
      rest.until = Date.now() + pause;
      this.#logger.error('several streams in a row failed: assuming the code is at fault, not the events. Nothing more is set aside until something works', { ...where, pauseMs: pause });
    }
    return Math.max(0, rest.until - Date.now());
  }

  /** Something worked, so it is not the code. What was held back because of that suspicion gets its turn now. */
  #acquit(consumer: Consumer): void {
    const streak = this.#streaks.get(consumer.name);
    if (!streak) return;
    this.#streaks.delete(consumer.name);
    for (const partition of streak.rests.keys()) this.#resting.delete(key({ consumer, partition }));
  }

  /**
   * Sets one event aside for this consumer, so that all other streams keep moving. Later events of the same stream
   * queue up behind it: handling "refunded" before "paid" would be worse than handling it late.
   */
  async #park(consumer: Consumer, event: EventRow, reason: string, forGood = false): Promise<void> {
    const at = [consumer.name, event.partition, event.offset];
    await transaction(this.#pool, async (db) => {
      const { rows } = await db.query<{ position: number }>('select position from cursors where consumer = $1 and partition = $2 for update', at.slice(0, 2));
      const { rows: before } = await db.query<{ attempts: number }>('select attempts from parked_events where consumer = $1 and partition = $2 and "offset" = $3', at);
      // Somebody else handled it between our rollback and now.
      if (!before[0] && rows[0]!.position >= event.offset) return;
      const attempts = (before[0]?.attempts ?? 0) + 1;
      const delay = forGood ? undefined : this.#options.retryDelaysMs[attempts - 1];
      await this.#setAside(db, consumer.name, event, attempts, reason, delay);
      if (!before[0]) await db.query('update cursors set position = $3 where consumer = $1 and partition = $2', at);
      const fields = { consumer: consumer.name, stream: event.stream, seq: event.seq, type: event.type, attempts, error: reason };
      if (delay === undefined) this.#logger.error('event given up: needs a person. npm run ops -- parked', fields);
      else this.#logger.warn('event set aside, will be tried again', fields);
    });
  }

  /** Without a delay there is no further attempt, unless somebody asks for one. */
  async #setAside(db: Db, consumer: string, event: EventRow, attempts: number, reason: string, delayMs: number | undefined): Promise<void> {
    await db.query(
      `insert into parked_events (consumer, partition, "offset", stream, attempts, next_attempt_at, dead, last_error)
       values ($1, $2, $3, $4, $5, now() + $6 * interval '1 millisecond', $7, $8)
       on conflict (consumer, partition, "offset") do update
          set attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at, dead = excluded.dead, last_error = excluded.last_error`,
      [consumer, event.partition, event.offset, event.stream, attempts, delayMs ?? 0, delayMs === undefined, reason],
    );
  }

  /** An earlier event of the same stream has been set aside, so this one has to wait. */
  async #queueUp(db: Db, consumer: string, event: EventRow): Promise<void> {
    await db.query('insert into parked_events (consumer, partition, "offset", stream) values ($1, $2, $3, $4)', [consumer, event.partition, event.offset, event.stream]);
  }

  /** How long there is nothing to do, unless somebody announces something: until the next resting partition is up again. */
  idleFor(max: number): number {
    const now = Date.now();
    let until = now + max;
    for (const rest of this.#resting.values()) if (rest.until > now) until = Math.min(until, rest.until);
    return Math.max(1, until - now);
  }
}

/** The first event of a parked stream, once its waiting time is over. Everything behind it has to wait for it. */
const DUE_HEAD = `not e.dead and e.next_attempt_at <= now()
  and not exists (select 1 from parked_events h where h.consumer = e.consumer and h.stream = e.stream and h."offset" < e."offset")`;

function key(c: { consumer: Consumer; partition: number }): string {
  return `${c.consumer.name}/${c.partition}`;
}
