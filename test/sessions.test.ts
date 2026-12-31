import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Sessions } from '../src/sessions/sessions.ts';
import { openShop, type Shop } from './shop.ts';
import { atEnd, until } from './support.ts';

interface Said {
  conversation: string;
  seq: number;
  from: { person?: string; session?: string; system?: boolean };
  text: string;
  toYou?: boolean;
}

/** An AI session that runs elsewhere, as an MCP client sees the server. */
class Remote {
  readonly #url: string;
  readonly token: string;
  got: number | undefined;
  constructor(url: string, token: string) {
    this.#url = `${url}/mcp`;
    this.token = token;
  }
  async rpc(method: string, params: object = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const response = await fetch(this.#url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await response.text();
    const last = response.headers.get('content-type')?.startsWith('text/event-stream') ? text.split('\n').findLast((l) => l.startsWith('data: '))!.slice(6) : text;
    return { status: response.status, body: last ? JSON.parse(last) : undefined };
  }
  notify = (method: string, params: object): Promise<Response> => fetch(this.#url, { method: 'POST', headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method, params }) });
  async raw(name: string, args: object = {}): Promise<{ isError: boolean; text: string }> {
    const { body } = await this.rpc('tools/call', { name, arguments: args });
    return { isError: body.result.isError === true, text: body.result.content[0].text };
  }
  async call(name: string, args: object = {}): Promise<any> {
    const { isError, text } = await this.raw(name, args);
    assert.equal(isError, false, text);
    return JSON.parse(text);
  }
  /** Reads until a message like this has come, as a real session would: again and again. */
  async hears(what: string, text: RegExp): Promise<Said> {
    return until(what, async () => {
      const { messages, delivery } = (await this.call('wait', { minutes: 0.02, ...(this.got === undefined ? {} : { got: this.got }) })) as { messages: Said[]; delivery?: number };
      if (delivery !== undefined) this.got = delivery;
      return messages.find((m) => text.test(m.text));
    }, 15_000);
  }
}

interface Office {
  shop: Shop;
  build: Remote;
  docs: Remote;
}

async function openOffice(t: TestContext): Promise<Office> {
  const shop = await openShop(t);
  const sessions = new Sessions(shop.backbone.pool);
  const build = new Remote(shop.url, await sessions.add({ id: 'build', name: 'Build', about: 'Builds and deploys' }));
  const docs = new Remote(shop.url, await sessions.add({ id: 'docs', name: 'Docs', about: 'Writes the manual' }));
  return { shop, build, docs };
}

test('one session passes on its context to another, and gets an answer', async (t) => {
  const { build, docs } = await openOffice(t);
  const who = await build.call('who');
  assert.deepEqual([who.you.id, who.sessions.map((s: { id: string }) => s.id)], ['build', ['docs']]);
  // About as much as fits.
  const context = `Goal: ship 2.4. ${'What has been done so far, in detail. '.repeat(500)}Open: the manual.`;
  const { conversation, sent, reach } = await build.call('open', { title: 'Release 2.4', with: ['docs'], text: context });
  assert.deepEqual([sent, Object.keys(reach)], [true, ['docs']]);
  const heard = await docs.hears('docs to get the context', /^Goal/);
  assert.equal(heard.text, context, 'whole, not cut off');
  assert.deepEqual([heard.from.session, heard.toYou], ['build', true]);
  await docs.call('say', { conversation, to: ['build'], text: 'Which page has changed?', replyTo: heard.seq });
  assert.equal((await build.hears('build to be asked', /Which page/)).from.session, 'docs');
  assert.match((await build.raw('say', { conversation, to: ['docs'], text: 'x'.repeat(20_001) })).text, /20000/);
});

test('what is said to one session is not shown to a third, and an operator can read along and write', async (t) => {
  const { shop, build, docs } = await openOffice(t);
  const third = new Remote(shop.url, await new Sessions(shop.backbone.pool).add({ id: 'test', name: 'Test', about: 'Tests' }));
  const { conversation } = await build.call('open', { title: 'Team', with: ['docs', 'test'], text: 'Hello both' });
  await third.hears('test to hear it', /Hello both/);
  await build.call('say', { conversation, to: ['docs'], text: 'Only for docs' });
  await docs.hears('docs to hear it', /Only for docs/);
  const omar = shop.person('omar', true);
  const { messages } = (await omar.api.get(`/v1/conversations/${conversation}`)) as { messages: { data: { text: string } }[] };
  assert.match(JSON.stringify(messages), /Only for docs/);
  await omar.api.command('POST', `/v1/conversations/${conversation}/messages`, { text: 'Please stop.' });
  assert.equal((await third.hears('test to hear the operator', /Please stop/)).from.person, 'omar');
  assert.doesNotMatch(JSON.stringify(await third.call('history', { conversation })), /Only for docs/);
});

test('a session is told what it missed before it may speak, and repeating a call says nothing twice', async (t) => {
  const o = await openOffice(t);
  const { conversation, reach } = await o.build.call('open', { title: 'Plan', with: ['docs'], text: 'Hello docs' });
  assert.deepEqual(Object.keys(reach), ['docs'], 'no operator is disturbed');
  assert.ok((await o.build.raw('say', { conversation, to: ['docs'], text: 'x', urgent: true })).isError, 'nothing is ignored silently');
  await o.docs.hears('docs to hear it', /Hello docs/);
  await o.docs.call('say', { conversation, to: ['build'], text: 'Do not start yet.' });
  const early = await o.build.call('say', { conversation, to: ['docs'], text: 'Starting now.' });
  assert.equal(early.sent, false);
  assert.match(early.messages[0].text, /Do not start/);
  const first = await o.build.call('say', { conversation, to: ['docs'], text: 'Then I wait.' });
  const again = await o.build.call('say', { conversation, to: ['docs'], text: 'Then I wait.' });
  assert.deepEqual([first.sent, again.sent, again.seq], [true, true, first.seq]);
  const reopened = await o.build.call('open', { title: 'Plan', with: ['docs'], text: 'Hello docs' });
  assert.equal(reopened.conversation, conversation);
});

test('what was handed over comes again until the session says that it has arrived', async (t) => {
  const o = await openOffice(t);
  await o.build.call('open', { title: 'Plan', with: ['docs'], text: 'Hello docs' });
  const one = await o.docs.call('wait', { minutes: 0.1 });
  const two = await o.docs.call('wait', { minutes: 0.1 });
  assert.deepEqual(two.messages, one.messages);
  assert.equal((await o.docs.call('wait', { minutes: 0, got: two.delivery })).messages.length, 0);
});

test('outsiders: no token, a wrong token, a removed session, and a conversation one is not part of', async (t) => {
  const o = await openOffice(t);
  await new Sessions(o.shop.backbone.pool).add({ id: 'build2', name: 'Second', about: 'x' });
  const { conversation } = await o.build.call('open', { title: 'Private', with: ['build2'], text: 'Only for them' });
  for (const [name, args] of [['history', {}], ['say', { to: ['build'], text: 'hi' }], ['invite', { who: ['docs'] }], ['close', {}]] as const) {
    const answer = await o.docs.raw(name, { conversation, ...args });
    assert.ok(answer.isError && /no such conversation/.test(answer.text), name);
  }
  assert.equal((await new Remote(o.shop.url, 'nonsense').rpc('ping')).status, 401);
  assert.equal((await o.build.rpc('ping', {}, { origin: 'https://evil.example' })).status, 403);
  assert.match((await o.build.raw('open', { title: 'x', with: ['nobody'] })).text, /nobody/);
  await new Sessions(o.shop.backbone.pool).remove('docs');
  assert.equal((await o.docs.rpc('ping')).status, 401);
});

test('speaks the protocol as clients expect it', async (t) => {
  const { build, shop } = await openOffice(t);
  const probe = await build.rpc('server/discover');
  assert.deepEqual([probe.status, probe.body.error.code], [200, -32601]);
  const hello = (await build.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } })).body.result;
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.ok(hello.instructions.length < 4_096);
  assert.equal((await build.rpc('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25');
  const { tools } = (await build.rpc('tools/list')).body.result;
  assert.deepEqual(tools.map((x: { name: string }) => x.name), ['who', 'open', 'say', 'wait', 'history', 'invite', 'close']);
  assert.ok(tools.every((x: { inputSchema: { type: string } }) => x.inputSchema.type === 'object'));
  assert.equal((await fetch(`${shop.url}/mcp`)).status, 405);
});

test('long titles, a conversation that is closed, and a token that has been replaced', async (t) => {
  const o = await openOffice(t);
  const title = 't'.repeat(200);
  const one = await o.build.call('open', { title, with: ['docs'], text: 'a' });
  await o.build.call('close', { conversation: one.conversation });
  const two = await o.build.call('open', { title, with: ['docs'], text: 'a' });
  assert.notEqual(two.conversation, one.conversation);
  assert.ok((await o.docs.hears('docs to learn that it was closed', /was closed/)).from.system);

  const waiting = o.build.call('wait', { minutes: 0.2 });
  await new Promise((r) => setTimeout(r, 300));
  await new Sessions(o.shop.backbone.pool).add({ id: 'build', name: 'Build', about: 'x' });
  assert.match((await waiting).note, /token has been replaced/);
});

test('a call that was given up is not handed anything', async (t) => {
  const o = await openOffice(t);
  await o.build.call('open', { title: 'Plan', with: ['docs'], text: 'Hello docs' });
  const first = await o.docs.call('wait', { minutes: 0.1 });
  await o.docs.call('wait', { minutes: 0, got: first.delivery });

  const old = o.docs.call('wait', { minutes: 0.3 });
  await new Promise((r) => setTimeout(r, 200));
  const next = o.docs.call('wait', { minutes: 0.3 });
  assert.match((await old).note, /has ended/);
  await o.docs.notify('notifications/cancelled', { requestId: 1 });
  assert.match((await next).note, /has ended/);

  // What `say` shows instead of speaking comes again, too, until it has been confirmed.
  await o.build.call('say', { conversation: first.messages[0].conversation, to: ['docs'], text: 'Do not deploy' });
  const refused = await o.docs.call('say', { conversation: first.messages[0].conversation, to: ['build'], text: 'Deploying' });
  assert.equal(refused.sent, false);
  await o.docs.hears('docs to get it again', /Do not deploy/);

  await new Sessions(o.shop.backbone.pool).remove('docs');
  const lost = await o.build.call('say', { conversation: first.messages[0].conversation, to: ['docs'], text: 'Still there?' });
  assert.match(lost.reach.docs, /not connected any more/);
});
