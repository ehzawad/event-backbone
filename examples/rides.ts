import { z } from 'zod';
import { defineEntity, defineEvent, defineReactor, on, reject, timer, type Application, type ReactorContext } from '../src/core/index.ts';

// "Find me a driver", as in Uber, on nothing but `src/core`. Read this one to see how to add a domain of your own.
//
// Two rides may want the same driver at the same moment. A ride cannot rule that out, because it does not know about
// the other one. So the driver is an entity as well, and the driver is who says yes to only one of them.

// 1. What can happen -------------------------------------------------------------------------------------------------

const place = z.object({ x: z.number(), y: z.number() });

const rideRequested = defineEvent('ride.requested', z.object({ rider: z.string(), at: place }));
/** This driver will not do it. Look for another one. */
const rideDriverOut = defineEvent('ride.driver_out', z.object({ driverId: z.string(), why: z.string() }));
export const rideAssigned = defineEvent('ride.assigned', z.object({ driverId: z.string() }));
const rideTooLate = defineEvent('ride.too_late', z.object({ driverId: z.string() }));
const rideCancelled = defineEvent('ride.cancelled', z.object({}));
export const rideUnfilled = defineEvent('ride.unfilled', z.object({}));

const driverOffered = defineEvent('driver.offered', z.object({ rideId: z.string() }));
/** A "no" that somebody else has to hear is an event and not an error. */
const driverBusy = defineEvent('driver.busy', z.object({ rideId: z.string() }));
const driverAccepted = defineEvent('driver.accepted', z.object({ rideId: z.string() }));
const driverDeclined = defineEvent('driver.declined', z.object({ rideId: z.string(), why: z.enum(['declined', 'no answer']) }));
const driverFreed = defineEvent('driver.freed', z.object({ rideId: z.string() }));

// 2. The rules -------------------------------------------------------------------------------------------------------

interface RideState {
  status: 'none' | 'looking' | 'assigned' | 'cancelled' | 'unfilled';
  at: { x: number; y: number };
  asked: string[];
  driverId: string | null;
}

export const ride = defineEntity({
  name: 'ride',
  events: [rideRequested, rideDriverOut, rideAssigned, rideTooLate, rideCancelled, rideUnfilled],
  initial: (): RideState => ({ status: 'none', at: { x: 0, y: 0 }, asked: [], driverId: null }),
  evolve(state, event): RideState {
    switch (event.type) {
      case 'ride.requested':
        return { ...state, status: 'looking', at: event.data.at };
      case 'ride.driver_out':
        return { ...state, asked: [...state.asked, event.data.driverId] };
      case 'ride.assigned':
        return { ...state, status: 'assigned', driverId: event.data.driverId };
      case 'ride.cancelled':
        return { ...state, status: 'cancelled' };
      case 'ride.unfilled':
        return { ...state, status: 'unfilled' };
      case 'ride.too_late':
        return state;
    }
  },
  commands: {
    request: (state, input: { rider: string; at: { x: number; y: number } }) => (state.status === 'none' ? [rideRequested(input)] : []),
    driverOut: (state, input: { driverId: string; why: string }) => (state.status === 'looking' ? [rideDriverOut(input)] : []),
    /** The driver said yes, but perhaps the rider has given up meanwhile. */
    assign: (state, input: { driverId: string }) => (state.status === 'looking' ? [rideAssigned(input)] : [rideTooLate(input)]),
    cancel: (state) => (state.status === 'looking' ? [rideCancelled({})] : reject('too_late', 'This ride can no longer be cancelled.')),
    giveUp: (state) => (state.status === 'looking' ? [rideUnfilled({})] : []),
  },
});

export const driver = defineEntity({
  name: 'driver',
  events: [driverOffered, driverBusy, driverAccepted, driverDeclined, driverFreed],
  initial: () => ({ rideId: null as string | null, accepted: false }),
  evolve(_state, event) {
    switch (event.type) {
      case 'driver.offered':
        return { rideId: event.data.rideId, accepted: false };
      case 'driver.accepted':
        return { rideId: event.data.rideId, accepted: true };
      case 'driver.declined':
      case 'driver.freed':
        return { rideId: null, accepted: false };
      case 'driver.busy':
        return _state;
    }
  },
  commands: {
    offer: (state, input: { rideId: string }) => (state.rideId === null ? [driverOffered(input)] : [driverBusy(input)]),
    accept: (state, input: { rideId: string }) => (state.rideId === input.rideId && !state.accepted ? [driverAccepted(input)] : reject('no_such_offer', 'This offer is not open any more.')),
    /** Also what the timer sends. If the driver has accepted in the meantime, it comes too late and does nothing. */
    decline: (state, input: { rideId: string; why: 'declined' | 'no answer' }) => (state.rideId === input.rideId && !state.accepted ? [driverDeclined(input)] : []),
    free: (state, input: { rideId: string }) => (state.rideId === input.rideId ? [driverFreed(input)] : []),
  },
});

// 3. What follows from what ------------------------------------------------------------------------------------------

export const OFFER_MS = 15_000;

const id = (stream: string) => stream.slice(stream.indexOf('/') + 1);

export function defineRides(offerMs = OFFER_MS): Application {
  async function askNearest(rideId: string, ctx: ReactorContext) {
    const { at, asked, status } = await ctx.state(ride, rideId);
    if (status !== 'looking') return [];
    const { rows } = await ctx.db.query<{ driver_id: string }>(
      'select driver_id from driver_positions where driver_id <> all ($1) order by (x - $2) ^ 2 + (y - $3) ^ 2 limit 1',
      [asked, at.x, at.y],
    );
    return [{ command: rows[0] ? driver.cmd(rows[0].driver_id, 'offer', { rideId }) : ride.cmd(rideId, 'giveUp', undefined) }];
  }

  const dispatch = defineReactor({
    name: 'dispatch',
    handlers: [
      on([rideRequested, rideDriverOut], (e, ctx) => askNearest(id(e.stream), ctx)),
      on(driverOffered, (e) => [timer(driver.cmd(id(e.stream), 'decline', { rideId: e.data.rideId, why: 'no answer' }), offerMs)]),
      on(driverBusy, (e) => [{ command: ride.cmd(e.data.rideId, 'driverOut', { driverId: id(e.stream), why: 'busy' }) }]),
      on(driverDeclined, (e) => [{ command: ride.cmd(e.data.rideId, 'driverOut', { driverId: id(e.stream), why: e.data.why }) }]),
      on(driverAccepted, (e) => [{ command: ride.cmd(e.data.rideId, 'assign', { driverId: id(e.stream) }) }]),
      on(rideTooLate, (e) => [{ command: driver.cmd(e.data.driverId, 'free', { rideId: id(e.stream) }) }]),
    ],
  });

  return {
    entities: [ride, driver],
    consumers: [dispatch],
    tasks: [],
    // Where a driver is changes every few seconds, and only the latest value matters: a table, not events. Thousands of
    // pings a second in the log would bury everything that anybody will ever want to read there.
    migrations: [{ name: 'rides/001', sql: 'create table driver_positions (driver_id text primary key, x float8 not null, y float8 not null, at timestamptz not null default now())' }],
  };
}

// 4. Try it: npm run example:rides -----------------------------------------------------------------------------------

if (import.meta.main) {
  const { Backbone } = await import('../src/core/index.ts');
  const { default: pg } = await import('pg');
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://backbone:backbone@127.0.0.1:54329/backbone');
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query('drop database if exists example_rides with (force)');
  await admin.query('create database example_rides');
  url.pathname = '/example_rides';

  const b = await Backbone.open({ url: url.toString(), app: defineRides(1_000) });
  await b.pool.query(`insert into driver_positions (driver_id, x, y) values ('dora', 1, 1), ('emil', 2, 2), ('fay', 9, 9)`);
  const start = Date.now();
  // Dora never answers, Emil and Fay say yes at once.
  b.live.onEvent((e) => {
    console.log(`${String(Date.now() - start).padStart(5)} ms  ${e.stream.padEnd(14)} ${e.type.padEnd(18)} ${JSON.stringify(e.data)}`);
    if (e.type === 'driver.offered' && e.stream !== 'driver/dora') void b.command(driver.cmd(id(e.stream), 'accept', e.data as { rideId: string }), { actor: e.stream, key: e.id });
  });
  await b.follow();
  b.work();
  console.log('Two riders next to each other, three drivers. The nearest one does not answer.\n');
  await Promise.all(['ride-a', 'ride-b'].map((r) => b.command(ride.cmd(r, 'request', { rider: r, at: { x: 0, y: 0 } }), { actor: 'user/x', key: r })));
  await new Promise((r) => setTimeout(r, 3_000));
  await b.close();
  await admin.query('drop database example_rides with (force)');
  await admin.end();
}
