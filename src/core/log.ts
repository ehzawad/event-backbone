import { toJson, type Db } from './db.ts';
import { parseStream, reject, type AnyEntity, type CommandRef, type DecideContext } from './entity.ts';
import { EventRegistry, type Draft, type StoredEvent } from './events.ts';
import { derivedId, hash32 } from './ids.ts';

/** Where a piece of work comes from. Travels with everything it causes. */
export interface Meta {
  actor: string;
  correlationId: string;
  causationId: string | null;
  hops: number;
}

/**
 * No honest chain of automatic steps gets this long. Two reactors that keep triggering each other do, within
 * seconds, and would otherwise fill the disk (or the LLM bill) before anyone looks.
 */
export const MAX_HOPS = 250;
const MAX_EVENT_BYTES = 1_000_000;

export interface Applied {
  stream: string;
  seq: number;
  events: StoredEvent[];
  state: unknown;
  /** This exact command had been carried out before; nothing was done now. */
  repeated: boolean;
}

/** One transaction that may add to the log. Remembers what it touched, so that the right people are woken after commit. */
export class Unit {
  readonly db: Db;
  readonly touchedPartitions = new Set<number>();
  queuedTasks = false;
  #locked: number | undefined;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Locks the partition a stream lives in, until commit. This is what makes offsets gap-free and commit-ordered: the
   * next writer cannot even read `head` before this one is done, so nobody can ever see event 6 before event 5.
   *
   * One transaction writes to one partition. Two transactions can then never wait for each other in a circle.
   */
  async lock(stream: string, partitions: number): Promise<{ partition: number; head: number }> {
    const { rows } = await this.db.query<{ partition: number; head: number }>(
      `select partition, head from log_partitions
        where partition = coalesce((select partition from streams where stream = $1), $2) for update`,
      [stream, hash32(stream) % partitions],
    );
    const found = rows[0];
    if (!found) throw new Error('the log has no partitions: run the migrations first');
    if (this.#locked !== undefined && this.#locked !== found.partition) {
      throw new Error(`one transaction may only write to one stream: ${stream} is in another partition than the one already locked`);
    }
    this.#locked = found.partition;
    return found;
  }
}

export class Log {
  readonly registry = new EventRegistry();
  readonly #entities = new Map<string, AnyEntity>();
  #partitions = 0;

  add(entity: AnyEntity): void {
    if (this.#entities.has(entity.name)) throw new Error(`entity ${entity.name} is defined twice`);
    this.#entities.set(entity.name, entity);
    this.registry.add(entity.events);
  }

  entity(name: string): AnyEntity {
    const found = this.#entities.get(name);
    if (!found) throw new Error(`unknown entity ${name}`);
    return found;
  }

  get partitions(): number {
    return this.#partitions;
  }

  /** The number of partitions is a fact of the database, not of a process: every process must agree on it. */
  async loadPartitions(db: Db): Promise<void> {
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from log_partitions');
    this.#partitions = rows[0]!.n;
    if (this.#partitions === 0) throw new Error('the log has no partitions: run the migrations first');
  }

  /**
   * Decides a command and stores what it decided.
   *
   * `commandId` identifies the command for ever, and the ids of its events follow from it. So the log itself knows
   * whether a command has been carried out: a repeated one finds its own first event and changes nothing. That one
   * check covers a double-clicked button, a retried request, a redelivered webhook and a task that ran twice.
   */
  async apply(unit: Unit, ref: CommandRef, meta: Meta, commandId: string): Promise<Applied> {
    const entity = this.entity(ref.entity);
    const stream = entity.stream(ref.id);
    const { db } = unit;
    if (meta.hops > MAX_HOPS) throw new Error(`${ref.entity}.${ref.command}: more than ${MAX_HOPS} automatic steps since the last outside request`);

    const { partition, head } = await unit.lock(stream, this.#partitions);

    // This has to be a statement of its own. Its snapshot is taken now that the lock is held, so it sees the latest
    // state, and its clock reading is later than that of every event already in the partition.
    const { rows } = await db.query<{ now: Date; partition: number | null; seq: number | null; state: unknown; state_rev: number | null; done_seq: number | null; done_cause: string | null }>(
      `select clock_timestamp() as now, s.partition, s.seq, s.state, s.state_rev, e.seq as done_seq, e.causation_id as done_cause
         from (select 1) one
         left join streams s on s.stream = $1
         left join events e on e.id = $2`,
      [stream, derivedId(commandId, 0)],
    );
    const row = rows[0]!;
    if (row.partition !== null && row.partition !== partition) throw conflict(`stream ${stream} was created elsewhere at the same moment`);
    const seq = row.seq ?? 0;

    if (row.done_seq !== null) {
      // The same key with different content is not a repeat but a mistake, and must not be answered as if it were one.
      if (meta.causationId?.startsWith('request/') && row.done_cause !== meta.causationId) {
        reject('idempotency_key_reused', 'This idempotency key was already used for a different request.', 422);
      }
      return { stream, seq: row.done_seq, events: [], state: row.state, repeated: true };
    }

    const { state } = row.seq === null ? { state: entity.initial() as unknown } : await this.current(db, stream, { seq, state: row.state, state_rev: row.state_rev! });

    const decide = (entity.commands as Record<string, (s: unknown, i: unknown, c: DecideContext) => Draft[]>)[ref.command];
    if (!decide) throw new Error(`${ref.entity} has no command ${ref.command}`);
    // Rules have to see exactly what will be stored. Otherwise "omar" plus an invisible character passes as somebody
    // new, and is cleaned into "omar" afterwards.
    const input: unknown = ref.input === undefined ? undefined : JSON.parse(toJson(ref.input));
    const drafts = decide(state, input, {
      entityId: ref.id,
      now: row.now,
      actor: meta.actor,
      seq,
      newId: (label) => derivedId(commandId, label),
    });
    if (drafts.length === 0) return { stream, seq, events: [], state, repeated: false };

    const events: StoredEvent[] = [];
    const versions: number[] = [];
    let next = state;
    let { hops } = meta;
    for (const [i, draft] of drafts.entries()) {
      if (draft.fresh) hops = 0;
      const checked = this.registry.check(draft);
      const event: StoredEvent = {
        id: derivedId(commandId, i),
        stream,
        seq: seq + i + 1,
        partition,
        offset: head + i + 1,
        type: checked.type,
        // Fold what will be read back later, not what is in memory now: the two differ when text had to be cleaned.
        data: JSON.parse(toJson(checked.data)) as unknown,
        at: row.now,
        actor: meta.actor,
        correlationId: meta.correlationId,
        causationId: meta.causationId,
        hops,
      };
      events.push(event);
      versions.push(checked.version);
      next = entity.evolve(next as never, event as never);
    }

    const rowsJson = toJson(events.map((e, i) => ({ n: i + 1, id: e.id, type: e.type, v: versions[i], data: e.data, hops: e.hops })));
    if (rowsJson.length > MAX_EVENT_BYTES) throw new Error(`${ref.entity}.${ref.command} produced ${rowsJson.length} bytes: store large content elsewhere and put a reference in the event`);

    const stored = await db.query(
      `with added as (
         insert into events (partition, "offset", id, stream, seq, type, v, data, actor, correlation_id, causation_id, hops, at)
         select $2, $3 + e.n, e.id, $4, $5 + e.n, e.type, e.v, e.data, $6, $7, $8, e.hops, $9
           from jsonb_to_recordset($1::jsonb) as e(n int, id uuid, type text, v int, data jsonb, hops int)
       ), moved as (
         update log_partitions set head = $3 + $10 where partition = $2
       )
       insert into streams as s (stream, partition, seq, state, state_rev) values ($4, $2, $5 + $10, $11, $12)
       on conflict (stream) do update set seq = excluded.seq, state = excluded.state, state_rev = excluded.state_rev
         where s.partition = excluded.partition and s.seq = $5`,
      [rowsJson, partition, head, stream, seq, meta.actor, meta.correlationId, meta.causationId, row.now, events.length, toJson(next), entity.revision ?? 1],
    );
    if (stored.rowCount !== 1) throw conflict(`stream ${stream} changed underneath this transaction`);
    unit.touchedPartitions.add(partition);

    for (const event of events) await this.#scrub(db, event);
    return { stream, seq: seq + events.length, events, state: next, repeated: false };
  }

  /** The current state of an entity, never older than any event a caller has already seen. */
  async state<S>(db: Db, entity: { name: string; initial: () => S; stream(id: string): string }, id: string): Promise<{ seq: number; state: S }> {
    const stream = entity.stream(id);
    const { rows } = await db.query<SavedState>('select seq, state, state_rev from streams where stream = $1', [stream]);
    return rows[0] ? ((await this.current(db, stream, rows[0])) as { seq: number; state: S }) : { seq: 0, state: entity.initial() };
  }

  /**
   * What a saved state is worth. If the code that folds events has changed since it was saved, the log is folded again:
   * otherwise a payment that nothing happens to any more would keep its old, wrong state for ever.
   */
  async current(db: Db, stream: string, saved: SavedState): Promise<{ seq: number; state: unknown }> {
    const revision = this.entity(parseStream(stream).entity).revision ?? 1;
    if (saved.state_rev === revision) return saved;
    if (saved.state_rev < revision) return this.replay(db, stream);
    throw Object.assign(new Error(`${stream} was last written by newer code (revision ${saved.state_rev}, this process has ${revision})`), { code: 'NEWER_CODE' });
  }

  async readStream(db: Db, stream: string, after: number, limit: number): Promise<StoredEvent[]> {
    const { rows } = await db.query<EventRow>(`select ${COLUMNS} from events where stream = $1 and seq > $2 order by seq limit $3`, [stream, after, limit]);
    return rows.map((r) => this.toEvent(r));
  }

  toEvent(row: EventRow): StoredEvent {
    return {
      id: row.id,
      stream: row.stream,
      seq: row.seq,
      partition: row.partition,
      offset: row.offset,
      type: row.type,
      data: this.registry.lift(row.type, row.v, row.data),
      at: row.at,
      actor: row.actor,
      correlationId: row.correlation_id,
      causationId: row.causation_id,
      hops: row.hops,
    };
  }

  /** Some events exist to remove an earlier one's content. The log keeps the fact and loses the words. */
  async #scrub(db: Db, event: StoredEvent): Promise<void> {
    const seq = this.registry.get(event.type)?.scrubs?.(event.data);
    if (seq === undefined) return;
    const { rows } = await db.query<EventRow>(`select ${COLUMNS} from events where stream = $1 and seq = $2`, [event.stream, seq]);
    const target = rows[0];
    if (!target) return;
    const type = this.registry.get(target.type);
    if (!type?.scrub) throw new Error(`${event.type} wants to scrub a ${target.type}, which does not say how`);
    const data = type.scrub(this.registry.lift(target.type, target.v, target.data));
    await db.query('update events set data = $3, v = $4 where stream = $1 and seq = $2', [event.stream, seq, toJson(data), type.version]);
  }

  /** Replays a stream from its first event. */
  async replay(db: Db, stream: string): Promise<{ seq: number; state: unknown }> {
    const entity = this.entity(parseStream(stream).entity);
    let state: unknown = entity.initial();
    let seq = 0;
    for (;;) {
      const batch = await this.readStream(db, stream, seq, 500);
      for (const event of batch) state = entity.evolve(state as never, event as never);
      if (batch.length < 500) return { seq: batch.at(-1)?.seq ?? seq, state };
      seq = batch.at(-1)!.seq;
    }
  }
}

/** A state as it stands in the database, with the revision of the code that made it. */
export interface SavedState {
  seq: number;
  state: unknown;
  state_rev: number;
}

export interface EventRow {
  partition: number;
  offset: number;
  id: string;
  stream: string;
  seq: number;
  type: string;
  v: number;
  data: unknown;
  actor: string;
  correlation_id: string;
  causation_id: string | null;
  hops: number;
  at: Date;
}

export const COLUMNS = 'partition, "offset", id, stream, seq, type, v, data, actor, correlation_id, causation_id, hops, at';

/** Lost a race that a second attempt will win. Carries Postgres' own code for that, so there is only one thing to check. */
function conflict(message: string): Error {
  return Object.assign(new Error(message), { code: '40001' });
}
