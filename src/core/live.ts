import type { Pool } from './db.ts';
import { parseStream, type AnyEntity, type Viewer } from './entity.ts';
import type { StoredEvent } from './events.ts';
import { COLUMNS, type EventRow, type Log, type SavedState } from './log.ts';
import { describe, type Logger } from './logger.ts';
import type { Signal, Wakeups } from './wake.ts';

export type LiveFrame =
  | { op: 'event'; stream: string; seq: number; id: string; type: string; at: string; actor: string; data: unknown }
  /** Something happened that this person may not see. Sent so that the numbers stay gap-free and a real gap is noticed. */
  | { op: 'hidden'; stream: string; seq: number; id: string }
  /** The past has been delivered; what follows is live. */
  | { op: 'synced'; stream: string; seq: number }
  /** What the client remembers is too old or never happened, or there is an event that cannot be passed on: load the page again. */
  | { op: 'reset'; stream: string }
  | { op: 'ended'; stream: string; reason: 'no_access' }
  | { op: 'signal'; stream: string; kind: string; data: unknown };

/** The receiving end, for example a WebSocket. */
export interface Sink {
  send(frame: LiveFrame): void;
  keepingUp(): boolean;
  /** Resolves once everything sent so far has left this process. */
  drained(): Promise<void>;
}

const PAGE = 200;
const MAX_CATCH_UP = 1_000;

/**
 * Follows the log and hands events to whoever is watching. Each API process has its own.
 *
 * There is no moment of "hand-over" from past to present that could lose or repeat an event. Every follower has one
 * number, the last seq it sent. If the next event is exactly the one after that, it is passed on directly; in every
 * other case the follower reads on from the log, as fast as its receiver can take it.
 */
export class LiveFeed {
  readonly #pool: Pool;
  readonly #log: Log;
  readonly #wake: Wakeups;
  readonly #logger: Logger;
  readonly #followers = new Map<string, Set<Follower>>();
  readonly #listeners = new Set<(event: StoredEvent) => void>();
  #positions = new Map<number, number>();
  #stopped = false;
  #tailing: Promise<void> = Promise.resolve();

  constructor(pool: Pool, log: Log, wake: Wakeups, logger: Logger) {
    this.#pool = pool;
    this.#log = log;
    this.#wake = wake;
    this.#logger = logger;
  }

  async start(): Promise<void> {
    const { rows } = await this.#pool.query<{ partition: number; head: number }>('select partition, head from log_partitions');
    this.#positions = new Map(rows.map((r) => [r.partition, r.head]));
    this.#wake.onSignal((signal) => this.#pass(signal));
    this.#tailing = this.#tail();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake.nudge('log');
    await this.#tailing;
  }

  /** Hears about every event of the whole log, from now on. */
  onEvent(listener: (event: StoredEvent) => void): void {
    this.#listeners.add(listener);
  }

  /**
   * Sends `viewer` everything after `after`, then whatever comes. `afterId` is the id of the event the client has at
   * `after`: if the database was restored from a backup, another event may stand there now.
   */
  async follow(stream: string, viewer: Viewer, from: { after: number; afterId?: string | undefined }, sink: Sink): Promise<Follower | undefined> {
    const entity = this.#log.entity(parseStream(stream).entity);
    const { rows } = await this.#pool.query<SavedState & { same: boolean | null }>(
      `select s.seq, s.state, s.state_rev, (select e.id = $3::uuid from events e where e.stream = s.stream and e.seq = $2) as same
         from streams s where s.stream = $1`,
      [stream, from.after, from.afterId ?? null],
    );
    const now = rows[0] && (await this.#log.current(this.#pool, stream, rows[0]));
    if (!now || !entity.live?.admits(now.state as never, viewer)) {
      sink.send({ op: 'ended', stream, reason: 'no_access' });
      return undefined;
    }
    if (from.after > now.seq || now.seq - from.after > MAX_CATCH_UP || (from.afterId && rows[0]!.same === false)) {
      sink.send({ op: 'reset', stream });
      return undefined;
    }
    const followers = this.#followers.get(stream) ?? new Set();
    const follower = new Follower(this.#pool, this.#log, entity, stream, viewer, sink, from.after, now, this.#logger, () => {
      followers.delete(follower);
      if (followers.size === 0) this.#followers.delete(stream);
    });
    followers.add(follower);
    this.#followers.set(stream, followers);
    follower.readOn();
    return follower;
  }

  #pass(signal: Signal): void {
    for (const follower of this.#followers.get(signal.stream) ?? []) follower.signal(signal);
  }

  async #tail(): Promise<void> {
    while (!this.#stopped) {
      const since = this.#wake.version('log');
      try {
        const { rows } = await this.#pool.query<EventRow>(
          `select e.* from unnest($1::int[], $2::bigint[]) as p (partition, position)
            cross join lateral (select ${COLUMNS} from events e where e.partition = p.partition and e."offset" > p.position order by e."offset" limit ${PAGE}) e
            order by e.partition, e."offset"`,
          [[...this.#positions.keys()], [...this.#positions.values()]],
        );
        for (const row of rows) {
          this.#positions.set(row.partition, row.offset);
          try {
            const event = this.#log.toEvent(row);
            for (const listener of this.#listeners) listener(event);
            for (const follower of this.#followers.get(event.stream) ?? []) follower.offer(event);
          } catch (error) {
            // One event that cannot even be read must not stop the news for everybody. Its own followers notice the gap
            // with the next one.
            this.#logger.error('an event could not be passed on', { stream: row.stream, seq: row.seq, type: row.type, error: describe(error) });
          }
        }
        if (rows.length === 0) await this.#wake.wait('log', since, 1_000);
      } catch (error) {
        this.#logger.warn('cannot follow the log at the moment', { error: describe(error) });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}

export class Follower {
  readonly stream: string;
  readonly #pool: Pool;
  readonly #log: Log;
  readonly #entity: AnyEntity;
  readonly #viewer: Viewer;
  readonly #sink: Sink;
  readonly #logger: Logger;
  readonly #onStop: () => void;
  #sent: number;
  #state: unknown;
  #stateSeq: number;
  #behind = false;
  #reading = false;
  #synced = false;
  #stopped = false;

  constructor(pool: Pool, log: Log, entity: AnyEntity, stream: string, viewer: Viewer, sink: Sink, after: number, now: { seq: number; state: unknown }, logger: Logger, onStop: () => void) {
    this.#pool = pool;
    this.#log = log;
    this.#entity = entity;
    this.stream = stream;
    this.#viewer = viewer;
    this.#sink = sink;
    this.#sent = after;
    this.#state = now.state;
    this.#stateSeq = now.seq;
    this.#logger = logger;
    this.#onStop = onStop;
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#onStop();
  }

  offer(event: StoredEvent): void {
    if (event.seq <= this.#sent) return;
    if (!this.#reading && event.seq === this.#sent + 1 && this.#sink.keepingUp()) this.#emit(event);
    else this.readOn();
  }

  signal(signal: Signal): void {
    // The first thing to drop when the receiver is slow.
    if (this.#synced && this.#sink.keepingUp()) this.#sink.send({ op: 'signal', ...signal });
  }

  readOn(): void {
    this.#behind = true;
    if (!this.#reading) void this.#read();
  }

  async #read(): Promise<void> {
    this.#reading = true;
    try {
      while (this.#behind && !this.#stopped) {
        this.#behind = false;
        let page: StoredEvent[];
        do {
          // First of all: otherwise somebody who does not read could fill our memory by following again and again.
          await this.#sink.drained();
          if (this.#stopped) return;
          page = await this.#log.readStream(this.#pool, this.stream, this.#sent, PAGE);
          for (const event of page) {
            if (this.#stopped) return;
            this.#emit(event);
          }
        } while (page.length === PAGE && !this.#stopped);
      }
      if (!this.#synced && !this.#stopped) {
        this.#synced = true;
        this.#sink.send({ op: 'synced', stream: this.stream, seq: this.#sent });
      }
    } catch (error) {
      this.#logger.warn('live follower could not read on', { stream: this.stream, error: describe(error) });
      setTimeout(() => this.#stopped || this.readOn(), 1_000);
    } finally {
      this.#reading = false;
    }
    if (this.#behind && !this.#stopped) this.readOn();
  }

  #emit(event: StoredEvent): void {
    try {
      this.#passOn(event);
    } catch (error) {
      // This version of the code cannot deal with the event. Whoever loads the page again gets past it, and may reach
      // a process with newer code.
      this.#logger.error('an event could not be passed on: telling the receiver to start over', { stream: this.stream, seq: event.seq, type: event.type, error: describe(error) });
      this.#sink.send({ op: 'reset', stream: this.stream });
      this.stop();
    }
  }

  #passOn(event: StoredEvent): void {
    this.#sent = event.seq;
    const news = event.seq > this.#stateSeq;
    if (news) {
      this.#state = this.#entity.evolve(this.#state as never, event as never);
      this.#stateSeq = event.seq;
    }
    const { stream } = this;
    const data: unknown = this.#entity.live!.view(this.#state as never, event as never, this.#viewer);
    this.#sink.send(
      data === undefined
        ? { op: 'hidden', stream, seq: event.seq, id: event.id }
        : { op: 'event', stream, seq: event.seq, id: event.id, type: event.type, at: event.at.toISOString(), actor: event.actor, data },
    );
    if (news && !this.#entity.live!.admits(this.#state as never, this.#viewer)) {
      this.#sink.send({ op: 'ended', stream, reason: 'no_access' });
      this.stop();
    }
  }
}
