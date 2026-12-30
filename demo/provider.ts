import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signedHeaders } from '../src/webhooks/signature.ts';

/**
 * A pretend payment provider, and a pretend mail service, with all the bad habits of the real ones. It keeps books of
 * its own, so that ours can be compared with what "really" happened.
 *
 * An amount whose last two digits are 13 is always declined.
 */
export interface Faults {
  /** Answers 500 and does nothing. */
  errorRate: number;
  /** Does what was asked, then drops the connection. The caller cannot tell this from the line above. */
  loseAnswerRate: number;
  latencyMs: [number, number];
  /** How long it remembers an idempotency key. Real ones: a day or so. After that, the same request is a new one. */
  keyLifetimeMs: number;
  /** How long a new record stays invisible to lookups, like a search index that lags. */
  indexLagMs: number;
  webhookDelayMs: [number, number];
  duplicateWebhookRate: number;
  loseWebhookRate: number;
  /** Everything fails. */
  down: boolean;
}

export const GOOD_DAY: Faults = { errorRate: 0, loseAnswerRate: 0, latencyMs: [20, 80], keyLifetimeMs: 86_400_000, indexLagMs: 0, webhookDelayMs: [50, 200], duplicateWebhookRate: 0, loseWebhookRate: 0, down: false };
export const BAD_DAY: Faults = { errorRate: 0.15, loseAnswerRate: 0.25, latencyMs: [5, 120], keyLifetimeMs: 86_400_000, indexLagMs: 150, webhookDelayMs: [0, 1_500], duplicateWebhookRate: 0.4, loseWebhookRate: 0.3, down: false };

interface Money {
  id: string;
  reference: string;
  amount: number;
  currency: string;
  status: 'succeeded' | 'failed';
  code?: string;
  createdAt: number;
}
interface RefundRecord extends Money {
  charge: string;
}

export interface Provider {
  url: string;
  /** Where it sends its news. */
  webhookUrl: string | undefined;
  faults: Faults;
  charges: Money[];
  refunds: RefundRecord[];
  mails: { reference: string; to: string; subject: string }[];
  /** The bank sends a refund back that had gone through. */
  returnRefund(reference: string): void;
  close(): Promise<void>;
}

export async function startProvider(options: { port?: number; webhookUrl?: string; webhookSecret: string; faults?: Partial<Faults>; /** Keeps the books over a restart. */ file?: string }): Promise<Provider> {
  type Seen = [string, { request: string; record?: Money }][];
  const saved = options.file && existsSync(options.file) ? (JSON.parse(readFileSync(options.file, 'utf8')) as { charges: Money[]; refunds: RefundRecord[]; mails: Provider['mails']; seen: Seen }) : undefined;
  const charges = saved?.charges ?? [];
  const refunds = saved?.refunds ?? [];
  const mails = saved?.mails ?? [];
  const faults: Faults = { ...GOOD_DAY, ...options.faults };
  const seen = new Map(saved?.seen);
  const save = () => options.file && writeFileSync(options.file, JSON.stringify({ charges, refunds, mails, seen: [...seen].filter(([, s]) => s.record) }));
  const chance = (rate: number) => Math.random() < rate;
  const between = ([low, high]: [number, number]) => new Promise((r) => setTimeout(r, low + Math.random() * (high - low)));

  function tell(type: string, record: Money): void {
    if (!provider.webhookUrl || chance(faults.loseWebhookRate)) return;
    const id = `evt_${randomUUID()}`;
    const { createdAt: _, ...data } = record;
    const body = JSON.stringify({ type, data });
    for (let copy = 0; copy < (chance(faults.duplicateWebhookRate) ? 2 : 1); copy++) {
      void (async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
          await between(attempt === 0 ? faults.webhookDelayMs : [300 * 2 ** attempt, 600 * 2 ** attempt]);
          // Signed again for every attempt, because the receiver refuses old timestamps.
          const ok = await fetch(provider.webhookUrl!, { method: 'POST', headers: signedHeaders(options.webhookSecret, id, body), body }).then((r) => (void r.body?.cancel(), r.ok), () => false);
          if (ok) return;
        }
      })();
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, 'http://provider');
    const reply = (status: number, body: unknown, headers = {}) => response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    const text = await new Promise<string>((resolve, reject) => {
      let all = '';
      request.on('data', (chunk) => (all += chunk)).on('end', () => resolve(all)).on('error', reject);
    });
    const body = text ? (JSON.parse(text) as Record<string, never>) : {};

    if (url.pathname === '/faults') {
      if (request.method === 'PUT') Object.assign(faults, body);
      return void reply(200, faults);
    }
    if (url.pathname === '/books') return void reply(200, { charges, refunds, mails });

    await between(faults.latencyMs);
    if (faults.down || chance(faults.errorRate)) return void reply(500, { error: 'something went wrong on our side' });

    if (request.method === 'POST' && url.pathname === '/mail') {
      mails.push(body as unknown as Provider['mails'][number]);
      save();
      if (chance(faults.loseAnswerRate)) return void request.socket.destroy();
      return void reply(200, { ok: true });
    }

    const what = url.pathname === '/v1/charges' ? 'charge' : url.pathname === '/v1/refunds' ? 'refund' : undefined;
    if (!what) return void reply(404, { error: 'not found' });
    const records: Money[] = what === 'charge' ? charges : refunds;

    if (request.method === 'GET') {
      const reference = url.searchParams.get('reference');
      return void reply(200, { data: records.filter((r) => r.reference === reference && Date.now() - r.createdAt >= faults.indexLagMs) });
    }

    const key = `${what}/${String(request.headers['idempotency-key'])}`;
    const before = seen.get(key);
    if (before && !(before.record && Date.now() - before.record.createdAt > faults.keyLifetimeMs)) {
      if (before.request !== text) return void reply(422, { error: 'this idempotency key was used with other parameters' });
      if (!before.record) return void reply(409, { error: 'a request with this idempotency key is still being processed' });
      return void reply(before.record.status === 'failed' ? 402 : 200, before.record);
    }
    const entry: { request: string; record?: Money } = { request: text };
    seen.set(key, entry);
    await between([1, 10]);

    const input = body as unknown as { reference: string; amount: number; currency: string; charge?: string };
    if (what === 'refund') {
      const charge = charges.find((c) => c.reference === input.charge && c.status === 'succeeded');
      const back = refunds.filter((r) => r.charge === input.charge && r.status === 'succeeded').reduce((sum, r) => sum + r.amount, 0);
      if (!charge || back + input.amount > charge.amount) {
        seen.delete(key);
        return void reply(400, { error: 'more than there is to refund' });
      }
    }
    const declined = what === 'charge' && input.amount % 100 === 13;
    const record: Money = {
      id: `${what === 'charge' ? 'ch' : 're'}_${randomUUID().slice(0, 13)}`,
      ...input,
      status: declined ? 'failed' : 'succeeded',
      ...(declined ? { code: 'card_declined' } : {}),
      createdAt: Date.now(),
    };
    records.push(record as RefundRecord);
    entry.record = record;
    save();
    tell(`${what}.${record.status}`, record);
    if (chance(faults.loseAnswerRate)) return void request.socket.destroy();
    reply(declined ? 402 : 201, record);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => response.writableEnded || response.writeHead(500).end(String(error)));
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const provider: Provider = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    webhookUrl: options.webhookUrl,
    faults,
    charges,
    refunds,
    mails,
    returnRefund(reference) {
      const record = refunds.find((r) => r.reference === reference);
      if (!record || record.status === 'failed') return;
      record.status = 'failed';
      record.code = 'returned_by_bank';
      save();
      tell('refund.failed', record);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return provider;
}

if (import.meta.main) {
  const provider = await startProvider({ port: Number(process.env.PORT ?? 4002), webhookUrl: process.env.WEBHOOK_URL!, webhookSecret: process.env.PROVIDER_WEBHOOK_SECRET! });
  console.log(JSON.stringify({ message: 'simulated payment provider', url: provider.url }));
}
