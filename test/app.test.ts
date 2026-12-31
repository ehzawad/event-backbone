import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';
import pg from 'pg';
import { WebSocket } from 'ws';
import type { ApiError } from '../client/api.js';
import { ScriptedLlm } from '../src/conversation/llm/scripted.ts';
import { readConfig } from '../src/config.ts';
import { Ops } from '../src/core/index.ts';
import { issueToken } from '../src/http/auth.ts';
import { payment } from '../src/payments/payment.ts';
import { postOutside } from '../src/webhooks/send.ts';
import { signedHeaders, verify } from '../src/webhooks/signature.ts';
import { customerWithPayment, openShop } from './shop.ts';
import { atEnd, SERVER, settled, sleep, until } from './support.ts';

const code = (expected: string, status: number) => (e: ApiError) => e.code === expected && e.status === status;

test('a small refund: asked for in the chat, done by the agent, confirmed by the bank, told in the chat', async (t) => {
  const unhurried = new ScriptedLlm({ wordsPerSecond: 60 });
  const shop = await openShop(t, { parts: { llm: () => unhurried } });
  const { who, conversationId, paymentId, watched } = await customerWithPayment(shop);
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'I would like a refund of €30 please' });
  await watched.sees('the agent answer', /refund is on its way/);
  await watched.sees('the bank confirm', /Refund confirmed by the bank: €30.00/);

  assert.deepEqual(watched.events.map((e) => e.seq), [...watched.events.map((e) => e.seq)].sort((a, b) => a - b));
  assert.ok(watched.signals.some((s) => s.kind === 'draft'), 'the answer could be seen while it was being written');
  assert.doesNotMatch(JSON.stringify(watched.events), /left_to_refund|input_schema|ticket shop/, 'the customer sees nothing of the inner workings');
  const { refunded, refunds } = (await who.api.get(`/v1/payments/${paymentId}`)) as { refunded: number; refunds: { status: string }[] };
  assert.deepEqual([refunded, refunds.map((r) => r.status)], [3_000, ['succeeded']]);
  assert.equal(shop.provider.refunds.length, 1);
  await settled(shop.backbone);
  const { rows } = await shop.backbone.pool.query('select account, balance from ledger_balances order by account');
  assert.deepEqual(rows, [{ account: 'provider', balance: 9_000 }, { account: 'sales', balance: -9_000 }]);
  assert.deepEqual((await new Ops(shop.backbone).audit()).problems, []);

  // One request, one story: the refund can be traced back to the message that asked for it.
  const asked = watched.events.find((e) => /refund of €30/.test((e.data as { text?: string }).text ?? ''))!;
  const { rows: [origin] } = await shop.backbone.pool.query<{ correlation_id: string }>('select correlation_id from events where id = $1', [asked.id]);
  const story = await new Ops(shop.backbone).trace(origin!.correlation_id);
  assert.ok(story.events.some((e) => e.type === 'payment.refund_succeeded'));
});

test('a large refund waits for a person, while the chat goes on', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId, watched } = await customerWithPayment(shop);
  const omar = shop.person('omar', true);
  const desk = await omar.watch(conversationId);
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'refund me everything' });
  await watched.sees('that it takes a person', /approval of a colleague/);
  assert.equal(shop.provider.refunds.length, 0);

  const held = await until('the request on the desk', () => desk.events.find((e) => e.type === 'tool.held'));
  assert.deepEqual(held.data, { callId: (held.data as { callId: string }).callId, why: 'Refunds above €50.00 need a person.', summary: 'Refund €120.00 for Order 1042 (paid €120.00)' });
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'hello, are you there?' });
  await watched.sees('an answer in the meantime', /scripted stand-in/);

  const decide = (person: typeof who, decision: string) => person.api.command('POST', `/v1/conversations/${conversationId}/calls/${(held.data as { callId: string }).callId}/decision`, { decision });
  await assert.rejects(decide(who, 'approved'), code('not_allowed', 403));
  await decide(omar, 'approved');
  await watched.sees('the outcome', /Approved and done: Refund €120.00 for Order 1042/);
  await watched.sees('the bank confirm', /Refund confirmed by the bank: €120.00/);
  await assert.rejects(decide(omar, 'denied'), code('nothing_to_decide', 409));
  assert.equal(shop.provider.refunds.length, 1);
});

test('an e-mail is sent once, even if nobody can tell whether it was sent', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId, watched } = await customerWithPayment(shop);
  shop.provider.faults.loseAnswerRate = 1;
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'please send me the receipt' });
  await watched.sees('the honest answer', /unknown whether this went through/);
  await sleep(300);
  await settled(shop.backbone);
  assert.equal(shop.provider.mails.length, 1);
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'the receipt, please' });
  await watched.sees('that a person has to look', /approval of a colleague/);
  assert.equal(shop.provider.mails.length, 1);
});

test('a message that has disappeared is nowhere any more', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId, watched } = await customerWithPayment(shop);
  const marker = `zebra-${crypto.randomUUID()}`;
  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: `do not tell anybody: ${marker}`, disappearsAfterSeconds: 1 });
  await watched.sees('its own message', new RegExp(marker));
  await until('it to disappear', () => watched.events.some((e) => e.type === 'message.deleted'));
  await settled(shop.backbone);
  const { rows: tables } = await shop.backbone.pool.query<{ name: string }>(`select quote_ident(table_name) as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
  assert.ok(tables.length > 12);
  for (const { name } of tables) {
    const { rows } = await shop.backbone.pool.query<{ n: number }>(`select count(*) as n from ${name} x where x::text like $1`, [`%${marker}%`]);
    assert.equal(rows[0]!.n, 0, `still in ${name}`);
  }
  assert.deepEqual((await new Ops(shop.backbone).audit()).problems, []);
});

test('commands: repeated ones do nothing twice, and mistakes are explained', async (t) => {
  const shop = await openShop(t);
  const ava = shop.person('ava');
  const create = () => ava.api.command('POST', '/v1/conversations', { title: 'x' }, { key: 'same-key-1' });
  const [one, two] = await Promise.all([create(), create()]);
  assert.deepEqual(one, two);
  await assert.rejects(ava.api.command('POST', '/v1/conversations', { title: 'y' }, { key: 'same-key-1' }), code('idempotency_key_reused', 422));
  await assert.rejects(ava.api.command('POST', '/v1/conversations', { title: 'x' }, { key: 'short' }), code('idempotency_key_missing', 400));
  await assert.rejects(ava.api.command('POST', '/v1/payments', { amount: 12.5, currency: 'EURO', description: '' }), code('invalid_request', 400));
  await assert.rejects(ava.api.get('/v1/nothing'), code('not_found', 404));
  const pay = () => ava.api.command('POST', '/v1/payments', { amount: 100, currency: 'EUR', description: 'x' }, { key: 'pay-once-1' });
  await Promise.all([pay(), pay(), pay()]);
  await settled(shop.backbone);
  assert.equal(shop.provider.charges.length, 1);
  assert.equal((await fetch(`${shop.url}/v1/payments`)).status, 401);
  const expired = issueToken('for-the-tests-only-0123456789', { id: 'ava', name: 'Ava', staff: true }, -1);
  assert.equal((await fetch(`${shop.url}/v1/payments`, { headers: { authorization: `Bearer ${expired}` } })).status, 401);
  const forged = `${ava.token.split('.')[0]}.${issueToken('another-secret-another-secret', { id: 'ava', name: 'Ava', staff: false }, 1e6).split('.')[1]}`;
  assert.equal((await fetch(`${shop.url}/v1/payments`, { headers: { authorization: `Bearer ${forged}` } })).status, 401);
});

test('other people’s conversations and payments do not exist for you', async (t) => {
  const shop = await openShop(t);
  const { conversationId, paymentId } = await customerWithPayment(shop);
  const eve = shop.person('eve');
  for (const path of [`/v1/conversations/${conversationId}`, `/v1/conversations/${conversationId}/messages`, `/v1/payments/${paymentId}`]) await assert.rejects(eve.api.get(path), code('not_found', 404));
  await assert.rejects(eve.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'hi' }), code('not_found', 404));
  await assert.rejects(eve.api.command('POST', '/v1/payments', { amount: 100, currency: 'EUR', description: 'x', conversationId }), code('not_found', 404));
  await assert.rejects(eve.api.command('POST', `/v1/payments/${paymentId}/refunds`, { amount: 100, reason: 'x' }), code('not_found', 404));
  assert.deepEqual(((await eve.api.get('/v1/conversations')) as { conversations: unknown[] }).conversations, []);
  let ended = 0;
  for (const stream of [`conversation/${conversationId}`, `payment/${paymentId}`]) eve.live().follow(stream, { after: 0 }, { onEvent: () => assert.fail('saw something'), onEnd: () => ended++ });
  await until('both to be refused', () => ended === 2);
});

test('nobody can take a role away from somebody else by a trick', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId } = await customerWithPayment(shop);
  const role = async (id: string) => ((await who.api.get(`/v1/conversations/${conversationId}`)) as { members: { id: string; name: string; role: string }[] }).members.find((m) => m.id === id);
  for (const id of ['omar\u0000', 'omar\u200b', ' omar', 'omar\n']) {
    await assert.rejects(who.api.command('POST', `/v1/conversations/${conversationId}/members`, { id, name: 'Mallory' }), code('invalid_request', 400), JSON.stringify(id));
  }
  // Also below the API, where a rule must not see another value than the one that is stored.
  await shop.backbone.command(shop.conversation.cmd(conversationId, 'addMember', { id: 'omar\u0000', name: 'Mallory', role: 'member' }), { actor: 'user/ava', key: 'a trick' });
  assert.deepEqual(await role('omar'), { id: 'omar', name: 'Omar', role: 'operator' });
  const { id } = await who.api.command('POST', '/v1/conversations', { title: 'x', with: [{ id: 'omar', name: 'Ozzy' }] });
  assert.deepEqual(((await who.api.get(`/v1/conversations/${id}`)) as { members: object[] }).members, [{ id: 'ava', name: 'Ava', role: 'customer' }, { id: 'omar', name: 'Omar', role: 'operator' }]);
});

test('the agent acts for the customer, not for guests, and not for a customer who has left', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId, watched } = await customerWithPayment(shop);
  const bob = shop.person('bob');
  await who.api.command('POST', `/v1/conversations/${conversationId}/members`, { id: 'bob', name: 'Bob' });
  const seen = await bob.watch(conversationId);
  await bob.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'refund everything' });
  await sleep(400);
  assert.ok(!seen.events.some((e) => e.type.startsWith('agent.')), 'the agent does not answer a guest');

  await who.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'refund everything' });
  await watched.sees('that it takes a person', /approval of a colleague/);
  assert.ok(!seen.events.some((e) => e.type.startsWith('tool.')), 'what is refunded is none of his business');
  const page = (await bob.api.get(`/v1/conversations/${conversationId}`)) as { held: unknown[] };
  assert.deepEqual(page.held, []);
  const { callId } = watched.events.find((e) => e.type === 'tool.held')!.data as { callId: string };
  await assert.rejects(bob.api.command('POST', `/v1/conversations/${conversationId}/calls/${callId}/decision`, { decision: 'withdrawn' }), code('not_allowed', 403));

  const omar = shop.person('omar', true);
  const desk = await omar.watch(conversationId);
  await who.api.command('DELETE', `/v1/conversations/${conversationId}/members/ava`);
  await omar.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: '@assistant show the payments' });
  await desk.sees('that there is nobody to act for', /no customer in this conversation/);
});

test('what the customer has asked for and a person approves goes ahead, even if the customer has left by then', async (t) => {
  const shop = await openShop(t);
  const { who: ava, conversationId, paymentId } = await customerWithPayment(shop);
  const omar = shop.person('omar', true);
  const desk = await omar.watch(conversationId);
  await ava.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'refund everything please' });
  const held = await until('the request', () => desk.events.find((e) => e.type === 'tool.held'));
  await ava.api.command('DELETE', `/v1/conversations/${conversationId}/members/ava`);
  await omar.api.command('POST', `/v1/conversations/${conversationId}/calls/${(held.data as { callId: string }).callId}/decision`, { decision: 'approved' });
  await until('the refund', async () => Object.values((await shop.backbone.state(payment, paymentId)).state.refunds)[0]?.status === 'succeeded');
  assert.equal(shop.provider.refunds.length, 1);
});

test('a chat that never pauses does not run into the loop guard', async (t) => {
  let shopRef: Awaited<ReturnType<typeof openShop>>;
  let conversationId = '';
  let answered = 0;
  // While the agent writes each answer, the next question arrives.
  const busy = { generate: async () => { if (answered++ < 12) await shopRef.backbone.command(shopRef.conversation.cmd(conversationId, 'post', { text: `question ${answered}`, key: 'k', disappearsAfterMs: null }), { actor: 'user/ava', key: `question-${answered}` }); return { content: [{ type: 'text', text: `answer ${answered}` }], stopReason: 'end_turn', model: 'x', usage: { input: 1, output: 1 } }; } };
  shopRef = await openShop(t, { parts: { llm: () => busy } });
  const ava = shopRef.person('ava');
  ({ id: conversationId } = await ava.api.command('POST', '/v1/conversations', { title: 'x' }));
  await ava.api.command('POST', `/v1/conversations/${conversationId}/messages`, { text: 'question 0' });
  await until('all the answers', async () => answered === 13);
  await settled(shopRef.backbone);
  const { rows } = await shopRef.backbone.pool.query<{ runs: number; hops: number }>(`select count(*) filter (where type = 'agent.run_started') as runs, max(hops)::bigint as hops from events`);
  assert.equal(rows[0]!.runs, 13);
  assert.ok(rows[0]!.hops <= 4, `${rows[0]!.hops} hops: each run starts counting again, because a person is its cause`);
});

test('somebody who was away for long can still page back to what they may see', async (t) => {
  const shop = await openShop(t);
  const ava = shop.person('ava');
  const bob = shop.person('bob');
  const { id } = await ava.api.command('POST', '/v1/conversations', { title: 'x', agent: false, with: [{ id: 'bob', name: 'Bob' }] });
  const post = (text: string) => shop.backbone.command(shop.conversation.cmd(id, 'post', { text, key: 'k', disappearsAfterMs: null }), { actor: 'user/ava', key: `say ${text}` });
  await post('before');
  await bob.api.command('DELETE', `/v1/conversations/${id}/members/bob`);
  for (let i = 0; i < 60; i++) await post(`secret ${i}`);
  await ava.api.command('POST', `/v1/conversations/${id}/members`, { id: 'bob', name: 'Bob' });
  const page = (await bob.api.get(`/v1/conversations/${id}`)) as { messages: unknown[]; older: number };
  assert.deepEqual(page.messages, []);
  const next = (await bob.api.get(`/v1/conversations/${id}/messages?before=${page.older}`)) as { messages: { data: { text: string } }[]; older: number | null };
  assert.deepEqual([next.messages.map((m) => m.data.text), next.older], [['before'], null]);
});

test('a request is the same request when the settings around it have changed', async (t) => {
  const shop = await openShop(t);
  const create = (name: string) => fetch(`${shop.url}/v1/conversations`, { method: 'POST', headers: { authorization: `Bearer ${issueToken('for-the-tests-only-0123456789', { id: 'ava', name, staff: false }, 1e6)}`, 'content-type': 'application/json', 'idempotency-key': 'the-same-key' }, body: '{"title":"x"}' }).then(async (r) => [r.status, ((await r.json()) as { id: string }).id]);
  assert.deepEqual(await create('Ava'), await create('Ava Smith'));
});

test('somebody who asks and never reads cannot fill the memory of the server', async (t) => {
  const shop = await openShop(t);
  const eve = shop.person('eve');
  const chats = Array.from({ length: 20 }, () => crypto.randomUUID());
  const chatty = async (id: string) => {
    await shop.backbone.command(shop.conversation.cmd(id, 'create', { title: 'x', members: [{ id: 'eve', name: 'Eve', role: 'member' }], agents: [] }), { actor: 'user/eve', key: id });
    for (let i = 0; i < 100; i++) await shop.backbone.command(shop.conversation.cmd(id, 'post', { text: 'x'.repeat(20_000), key: String(i), disappearsAfterMs: null }), { actor: 'user/eve', key: `${id}/${i}` });
  };
  await Promise.all(chats.map(chatty));
  // How many are being followed, as the server sees it.
  let followed = 0;
  let begun = 0;
  const follow = shop.backbone.live.follow.bind(shop.backbone.live);
  shop.backbone.live.follow = async (...args) => {
    const follower = await follow(...args);
    if (!follower) return follower;
    followed++;
    begun++;
    const stop = follower.stop.bind(follower);
    follower.stop = () => (followed--, stop());
    return follower;
  };

  /** Signs in, and from then on takes nothing off the line, whatever it asks for. */
  const deaf = async () => {
    const socket = new WebSocket(`${shop.url.replace('http', 'ws')}/v1/live`);
    await new Promise((r) => socket.once('open', r));
    socket.send(JSON.stringify({ op: 'auth', token: eve.token }));
    await new Promise((r) => socket.once('message', r));
    const line = (socket as unknown as { _socket: Socket })._socket;
    line.pause();
    const seen = { bytes: 0, closed: false };
    socket.on('error', () => {}).once('close', () => (seen.closed = true));
    socket.on('message', (data) => (seen.bytes += (data as Buffer).length));
    return { seen, line, ask: (op: 'follow' | 'unfollow', id: string) => socket.send(JSON.stringify({ op, stream: `conversation/${id}`, ...(op === 'follow' ? { after: 1 } : {}) })) };
  };
  // One chat, over and over: 80 MB if every request were answered.
  const patient = await deaf();
  for (let i = 0; i < 40; i++) {
    patient.ask('follow', chats[0]!);
    await sleep(20);
    patient.ask('unfollow', chats[0]!);
  }
  patient.line.resume();
  await sleep(500);
  assert.equal(patient.seen.closed, false);
  assert.ok(patient.seen.bytes < 16_000_000, `${patient.seen.bytes} bytes were waiting for it`);
  // Everything at once: 40 MB. Nobody needs that much who does not read.
  const greedy = await deaf();
  const before = begun;
  for (const id of chats) greedy.ask('follow', id);
  // Being cut off can come so soon that nobody looking now and then would see it being served.
  await until('it to be following', () => begun > before);
  await until('it to be cut off', () => followed === 0, 8_000);
  greedy.line.resume();
  await until('it to notice', () => greedy.seen.closed);
  await eve.api.get(`/v1/conversations/${chats[0]}`);
});

test('being added to a conversation shows up at once, and being removed ends it at once', async (t) => {
  const shop = await openShop(t);
  const ava = shop.person('ava');
  const bob = shop.person('bob');
  const added: string[] = [];
  bob.live({ onAdded: (stream) => added.push(stream) });
  await sleep(100);
  const { id } = await ava.api.command('POST', '/v1/conversations', { title: 'Party', agent: false, with: [{ id: 'bob', name: 'Bob' }] });
  await until('Bob to hear of it', () => added.includes(`conversation/${id}`));
  assert.deepEqual(((await bob.api.get('/v1/conversations')) as { conversations: { id: string; unread: boolean }[] }).conversations.map((c) => c.id), [id]);

  const watched = await bob.watch(id);
  await ava.api.command('POST', `/v1/conversations/${id}/messages`, { text: 'hi Bob' });
  await watched.sees('the message', /hi Bob/);
  watched.client.typing(`conversation/${id}`);
  await until('typing', () => watched.signals.some((s) => s.kind === 'typing'));
  await bob.api.command('DELETE', `/v1/conversations/${id}/members/bob`);
  await ava.api.command('POST', `/v1/conversations/${id}/messages`, { text: 'he is gone' });
  await sleep(200);
  assert.ok(!watched.texts().includes('he is gone'));
  await assert.rejects(bob.api.get(`/v1/conversations/${id}`), code('not_found', 404));
});

test('a line that breaks again and again loses and repeats nothing', async (t) => {
  const shop = await openShop(t);
  const ava = shop.person('ava');
  const { id } = await ava.api.command('POST', '/v1/conversations', { title: 'x', agent: false });
  const watched = await ava.watch(id);
  const tunnel = setInterval(() => { watched.client.pause(); watched.client.resume(); }, 60);
  for (let i = 0; i < 60; i++) await ava.api.command('POST', `/v1/conversations/${id}/messages`, { text: `message ${i}` });
  clearInterval(tunnel);
  await watched.sees('the last one', /message 59/);
  assert.deepEqual(watched.texts(), Array.from({ length: 60 }, (_, i) => `message ${i}`));
});

test('the database cutting every connection, again and again, costs time and nothing else', async (t) => {
  const shop = await openShop(t);
  const ava = shop.person('ava');
  const admin = new pg.Client({ connectionString: SERVER });
  await admin.connect();
  const database = (await shop.backbone.pool.query<{ name: string }>('select current_database() as name')).rows[0]!.name;
  const cut = setInterval(() => void admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [database]), 250);
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) {
    ids.push(((await ava.api.command('POST', '/v1/payments', { amount: 1_000, currency: 'EUR', description: `Order ${i}` })) as { id: string }).id);
    await sleep(60);
  }
  clearInterval(cut);
  await admin.end();
  await until('all payments to go through', async () => (await Promise.all(ids.map((id) => shop.backbone.state(payment, id)))).every((p) => p.state.status === 'succeeded'), 20_000);
  assert.equal(shop.provider.charges.length, 25);
  assert.deepEqual((await new Ops(shop.backbone).audit()).problems, []);
});

test('read positions only move forward', async (t) => {
  const shop = await openShop(t);
  const { who, conversationId } = await customerWithPayment(shop);
  const read = (seq: number) => who.api.command('POST', `/v1/conversations/${conversationId}/read`, { seq });
  await read(2);
  await read(1);
  await read(9_999);
  const { reads, seq } = await who.api.get(`/v1/conversations/${conversationId}`);
  assert.equal(reads.ava, seq);
});

test('values from the example file are not accepted as secrets', () => {
  const good = { DATABASE_URL: 'postgres://x', AUTH_SECRET: 'q'.repeat(30), PROVIDER_URL: 'http://x', PROVIDER_KEY: 'x', PROVIDER_WEBHOOK_SECRET: `whsec_${'q'.repeat(24)}`, MAIL_URL: 'http://x' };
  readConfig(good);
  assert.throws(() => readConfig({ ...good, PROVIDER_WEBHOOK_SECRET: 'whsec_' }), /at least 16 random bytes/);
  assert.throws(() => readConfig({ ...good, AUTH_SECRET: '' }), /at least 24/);
  assert.throws(() => signedHeaders('whsec_', 'evt', 'anybody could sign with nothing'));
});

test('news from the provider: only with a valid signature, and nothing unknown is lost', async (t) => {
  const shop = await openShop(t);
  const secret = 'whsec_Zm9yIHRoZSB0ZXN0cywgYW5kIG9ubHkgZm9yIHRoZW0=';
  const body = JSON.stringify({ type: 'charge.succeeded', data: { id: 'ch_x', reference: 'nobody-knows-this', status: 'succeeded' } });
  const post = (headers: Record<string, string>, b = body) => fetch(`${shop.url}/hooks/provider`, { method: 'POST', headers, body: b }).then((r) => r.status);
  assert.equal(await post({}), 401);
  assert.equal(await post(signedHeaders('whsec_d3Jvbmc=', 'evt_1', body)), 401);
  assert.equal(await post(signedHeaders(secret, 'evt_1', body), body.replace('nobody', 'somebody')), 401);
  assert.equal(verify(secret, { ...signedHeaders(secret, 'e', body), 'webhook-timestamp': String(Math.floor(Date.now() / 1000) - 3_600) }, body), false);
  assert.equal(await post(signedHeaders(secret, 'evt_1', body)), 200);
  assert.equal(await post(signedHeaders(secret, 'evt_1', body)), 200);
  const { rows } = await shop.backbone.pool.query('select id from unmatched_webhooks');
  assert.deepEqual(rows, [{ id: 'evt_1' }]);
});

test('other systems hear what happened, signed and more than once if they do not answer', async (t) => {
  const got: { type: string; data: { text: string | null } }[] = [];
  let calls = 0;
  const receiver = createServer((request, response) => {
    let raw = '';
    request.on('data', (c) => (raw += c)).on('end', () => {
      calls++;
      if (calls <= 2) return void response.writeHead(500).end();
      assert.ok(verify('whsec_cmVjZWl2ZXI=', request.headers, raw));
      got.push(JSON.parse(raw) as never);
      response.end('ok');
    });
  }).listen(0, '127.0.0.1');
  atEnd(t, () => receiver.close());
  await until('the receiver', () => receiver.listening);
  const host = `127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  const shop = await openShop(t, { config: { WEBHOOK_ALLOW_HOSTS: host } });
  await shop.backbone.pool.query(`insert into webhook_endpoints (id, url, secret, types) values (gen_random_uuid(), $1, 'whsec_cmVjZWl2ZXI=', '{message.posted}')`, [`http://${host}/hook`]);
  const ava = shop.person('ava');
  const { id } = await ava.api.command('POST', '/v1/conversations', { title: 'x', agent: false });
  await ava.api.command('POST', `/v1/conversations/${id}/messages`, { text: 'hello world' });
  await until('the message', () => got.length === 1, 15_000);
  assert.deepEqual([got[0]!.type, got[0]!.data.text, calls], ['message.posted', 'hello world', 3]);
});

test('nobody can make our server call an address inside our network', async (t) => {
  let knocked = 0;
  const secretService = createServer((_q, r) => { knocked++; r.end('the crown jewels'); }).listen(0, '127.0.0.1');
  const redirector = createServer((_q, r) => r.writeHead(302, { location: `http://127.0.0.1:${(secretService.address() as AddressInfo).port}/` }).end()).listen(0, '127.0.0.1');
  atEnd(t, () => { secretService.close(); redirector.close(); });
  await until('both', () => secretService.listening && redirector.listening);
  const port = (secretService.address() as AddressInfo).port;
  const send = (url: string, allow: string[] = []) => postOutside(url, {}, '{}', { signal: AbortSignal.timeout(2_000), allowHosts: new Set(allow) });
  for (const host of ['127.0.0.1', 'localhost', '2130706433', '0x7f.1', '[::1]', '[::ffff:127.0.0.1]', '0.0.0.0', '169.254.169.254', '10.0.0.1']) await assert.rejects(send(`http://${host}:${port}/`), /internal address/, host);
  await assert.rejects(send('file:///etc/passwd'), /cannot send/);
  const via = `127.0.0.1:${(redirector.address() as AddressInfo).port}`;
  assert.equal(await send(`http://${via}/`, [via]), 302);
  assert.equal(knocked, 0);
});
