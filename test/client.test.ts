import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ApiClient, ApiError } from '../client/api.js';
import { LiveClient, type EventFrame } from '../client/live.js';
import { openShop } from './shop.ts';
import { atEnd, sleep, until } from './support.ts';

/** Something that is not our API: a proxy, a hotel's login page, a server that is just starting. */
async function stranger(t: TestContext, answers: ((response: ServerResponse) => void)[]) {
  const keys: string[] = [];
  const server = createServer((request, response) => {
    keys.push(String(request.headers['idempotency-key']));
    (answers[keys.length - 1] ?? answers.at(-1)!)(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  atEnd(t, () => (server.closeAllConnections(), server.close()));
  return { keys, api: new ApiClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'x' }) };
}
const says = (status: number, body: string, headers = {}) => (response: ServerResponse) => void response.writeHead(status, headers).end(body);

test('a command is repeated under the same key until the API itself has answered', async (t) => {
  const { api, keys } = await stranger(t, [(r) => void r.destroy(), says(502, '<h1>Bad gateway</h1>'), says(200, '<h1>Welcome to our hotel</h1>'), says(503, ''), says(201, '{"seq":7}')]);
  assert.deepEqual(await api.command('POST', '/v1/x', {}), { seq: 7 });
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, 1);
});

test('a refusal is a refusal, whoever it comes from', async (t) => {
  const { api, keys } = await stranger(t, [says(413, '<h1>Too large</h1>')]);
  await assert.rejects(api.command('POST', '/v1/x', {}), (e) => e instanceof ApiError && e.status === 413);
  assert.equal(keys.length, 1);
});

test('a server that says when to come back is believed, whichever way it says it', async (t) => {
  const { api, keys } = await stranger(t, [says(503, '', { 'retry-after': new Date(Date.now() + 2_500).toUTCString() }), says(200, '{}')]);
  const at = Date.now();
  await api.command('POST', '/v1/x', {});
  assert.ok(Date.now() - at >= 1_400, `came back after ${Date.now() - at} ms`);
  assert.equal(keys.length, 2);
});

/** A conversation with a few messages, and somebody who follows it. */
async function room(t: TestContext) {
  const shop = await openShop(t, { workers: 0 });
  const ava = shop.person('ava');
  const { id } = (await ava.api.command('POST', '/v1/conversations', { title: 'x', agent: false })) as { id: string };
  const say = (text: string) => shop.backbone.command(shop.conversation.cmd(id, 'post', { text, key: text, disappearsAfterMs: null }), { actor: 'user/ava', key: `say ${text}` });
  const states: string[] = [];
  const client = new LiveClient({ url: `${shop.url.replace('http', 'ws')}/v1/live`, token: ava.token, onStatus: (s) => states.push(s) });
  atEnd(t, () => client.close());
  const heard: number[] = [];
  const onEvent = (e: EventFrame) => void heard.push(e.seq);
  return { shop, stream: `conversation/${id}`, say, client, states, heard, onEvent };
}

test('while it is paused nothing arrives, and afterwards nothing is missing', async (t) => {
  const { stream, say, client, states, heard, onEvent } = await room(t);
  client.follow(stream, { after: 0 }, { onEvent });
  await say('one');
  await until('the first message', () => heard.length === 2);
  client.pause();
  await until('the line to be down', () => states.at(-1) === 'offline');
  await say('two');
  await sleep(700);
  assert.deepEqual([heard, states.at(-1)], [[1, 2], 'offline']);
  client.resume();
  await until('what was missed', () => heard.length === 3);
  await say('three');
  await until('what comes next', () => heard.length === 4);
  assert.deepEqual(heard, [1, 2, 3, 4]);
});

test('after closing it stays closed, also when the network comes back', async (t) => {
  const { stream, say, client, states, heard, onEvent } = await room(t);
  const online = new EventTarget();
  Object.assign(globalThis, { addEventListener: online.addEventListener.bind(online), removeEventListener: online.removeEventListener.bind(online) });
  atEnd(t, () => { for (const name of ['addEventListener', 'removeEventListener']) delete (globalThis as Record<string, unknown>)[name]; });
  client.follow(stream, { after: 0 }, { onEvent });
  await until('the start', () => heard.length === 1);
  client.pause();
  client.resume();
  client.close();
  online.dispatchEvent(new Event('online'));
  const before = states.length;
  await say('nobody listens');
  await sleep(500);
  assert.deepEqual([heard, states.length], [[1], before]);
});

test('following again from an older page fills in what lies between', async (t) => {
  const { stream, say, client, heard, onEvent } = await room(t);
  client.follow(stream, { after: 0 }, { onEvent: () => {} });
  await say('one');
  await say('two');
  await sleep(200);
  // The page was loaded before these two were written, and arrives after them.
  client.follow(stream, { after: 1 }, { onEvent });
  await until('the messages in between', () => heard.length === 2);
  await say('three');
  await until('the next one', () => heard.length === 3);
  assert.deepEqual(heard, [2, 3, 4]);
});

test('switching back and forth between chats leaves nothing behind on the server', async (t) => {
  const { shop, stream, say, client, states } = await room(t);
  await until('the line', () => states.at(-1) === 'online');
  // Watches the line itself: the client would hide a frame that comes twice.
  const socket = new WebSocket(`${shop.url.replace('http', 'ws')}/v1/live`);
  const frames: { op: string; seq?: number }[] = [];
  socket.onmessage = (m) => void frames.push(JSON.parse(String(m.data)) as { op: string });
  await new Promise((resolve) => (socket.onopen = resolve));
  const ask = (frame: object) => socket.send(JSON.stringify(frame));
  ask({ op: 'auth', token: shop.person('ava').token });
  for (let i = 0; i < 5; i++) {
    ask({ op: 'follow', stream, after: 1 });
    ask({ op: 'unfollow', stream });
  }
  ask({ op: 'follow', stream, after: 1 });
  await until('the start', () => frames.some((f) => f.op === 'synced'));
  await sleep(200);
  await say('once');
  await sleep(200);
  assert.deepEqual(frames.filter((f) => f.op === 'event').map((f) => f.seq), [2]);
  ask({ op: 'unfollow', stream });
  await sleep(50);
  await say('nobody is there');
  await sleep(200);
  assert.equal(frames.filter((f) => f.op === 'event').length, 1);
  socket.close();
  client.close();
});

test('somebody with a very long list of chats stays connected', async (t) => {
  const { shop, client, states } = await room(t);
  const members = [{ id: 'ava', name: 'Ava', role: 'customer' as const }];
  const ids = Array.from({ length: 180 }, () => crypto.randomUUID());
  for (let i = 0; i < ids.length; i += 20) await Promise.all(ids.slice(i, i + 20).map((id) => shop.backbone.command(shop.conversation.cmd(id, 'create', { title: id, members, withAgent: false }), { actor: 'user/ava', key: id })));
  await until('the line', () => states.at(-1) === 'online');
  const heard = new Set<string>();
  for (const id of ids) client.follow(`conversation/${id}`, { after: 0 }, { onEvent: (e) => heard.add(e.stream) });
  await until('all of them', () => heard.size === 180);
  client.pause();
  client.resume();
  await until('the line again', () => states.at(-1) === 'online');
  await sleep(1_000);
  assert.deepEqual(states, ['connecting', 'online', 'connecting', 'online'], 'and it is not thrown out');
});
