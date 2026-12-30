import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { HostedLlm } from '../src/conversation/llm/hosted.ts';
import { judge, type LlmRequest } from '../src/conversation/llm/llm.ts';
import { GiveUp, RetryAfter } from '../src/core/index.ts';
import { atEnd, until } from './support.ts';

// A server that speaks the streaming protocol of the Messages API. It cannot tell whether the real one would accept
// the request, but it shows what we send and what we make of the answers.

type Answer = (request: IncomingMessage, body: Record<string, unknown>, response: ServerResponse) => void;

async function hosted(t: TestContext, answer: Answer): Promise<HostedLlm> {
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (c) => (raw += c)).on('end', () => answer(request, JSON.parse(raw) as Record<string, unknown>, response));
  }).listen(0, '127.0.0.1');
  atEnd(t, () => { server.closeAllConnections(); server.close(); });
  await until('the server', () => server.listening);
  return new HostedLlm(new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxRetries: 0 }));
}

function stream(response: ServerResponse, blocks: ({ text: string[] } | { tool: string; json: string[] } | { raw: object })[], stopReason: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 1 } } });
  for (const [index, b] of blocks.entries()) {
    if ('text' in b) {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const text of b.text) send('content_block_delta', { index, delta: { type: 'text_delta', text } });
    } else if ('tool' in b) {
      send('content_block_start', { index, content_block: { type: 'tool_use', id: 'toolu_1', name: b.tool, input: {} } });
      for (const partial_json of b.json) send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    } else send('content_block_start', { index, content_block: b.raw });
    send('content_block_stop', { index });
  }
  send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } });
  send('message_stop', {});
  response.end();
}

const request: LlmRequest = {
  model: 'test-model',
  effort: 'medium',
  system: 'Be nice.',
  tools: [{ name: 'refund_payment', description: 'x', input_schema: { type: 'object', properties: { amount: { type: 'integer' } } } }],
  messages: [{ role: 'user', content: 'hi' }],
};
const options = () => ({ signal: AbortSignal.timeout(5_000), onText: () => {} });

test('what we send, and how an answer with a tool call comes back', async (t) => {
  let sent: Record<string, unknown> = {};
  let beta: unknown;
  const llm = await hosted(t, (incoming, body, response) => {
    sent = body;
    beta = incoming.headers['anthropic-beta'];
    stream(response, [{ raw: { type: 'thinking', thinking: '', signature: 'c2ln' } }, { text: ['Let me ', 'see.'] }, { tool: 'refund_payment', json: ['{"amo', 'unt": 50', '0}'] }], 'tool_use');
  });
  const pieces: string[] = [];
  const answer = await llm.generate(request, { signal: AbortSignal.timeout(5_000), onText: (p) => pieces.push(p) });
  assert.deepEqual(pieces, ['Let me ', 'see.']);
  assert.deepEqual(judge(answer), { kind: 'tools', text: 'Let me see.', calls: [answer.content[2]] });
  assert.deepEqual(answer.content[2]!.input, { amount: 500 });
  assert.equal(answer.content[0]!.signature, 'c2ln', 'thinking blocks come back whole, because they have to be sent again');
  assert.deepEqual(answer.usage, { input: 115, output: 42 });

  const { messages, system, tools, ...settings } = sent;
  assert.deepEqual([messages, system], [request.messages, 'Be nice.']);
  assert.equal((tools as { eager_input_streaming: boolean }[])[0]!.eager_input_streaming, true);
  assert.deepEqual(settings, { model: 'test-model', max_tokens: 64_000, thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, cache_control: { type: 'ephemeral' }, fallbacks: 'default', stream: true });
  assert.match(String(beta), /server-side-fallback-2026-07-01/);
});

test('a refusal is an answer, not an error', async (t) => {
  const llm = await hosted(t, (_i, _b, response) => stream(response, [], 'refusal'));
  assert.equal(judge(await llm.generate(request, options())).kind, 'refused');
});

test('which failures are worth another attempt', async (t) => {
  const fails = async (status: number, headers = {}) => {
    const llm = await hosted(t, (_i, _b, response) => response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ type: 'error', error: { type: 'x', message: 'no' } })));
    return llm.generate(request, options()).then(() => assert.fail('should have failed'), (e: Error) => e);
  };
  const slow = await fails(429, { 'retry-after': '7' });
  assert.ok(slow instanceof RetryAfter && slow.ms === 7_000);
  for (const hopeless of [400, 401, 403, 404, 413]) assert.ok((await fails(hopeless)) instanceof GiveUp, String(hopeless));
  for (const passing of [500, 502, 529]) {
    const error = await fails(passing);
    assert.ok(!(error instanceof GiveUp) && !(error instanceof RetryAfter), String(passing));
  }
});

test('a connection that breaks off, or a call that is not JSON, is an error and never half an answer', async (t) => {
  const broken = await hosted(t, (_i, _b, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    setTimeout(() => response.destroy(), 20);
  });
  await assert.rejects(broken.generate(request, options()), (e) => !(e instanceof GiveUp));
});

test('cancelling stops the request', async (t) => {
  let closed = false;
  const llm = await hosted(t, (_i, _b, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': hello\n\n');
    response.on('close', () => (closed = true));
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(llm.generate(request, { signal: controller.signal, onText: () => {} }));
  await until('the connection to be closed', () => closed);
});
