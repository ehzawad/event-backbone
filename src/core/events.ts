import type { z } from 'zod';

/** An event that has been decided but not stored yet. */
export interface Draft<T extends string = string, D = unknown> {
  type: T;
  data: D;
  /**
   * What follows from here has a new cause outside the system, such as a message that has been waiting for its turn.
   * Starts the count of automatic steps again, see `MAX_HOPS`.
   */
  fresh?: boolean;
}

/** An event as it stands in the log. */
export interface StoredEvent<T extends string = string, D = unknown> extends Draft<T, D> {
  id: string;
  stream: string;
  /** Position within its stream: 1, 2, 3 … without gaps. */
  seq: number;
  partition: number;
  /** Position within its partition: 1, 2, 3 … without gaps. */
  offset: number;
  at: Date;
  /** Who caused it: `user/ava`, `agent/helper`, `system/payments`. */
  actor: string;
  /** Shared by everything that follows from one outside request. */
  correlationId: string;
  /** The event or task that directly caused this one. */
  causationId: string | null;
  /** How many automatic steps lie between this event and the outside request. */
  hops: number;
}

export interface EventType<T extends string = string, D = unknown> {
  /** Calling the type makes a draft: `messagePosted({ … })`. */
  (data: D): Draft<T, D>;
  readonly type: T;
  readonly version: number;
  readonly schema: z.ZodType<D>;
  /** `upcast[1]` turns version 1 data into version 2 data, and so on. Old events are never rewritten; they are lifted when read. */
  readonly upcast: Readonly<Record<number, (data: never) => unknown>>;
  /** What is left of the data once a person's content has to go. */
  readonly scrub: ((data: D) => D) | undefined;
  /** Storing this event also scrubs the event at the returned position of the same stream. */
  readonly scrubs: ((data: D) => number) | undefined;
}

export type AnyEventType = EventType<string, any>;

/** The union of drafts a list of event types can make: lets `switch (event.type)` narrow `event.data`. */
export type DraftOf<E extends AnyEventType> = E extends EventType<infer T, infer D> ? Draft<T, D> : never;
export type StoredOf<E extends AnyEventType> = E extends EventType<infer T, infer D> ? StoredEvent<T, D> : never;

export function defineEvent<T extends string, S extends z.ZodType>(
  type: T,
  schema: S,
  options: {
    version?: number;
    upcast?: Record<number, (data: never) => unknown>;
    scrub?: (data: z.output<S>) => z.output<S>;
    scrubs?: (data: z.output<S>) => number;
  } = {},
): EventType<T, z.output<S>> {
  const version = options.version ?? 1;
  for (let from = 1; from < version; from++) {
    if (!options.upcast?.[from]) throw new Error(`${type} is at version ${version} but has no upcast from version ${from}`);
  }
  const make = (data: z.output<S>): Draft<T, z.output<S>> => ({ type, data });
  return Object.assign(make, {
    type,
    version,
    schema: schema as unknown as z.ZodType<z.output<S>>,
    upcast: options.upcast ?? {},
    scrub: options.scrub,
    scrubs: options.scrubs,
  });
}

/** Every event type the application knows. Checks what goes into the log and lifts old versions on the way out. */
export class EventRegistry {
  readonly #types = new Map<string, AnyEventType>();

  add(types: readonly AnyEventType[]): void {
    for (const t of types) {
      const known = this.#types.get(t.type);
      if (known && known !== t) throw new Error(`event type ${t.type} is defined twice`);
      this.#types.set(t.type, t);
    }
  }

  get(type: string): AnyEventType | undefined {
    return this.#types.get(type);
  }

  /** Validates a draft before it is stored. Nothing malformed ever enters the log. */
  check(draft: Draft): { type: string; version: number; data: unknown } {
    const known = this.#types.get(draft.type);
    if (!known) throw new Error(`unknown event type ${draft.type}: register it with an entity first`);
    const parsed = known.schema.safeParse(draft.data);
    if (!parsed.success) throw new Error(`${draft.type} has invalid data: ${parsed.error.message}`);
    return { type: known.type, version: known.version, data: parsed.data };
  }

  /** Brings stored data up to the current version. Events of a type this process does not know are passed through as they are. */
  lift(type: string, version: number, data: unknown): unknown {
    const known = this.#types.get(type);
    if (!known) return data;
    let current = data;
    for (let from = version; from < known.version; from++) {
      current = known.upcast[from]!(current as never);
    }
    return current;
  }
}
