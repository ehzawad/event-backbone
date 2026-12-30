import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineRides, driver, ride } from '../examples/rides.ts';
import { Ops, type Backbone } from '../src/core/index.ts';
import { start, until } from './support.ts';

const as = () => ({ actor: 'user/x', key: crypto.randomUUID() });
const status = async (b: Backbone, id: string) => (await b.state(ride, id)).state.status;
async function town(t: Parameters<typeof start>[0], drivers: string[], answer: (driverId: string, rideId: string) => 'accept' | 'decline' | undefined, offerMs = 200) {
  const b = await start(t, defineRides(offerMs), { work: 4 });
  for (const [i, d] of drivers.entries()) await b.pool.query('insert into driver_positions (driver_id, x, y) values ($1, $2, 0)', [d, i]);
  b.live.onEvent((e) => {
    if (e.type !== 'driver.offered') return;
    const [driverId, { rideId }] = [e.stream.slice(7), e.data as { rideId: string }];
    const what = answer(driverId, rideId);
    if (what === 'accept') void b.command(driver.cmd(driverId, 'accept', { rideId }), as()).catch(() => {});
    if (what === 'decline') void b.command(driver.cmd(driverId, 'decline', { rideId, why: 'declined' }), as());
  });
  await b.follow();
  return b;
}
const request = (b: Backbone, id: string) => b.command(ride.cmd(id, 'request', { rider: 'r', at: { x: 0, y: 0 } }), as());

test('many rides at once, few drivers: nobody is booked twice, and every ride hears something', async (t) => {
  const b = await town(t, ['a', 'b', 'c'], () => 'accept');
  const rides = Array.from({ length: 12 }, (_, i) => `r${i}`);
  await Promise.all(rides.map((r) => request(b, r)));
  await until('every ride to be settled', async () => (await Promise.all(rides.map((r) => status(b, r)))).every((s) => s === 'assigned' || s === 'unfilled'));
  const drivers = await Promise.all(rides.map(async (r) => (await b.state(ride, r)).state.driverId));
  const assigned = drivers.filter((d) => d !== null);
  assert.deepEqual([...assigned].sort(), ['a', 'b', 'c']);
  assert.deepEqual((await new Ops(b).audit()).problems, []);
});

test('a driver who does not answer is passed over, one who declines too', async (t) => {
  const b = await town(t, ['asleep', 'picky', 'nice'], (d) => (d === 'nice' ? 'accept' : d === 'picky' ? 'decline' : undefined));
  await request(b, 'r');
  await until('a driver', async () => (await status(b, 'r')) === 'assigned');
  assert.deepEqual((await b.state(ride, 'r')).state, { status: 'assigned', at: { x: 0, y: 0 }, asked: ['asleep', 'picky'], driverId: 'nice' });
  assert.equal((await b.state(driver, 'asleep')).state.rideId, null, 'free for the next one');
});

test('a yes that comes after the rider has cancelled frees the driver again', async (t) => {
  const b = await town(t, ['a'], () => undefined, 60_000);
  await request(b, 'r');
  await until('the offer', async () => (await b.state(driver, 'a')).state.rideId === 'r');
  await b.command(ride.cmd('r', 'cancel', undefined), as());
  await b.command(driver.cmd('a', 'accept', { rideId: 'r' }), as());
  await until('the driver to be free', async () => (await b.state(driver, 'a')).state.rideId === null);
  assert.equal(await status(b, 'r'), 'cancelled');
});
