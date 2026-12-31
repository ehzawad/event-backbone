import { createHash, randomBytes } from 'node:crypto';
import type { AgentCard } from '../conversation/events.ts';
import { transaction, type Pool } from '../core/index.ts';

/** An AI session that runs somewhere else: in a terminal, in the cloud, under somebody else's account. */
export interface Session {
  id: string;
  name: string;
  /** What the others are told about it. */
  about: string;
  seenAt: Date | null;
  /** Fingerprint of the token it came with. With a new token the old one is worth nothing, not even in a call that is under way. */
  key: string;
}

/** Positions by conversation: read up to and including this one. */
export type Marks = Record<string, number>;

interface State {
  read: Marks;
  handed: Record<string, { upTo: number; batch: number }>;
  batch: number;
  waiting: number;
  waitingFor: string | null;
}

type Row = { id: string; name: string; about: string; seen_at: Date | null; token_hash: string };
const COLUMNS = 'id, name, about, seen_at, token_hash';
const session = (r: Row): Session => ({ id: r.id, name: r.name, about: r.about, seenAt: r.seen_at, key: r.token_hash });
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export class Sessions {
  readonly #db: Pool;
  constructor(db: Pool) {
    this.#db = db;
  }

  /** The token is shown once. Only its fingerprint is kept, so nobody can read it out of the database. */
  async add(s: { id: string; name: string; about: string }): Promise<string> {
    const token = `bus_${randomBytes(24).toString('base64url')}`;
    await this.#db.query(
      `insert into sessions (id, name, about, token_hash) values ($1, $2, $3, $4)
       on conflict (id) do update set name = excluded.name, about = excluded.about, token_hash = excluded.token_hash`,
      [s.id, s.name, s.about, hash(token)],
    );
    return token;
  }

  async remove(id: string): Promise<boolean> {
    return (await this.#db.query('delete from sessions where id = $1', [id])).rowCount === 1;
  }

  async all(): Promise<Session[]> {
    return (await this.#db.query<Row>(`select ${COLUMNS} from sessions order by id`)).rows.map(session);
  }

  /** Who holds this token. Being asked for counts as a sign of life. */
  async enter(token: string): Promise<Session | undefined> {
    const { rows } = await this.#db.query<Row>(`update sessions set seen_at = now() where token_hash = $1 returning ${COLUMNS}`, [hash(token)]);
    return rows[0] && session(rows[0]);
  }

  /** Changes how far this session has read, if this is still the session that holds the token. */
  async #change<T>({ id, key }: Session, change: (now: State) => T | undefined): Promise<T | undefined> {
    return transaction(this.#db, async (db) => {
      const { rows } = await db.query<State>('select read, handed, batch, waiting, waiting_for as "waitingFor" from sessions where id = $1 and token_hash = $2 for update', [id, key]);
      const now = rows[0];
      if (!now) return undefined;
      const result = change(now);
      await db.query('update sessions set seen_at = now(), read = $2, handed = $3, batch = $4, waiting = $5, waiting_for = $6 where id = $1', [id, JSON.stringify(now.read), JSON.stringify(now.handed), now.batch, now.waiting, now.waitingFor]);
      return result;
    });
  }

  /**
   * Begins to wait. Whatever this session was waiting with before is over: that call may have been given up long ago
   * without our hearing of it, and what it is handed would be lost.
   */
  async begin(s: Session, request: string | null): Promise<number | undefined> {
    return this.#change(s, (now) => ((now.waitingFor = request), ++now.waiting));
  }

  /** The other side has said that it does not wait for this answer any more. */
  async cancel(s: Session, request: string): Promise<void> {
    await this.#change(s, (now) => {
      if (now.waitingFor === request) now.waiting++;
    });
  }

  /**
   * How far this session has read. What it was handed counts only once it says that it has arrived: the answer may
   * have been lost on the way, or the session may have died with it. `got`: the number of the last delivery.
   * `undefined`: somebody else waits now, or the token has been replaced.
   */
  async confirm(s: Session, wait: number, got: number | null): Promise<Marks | undefined> {
    return this.#change(s, (now) => {
      for (const [id, h] of Object.entries(now.handed)) {
        if (h.batch !== got) continue;
        raise(now.read, { [id]: h.upTo });
        delete now.handed[id];
      }
      return now.waiting === wait ? now.read : undefined;
    });
  }

  /** Hands something over. Returns the number under which its arrival is to be confirmed. `wait: null`: with another answer. */
  async hand(s: Session, wait: number | null, marks: Marks): Promise<number | undefined> {
    return this.#change(s, (now) => {
      if (wait !== null && now.waiting !== wait) return undefined;
      now.batch++;
      for (const [id, upTo] of Object.entries(marks)) now.handed[id] = { upTo, batch: now.batch };
      return now.batch;
    });
  }

  /** There is nothing in it that this session could miss. */
  async mark(s: Session, marks: Marks): Promise<void> {
    await this.#change(s, (now) => raise(now.read, marks));
  }

  /** As far as it has read, if everything has arrived. */
  async marks(s: Session): Promise<Marks> {
    const all = await this.#change(s, (now) => raise({ ...now.read }, Object.fromEntries(Object.entries(now.handed).map(([id, h]) => [id, h.upTo]))));
    return all ?? {};
  }
}

/** Positions only ever go forward. */
function raise(marks: Marks, by: Marks): Marks {
  for (const [id, seq] of Object.entries(by)) marks[id] = Math.max(marks[id] ?? 0, seq);
  return marks;
}

export const card = (s: Session): AgentCard => ({ id: s.id, name: s.name, about: s.about, kind: 'remote' });

export const sessionMigrations = [
  {
    name: 'sessions/001',
    sql: `
create table sessions (
  id         text        primary key,
  name       text        not null,
  about      text        not null,
  token_hash text        not null unique,
  -- Where it has read to in each conversation; what it was given since, and with which delivery.
  read       jsonb       not null default '{}',
  handed     jsonb       not null default '{}',
  batch      int         not null default 0,
  -- The number of the current wait, and the request it answers.
  waiting    int         not null default 0,
  waiting_for text,
  seen_at    timestamptz,
  created_at timestamptz not null default now()
);
`,
  },
];
