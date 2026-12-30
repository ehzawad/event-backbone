import { isDeepStrictEqual } from 'node:util';
import type { Backbone } from './backbone.ts';
import { transaction } from './db.ts';
import { parseStream } from './entity.ts';
import { COLUMNS, type EventRow } from './log.ts';

interface TaskSummary {
  id: string;
  kind: string;
  status: string;
  attempt: number;
  last_error: string;
  created_at: Date;
}

/** What an operator can see and do. Used by the ops endpoints, the command line and the tests. */
export class Ops {
  readonly #b: Backbone;

  constructor(backbone: Backbone) {
    this.#b = backbone;
  }

  async overview() {
    const [log, consumers, parked, tasks, oldest] = await Promise.all([
      this.#b.pool.query<{ events: number; streams: number }>('select (select coalesce(sum(head), 0)::bigint from log_partitions) as events, (select count(*) from streams) as streams'),
      this.#b.pool.query<{ consumer: string; behind: number; oldest_s: number | null }>(
        `select c.consumer, sum(p.head - c.position)::bigint as behind,
                extract(epoch from now() - min(e.at))::float8 as oldest_s
           from cursors c join log_partitions p using (partition)
           left join events e on e.partition = c.partition and e."offset" = c.position + 1
          group by c.consumer order by c.consumer`,
      ),
      this.#b.pool.query<{ consumer: string; streams: number; events: number; dead: number }>(
        `select consumer, count(distinct stream)::int as streams, count(*)::int as events, count(*) filter (where dead)::int as dead from parked_events group by consumer`,
      ),
      this.#b.pool.query<{ kind: string; ready: number; running: number; under_way: number; failed: number; stuck: number; struggling: number; overdue_s: number | null }>(
        `select kind,
                count(*) filter (where status = 'ready')::int as ready,
                count(*) filter (where status = 'ready' and attempt >= 8)::int as struggling,
                count(*) filter (where status = 'running')::int as running,
                count(*) filter (where status = 'running' or (status = 'ready' and (attempt > 0 or run_at <= now())))::int as under_way,
                count(*) filter (where status in ('failed', 'lost'))::int as failed,
                count(*) filter (where status = 'stuck')::int as stuck,
                greatest(0, extract(epoch from now() - min(run_at) filter (where status = 'ready')))::float8 as overdue_s
           from tasks group by kind order by kind`,
      ),
      // A transaction left open for long keeps old row versions alive and slowly makes everything slower.
      this.#b.pool.query<{ s: number | null }>(`select extract(epoch from now() - min(xact_start))::float8 as s from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`),
    ]);
    const parkedBy = new Map(parked.rows.map((r) => [r.consumer, r]));
    return {
      events: log.rows[0]!.events,
      streams: log.rows[0]!.streams,
      consumers: consumers.rows.map((c) => ({
        name: c.consumer,
        behind: c.behind,
        oldestUnhandledSeconds: c.behind > 0 ? (c.oldest_s ?? 0) : 0,
        parkedStreams: parkedBy.get(c.consumer)?.streams ?? 0,
        parkedEvents: parkedBy.get(c.consumer)?.events ?? 0,
        needsPerson: parkedBy.get(c.consumer)?.dead ?? 0,
        refused: this.#b.consumers.has(c.consumer) ? (this.#b.consumers.refused.get(c.consumer) ?? null) : 'no longer in the code',
      })),
      tasks: tasks.rows.map((t) => ({ kind: t.kind, ready: t.ready, running: t.running, /** Without those that are not due yet, such as timers. */ underWay: t.under_way, failed: t.failed, struggling: t.struggling, stuck: t.stuck, overdueSeconds: t.overdue_s ?? 0 })),
      oldestTransactionSeconds: oldest.rows[0]?.s ?? 0,
    };
  }

  /** The event that failed for each parked stream, and how many wait behind it. */
  async parked() {
    const { rows } = await this.#b.pool.query<{ consumer: string; stream: string; seq: number; type: string; attempts: number; dead: boolean; next_attempt_at: Date; last_error: string; waiting: number }>(
      `select distinct on (p.consumer, p.stream) p.consumer, p.stream, e.seq, e.type, p.attempts, p.dead, p.next_attempt_at, p.last_error,
              (count(*) over (partition by p.consumer, p.stream))::int - 1 as waiting
         from parked_events p join events e on e.partition = p.partition and e."offset" = p."offset"
        order by p.consumer, p.stream, p."offset"`,
    );
    return rows;
  }

  /** Tries parked events again now, in order. Use after the cause has been fixed. */
  async redrive(consumer: string, stream?: string): Promise<number> {
    return this.#onParked(consumer, stream, 'update parked_events set dead = false, attempts = 0, next_attempt_at = now()');
  }

  /**
   * Gives up on the event that blocks a stream. The consumer never sees it, and goes on with the next one. `seq` is
   * the one `parked` shows: if it has been dealt with in the meantime, the event that is first in line now is not
   * skipped in its place.
   */
  async skip(consumer: string, stream: string, seq: number): Promise<number> {
    const [event] = await this.#b.log.readStream(this.#b.pool, stream, seq - 1, 1);
    return event?.seq === seq ? this.#onParked(consumer, stream, 'delete from parked_events', event.offset) : 0;
  }

  async #onParked(consumer: string, stream: string | undefined, action: string, offset?: number): Promise<number> {
    const done = await transaction(this.#b.pool, async (db) => {
      // The cursor lock is what makes sure no worker is in the middle of this very event.
      await db.query(
        `select 1 from cursors c where consumer = $1 and exists (select 1 from parked_events p where p.consumer = c.consumer and p.partition = c.partition and ($2::text is null or p.stream = $2))
          order by partition for update`,
        [consumer, stream ?? null],
      );
      const { rowCount } = await db.query(
        `${action} where (consumer, partition, "offset") in (
           select distinct on (stream) consumer, partition, "offset" from parked_events
            where consumer = $1 and ($2::text is null or stream = $2) order by stream, "offset")
          and ($3::bigint is null or "offset" = $3)`,
        [consumer, stream ?? null, offset ?? null],
      );
      return rowCount ?? 0;
    });
    this.#b.wake.nudge('log');
    return done;
  }

  /** Tasks whose outcome nobody could take, because of a mistake in the code that receives it. */
  async stuckTasks() {
    const { rows } = await this.#b.pool.query<TaskSummary>(`select id, kind, status, attempt, last_error, created_at from tasks where status = 'stuck' order by created_at`);
    return rows;
  }

  /** Tasks that are being tried again and again. Some never give up by themselves; somebody should know of them. */
  async struggling(attempts = 8) {
    const { rows } = await this.#b.pool.query<TaskSummary>(`select id, kind, status, attempt, last_error, created_at from tasks where status = 'ready' and attempt >= $1 order by created_at limit 100`, [attempts]);
    return rows;
  }

  /** Has another go at a task now. If its work is done and only the report was missing, the work is not repeated. */
  async retryTask(id: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const { rowCount } = await this.#b.pool.query(
      `update tasks set status = 'ready', run_at = now(), output = case when output is null then null else jsonb_set(output, '{reports}', '0') end where id = $1 and status in ('stuck', 'ready')`,
      [id],
    );
    this.#b.wake.nudge('tasks');
    return rowCount === 1;
  }

  /** Removes what is left of a consumer that is no longer in the code. Its tables stay; dropping them is a migration. */
  async forget(consumer: string): Promise<void> {
    if (this.#b.consumers.has(consumer)) throw new Error(`${consumer} is still in the code`);
    for (const table of ['cursors', 'parked_events', 'inflight']) await this.#b.pool.query(`delete from ${table} where consumer = $1`, [consumer]);
  }

  /**
   * Lets this code run on a database that newer code has used, after a deliberate step back. Projections are rebuilt,
   * saved states are folded again; reactors carry on where they were.
   */
  async takeBack(): Promise<string[]> {
    const back = [...this.#b.consumers.refused.keys()];
    await this.#b.pool.query('update cursors set revision = 0 where consumer = any ($1)', [back]);
    await this.#b.pool.query('update streams set state_rev = 0');
    return back;
  }

  /** Everything that followed from one outside request, in order. */
  async trace(correlationId: string) {
    const { rows: events } = await this.#b.pool.query<EventRow>(`select ${COLUMNS} from events where correlation_id = $1 order by at, hops, "offset" limit 500`, [correlationId]);
    const { rows: tasks } = await this.#b.pool.query<{ id: string; kind: string; status: string; attempt: number; causation_id: string | null; created_at: Date; finished_at: Date | null; last_error: string | null }>(
      'select id, kind, status, attempt, causation_id, created_at, finished_at, last_error from tasks where correlation_id = $1 order by created_at limit 500',
      [correlationId],
    );
    return { events: events.map((e) => ({ id: e.id, stream: e.stream, seq: e.seq, type: e.type, actor: e.actor, causationId: e.causation_id, hops: e.hops, at: e.at })), tasks };
  }

  /**
   * Checks the log against itself: every partition and every stream is numbered without gaps, and every saved state
   * is exactly what replaying its events gives.
   */
  async audit(): Promise<{ events: number; streams: number; problems: string[] }> {
    const problems: string[] = [];
    const { rows: partitions } = await this.#b.pool.query<{ partition: number; head: number; n: number; low: number | null; high: number | null }>(
      `select p.partition, p.head, count(e."offset") as n, min(e."offset") as low, max(e."offset") as high
         from log_partitions p left join events e using (partition) group by p.partition, p.head order by p.partition`,
    );
    for (const p of partitions) {
      if (p.n !== p.head || (p.n > 0 && (p.low !== 1 || p.high !== p.head))) problems.push(`partition ${p.partition}: head ${p.head}, but ${p.n} events from ${p.low} to ${p.high}`);
    }
    let streams = 0;
    for (let after = ''; ; ) {
      const { rows } = await this.#b.pool.query<{ stream: string }>('select stream from streams where stream > $1 order by stream limit 200', [after]);
      for (const { stream } of rows) {
        // One short snapshot per stream. A single long one over everything would slow down all writers meanwhile.
        await transaction(this.#b.pool, async (db) => {
          await db.query('set transaction isolation level repeatable read read only');
          const { rows: saved } = await db.query<{ seq: number; state: unknown; state_rev: number }>('select seq, state, state_rev from streams where stream = $1', [stream]);
          const replayed = await this.#b.log.replay(db, stream);
          const { seq, state, state_rev } = saved[0]!;
          if (replayed.seq !== seq) problems.push(`${stream}: says ${seq} events, has ${replayed.seq}`);
          if (state_rev === (this.#b.log.entity(parseStream(stream).entity).revision ?? 1) && !isDeepStrictEqual(JSON.parse(JSON.stringify(replayed.state)), state)) {
            problems.push(`${stream}: the saved state differs from what its events add up to`);
          }
        });
        streams++;
      }
      if (rows.length < 200) break;
      after = rows.at(-1)!.stream;
    }
    const { rows: gaps } = await this.#b.pool.query<{ stream: string }>('select stream from events group by stream having count(*) <> max(seq) or min(seq) <> 1 limit 20');
    for (const g of gaps) problems.push(`${g.stream}: has a gap in its numbering`);
    return { events: partitions.reduce((sum, p) => sum + p.n, 0), streams, problems };
  }
}
