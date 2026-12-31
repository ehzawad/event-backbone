import type { TestContext } from 'node:test';
import { ApiClient } from '../client/api.js';
import { LiveClient, type EventFrame } from '../client/live.js';
import { startProvider, type Faults, type Provider } from '../demo/provider.ts';
import { startApi } from '../src/api.ts';
import { partsFrom, type Parts } from '../src/app.ts';
import { readConfig, type Config } from '../src/config.ts';
import type { Conversation } from '../src/conversation/conversation.ts';
import { ScriptedLlm } from '../src/conversation/llm/scripted.ts';
import { silent, type Backbone } from '../src/core/index.ts';
import { issueToken } from '../src/http/auth.ts';
import { startWorker } from '../src/worker.ts';
import { atEnd, freshDatabase, until } from './support.ts';

const AUTH_SECRET = 'for-the-tests-only-0123456789';
const logger = process.env.TEST_LOG ? { info: console.log, warn: console.log, error: console.log } : silent;

export interface Person {
  id: string;
  token: string;
  api: ApiClient;
  /** Follows a conversation with the real client and writes down everything it is shown. */
  watch(conversationId: string): Promise<Watched>;
  live(options?: { onAdded?: (stream: string) => void }): LiveClient;
}
export interface Watched {
  events: EventFrame[];
  signals: { kind: string; data: never }[];
  texts(): string[];
  sees(what: string, text: RegExp): Promise<string>;
  client: LiveClient;
}
export interface Shop {
  backbone: Backbone;
  conversation: Conversation;
  provider: Provider;
  url: string;
  person(id: string, staff?: boolean, name?: string): Person;
}

/** The complete system in one process: provider, API, worker. */
export async function openShop(t: TestContext, options: { faults?: Partial<Faults>; parts?: Partial<Parts>; config?: Partial<Record<keyof Config, string>>; workers?: number } = {}): Promise<Shop> {
  const PROVIDER_WEBHOOK_SECRET = 'whsec_Zm9yIHRoZSB0ZXN0cywgYW5kIG9ubHkgZm9yIHRoZW0=';
  const provider = await startProvider({ webhookSecret: PROVIDER_WEBHOOK_SECRET, faults: { latencyMs: [1, 5], webhookDelayMs: [5, 30], ...options.faults } });
  atEnd(t, () => provider.close());
  const config = readConfig({
    DATABASE_URL: await freshDatabase(t),
    PORT: '0',
    AUTH_SECRET,
    PROVIDER_URL: provider.url,
    PROVIDER_KEY: 'test',
    PROVIDER_WEBHOOK_SECRET,
    MAIL_URL: `${provider.url}/mail`,
    SUPPORT_TEAM: 'omar:Omar',
    ...options.config,
  });
  const fast = new ScriptedLlm({ wordsPerSecond: 400 });
  const parts: Parts = { ...partsFrom(config), llm: () => fast, ...options.parts };
  const api = await startApi(config, { parts, logger });
  atEnd(t, () => api.close());
  provider.webhookUrl = `http://127.0.0.1:${api.port}/hooks/provider`;
  for (let i = 0; i < (options.workers ?? 1); i++) {
    const worker = await startWorker(config, { parts, logger });
    atEnd(t, () => worker.close(0));
  }
  const url = `http://127.0.0.1:${api.port}`;
  return {
    backbone: api.backbone,
    conversation: api.conversation,
    provider,
    url,
    person(id, staff = false, name = id[0]!.toUpperCase() + id.slice(1)) {
      const token = issueToken(AUTH_SECRET, { id, name, staff }, 3_600_000);
      const clientApi = new ApiClient({ url, token });
      const live = (o = {}) => {
        const client = new LiveClient({ url: `${url.replace('http', 'ws')}/v1/live`, token, ...o });
        atEnd(t, () => client.close());
        return client;
      };
      return {
        id,
        token,
        api: clientApi,
        live,
        async watch(conversationId) {
          const client = live();
          const page = (await clientApi.get(`/v1/conversations/${conversationId}`)) as { seq: number; lastEventId: string };
          const events: EventFrame[] = [];
          const signals: Watched['signals'] = [];
          client.follow(`conversation/${conversationId}`, { after: page.seq, afterId: page.lastEventId }, { onEvent: (e) => events.push(e), onSignal: (s) => signals.push(s as never) });
          const texts = () => events.filter((e) => e.type === 'message.posted').map((e) => (e.data as { text: string }).text);
          return { events, signals, texts, client, sees: (what, text) => until(`${id} to see ${what}`, () => texts().find((x) => text.test(x)), 15_000) };
        },
      };
    },
  };
}

/** A customer with a conversation and a payment that has gone through. */
export async function customerWithPayment(shop: Shop, id = 'ava', amount = 12_000): Promise<{ who: Person; conversationId: string; paymentId: string; watched: Watched }> {
  const who = shop.person(id);
  const { id: conversationId } = (await who.api.command('POST', '/v1/conversations', { title: 'Tickets' })) as { id: string };
  const watched = await who.watch(conversationId);
  const { id: paymentId } = (await who.api.command('POST', '/v1/payments', { amount, currency: 'EUR', description: 'Order 1042', conversationId })) as { id: string };
  await watched.sees('the payment', /Payment received|declined/);
  return { who, conversationId, paymentId, watched };
}
