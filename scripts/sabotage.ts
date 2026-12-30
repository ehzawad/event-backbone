import { partsFrom } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { createLogger } from '../src/core/index.ts';
import type { PaymentProvider, ProviderRecord } from '../src/payments/provider.ts';
import { onStop } from '../src/process.ts';
import { startWorker } from '../src/worker.ts';

// A worker with a mistake in it. A test that has never been seen to fail proves little, so `npm run chaos` can be run
// with these workers to see that it does notice.

const config = readConfig();
const parts = partsFrom(config);

/** The way it is often written: no looking first, and a new idempotency key for every attempt. */
const careless: PaymentProvider = {
  ...parts.provider,
  findCharge: async () => undefined,
  findRefund: async () => undefined,
  createCharge: (charge, signal) => post('charges', charge, signal),
  createRefund: (refund, signal) => post('refunds', refund, signal),
};
async function post(what: string, body: object, signal: AbortSignal): Promise<ProviderRecord> {
  const response = await fetch(`${config.PROVIDER_URL}/v1/${what}`, { method: 'POST', signal, headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) });
  if (!response.ok && response.status !== 402) throw new Error(`provider answered ${response.status}`);
  return (await response.json()) as ProviderRecord;
}

if (process.env.SABOTAGE !== 'random-keys') throw new Error(`unknown sabotage ${process.env.SABOTAGE}`);
const worker = await startWorker(config, { parts: { ...parts, provider: careless }, logger: createLogger('sabotaged worker') });
onStop(() => worker.close());
