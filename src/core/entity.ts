import type { AnyEventType, Draft, DraftOf, StoredOf } from './events.ts';

/**
 * A business rule said no. Nothing is stored, and the caller gets `code`: this is an answer, not a malfunction,
 * so it is never retried.
 */
export class Rejection extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 409) {
    super(message);
    this.name = 'Rejection';
    this.code = code;
    this.status = status;
  }
}

export function reject(code: string, message: string, status?: number): never {
  throw new Rejection(code, message, status);
}

/** What a decision may depend on besides the state and the command. No clock, no randomness, no I/O. */
export interface DecideContext {
  /** The id of this entity, without the `payment/` part. */
  entityId: string;
  /** Database time, one value for the whole transaction. */
  now: Date;
  actor: string;
  /** Position of the newest event so far; the first event decided now will stand at `seq + 1`. */
  seq: number;
  /** An id for something born in this decision. The same command always gets the same id. */
  newId(label: string): string;
}

/** Somebody who is signed in. */
export interface Viewer {
  id: string;
  name: string;
  /** Works here, and may see more than a customer. */
  staff: boolean;
}

export type Decide<S, I, D extends Draft> = (state: S, input: I, ctx: DecideContext) => D[];

/** A command addressed to one entity, as plain data: it can be returned from a reactor or stored in a task. */
export interface CommandRef {
  entity: string;
  id: string;
  command: string;
  input: unknown;
}

type AnyDecide<S, D extends Draft> = Decide<S, any, D>;
type InputOf<F> = F extends (state: never, input: infer I, ctx: never) => unknown ? I : never;

export interface EntityDefinition<S, E extends AnyEventType, C extends Record<string, AnyDecide<S, DraftOf<E>>>> {
  /** Streams of this entity are called `<name>/<id>`. */
  name: string;
  /** Raise it when `evolve` or the shape of the state changes: saved states are then folded again from the log. */
  revision?: number;
  events: readonly E[];
  initial: () => S;
  /** Folds one event into the state. Must never throw and never reject: the event has already happened. */
  evolve: (state: S, event: StoredOf<E>) => S;
  /** Pure functions that look at the state and answer with events, or reject. */
  commands: C;
  /** Who may follow this entity live, and what they get to see. Without it nobody can. */
  live?: {
    /** Asked at the start and again after every event, so that losing access takes effect at once. */
    admits(state: S, viewer: Viewer): boolean;
    /** What this person sees of an event. `undefined`: only that something happened, not what. */
    view(state: S, event: StoredOf<E>, viewer: Viewer): unknown;
  };
}

export interface Entity<S = unknown, E extends AnyEventType = AnyEventType, C extends Record<string, AnyDecide<S, DraftOf<E>>> = Record<string, AnyDecide<S, DraftOf<E>>>>
  extends EntityDefinition<S, E, C> {
  stream(id: string): string;
  cmd<K extends keyof C & string>(id: string, command: K, input: InputOf<C[K]>): CommandRef;
}

export type AnyEntity = Entity<any, any, any>;

/**
 * One kind of thing with a life of its own: a conversation, a payment, a ride. All its events form one ordered
 * stream, and its commands are decided one at a time, so a rule checked here cannot be broken by a race.
 */
export function defineEntity<S, E extends AnyEventType, C extends Record<string, AnyDecide<S, DraftOf<E>>>>(
  definition: EntityDefinition<S, E, C>,
): Entity<S, E, C> {
  if (!/^[a-z][a-z0-9_-]*$/.test(definition.name)) throw new Error(`bad entity name "${definition.name}"`);
  return {
    ...definition,
    stream: (id) => `${definition.name}/${id}`,
    cmd: (id, command, input) => ({ entity: definition.name, id, command, input }),
  };
}

export function parseStream(stream: string): { entity: string; id: string } {
  const slash = stream.indexOf('/');
  if (slash < 1) throw new Error(`"${stream}" is not a stream name`);
  return { entity: stream.slice(0, slash), id: stream.slice(slash + 1) };
}
