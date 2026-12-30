import { z } from 'zod';
import { RetryAfter } from '../core/index.ts';

/** What the provider knows about a charge or a refund. `reference` is the id we gave it. */
export interface ProviderRecord {
  id: string;
  reference: string;
  status: 'succeeded' | 'failed' | 'pending';
  code?: string | undefined;
}

/** The few things we need from a payment provider. Every real one has them under some name. */
export interface PaymentProvider {
  findCharge(reference: string, signal: AbortSignal): Promise<ProviderRecord | undefined>;
  createCharge(charge: { reference: string; amount: number; currency: string }, signal: AbortSignal): Promise<ProviderRecord>;
  findRefund(reference: string, signal: AbortSignal): Promise<ProviderRecord | undefined>;
  createRefund(refund: { reference: string; charge: string; amount: number; currency: string }, signal: AbortSignal): Promise<ProviderRecord>;
}

/** Providers have many words for it, and add new ones. One that is not known here is an error, never a yes or a no. */
const MEANING = {
  succeeded: 'succeeded',
  failed: 'failed',
  canceled: 'failed',
  pending: 'pending',
  processing: 'pending',
  requires_action: 'pending',
} as const;
const record = z.object({ id: z.string(), reference: z.string(), status: z.enum(Object.keys(MEANING) as (keyof typeof MEANING)[]).transform((word) => MEANING[word]), code: z.string().optional() });
const refusal = z.object({ error: z.object({ code: z.string().optional() }).optional() });

/** Talks to a provider with a Stripe-like HTTP interface, such as the simulated one in `demo/provider.ts`. */
export class HttpPaymentProvider implements PaymentProvider {
  readonly #url: string;
  readonly #key: string;

  constructor(url: string, key: string) {
    this.#url = url;
    this.#key = key;
  }

  findCharge = (reference: string, signal: AbortSignal) => this.#find('charges', reference, signal);
  findRefund = (reference: string, signal: AbortSignal) => this.#find('refunds', reference, signal);
  createCharge = (charge: { reference: string; amount: number; currency: string }, signal: AbortSignal) => this.#create('charges', charge, signal);
  createRefund = (refund: { reference: string; charge: string; amount: number; currency: string }, signal: AbortSignal) => this.#create('refunds', refund, signal);

  async #find(what: string, reference: string, signal: AbortSignal): Promise<ProviderRecord | undefined> {
    const response = await this.#call('GET', `/v1/${what}?reference=${encodeURIComponent(reference)}`, signal);
    return z.object({ data: z.array(record) }).parse(await response.json()).data[0];
  }

  async #create(what: string, body: { reference: string }, signal: AbortSignal): Promise<ProviderRecord> {
    // Our own id doubles as the idempotency key: a second attempt is recognised as such.
    const response = await this.#call('POST', `/v1/${what}`, signal, body, body.reference);
    const answer: unknown = await response.json();
    // 402 is the provider's "no": a proper answer about this charge. Some send the record along, others only a reason.
    if (response.status === 402 && !record.safeParse(answer).success) return { id: '', reference: body.reference, status: 'failed', code: refusal.parse(answer).error?.code };
    return record.parse(answer);
  }

  async #call(method: string, path: string, signal: AbortSignal, body?: unknown, idempotencyKey?: string): Promise<Response> {
    const response = await fetch(this.#url + path, {
      method,
      signal,
      headers: { authorization: `Bearer ${this.#key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok || (method === 'POST' && response.status === 402)) return response;
    await response.body?.cancel();
    if (response.status === 429) throw new RetryAfter(Number(response.headers.get('retry-after') ?? 1) * 1_000, 'the provider asks us to slow down');
    // Everything else, a 500 as much as a 401 or a 409, says nothing about whether money moved. Never read it as "no".
    throw new Error(`provider answered ${response.status} to ${method} ${path.split('?')[0]}`);
  }
}
