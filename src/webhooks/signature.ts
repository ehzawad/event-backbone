import { createHmac, timingSafeEqual } from 'node:crypto';

// The scheme of https://www.standardwebhooks.com, which many providers use and for which libraries exist everywhere.

const TOLERANCE_S = 5 * 60;

export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (key.length === 0) throw new Error('refusing to sign with an empty secret');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

export function signedHeaders(secret: string, id: string, body: string): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1_000);
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': sign(secret, id, timestamp, body) };
}

/**
 * True only if somebody who knows the secret sent exactly these bytes, recently. `body` has to be the raw text:
 * parsing it and turning it back into JSON gives other bytes. The time limit keeps a recorded request from being
 * played back later.
 */
export function verify(secret: string, headers: Record<string, string | string[] | undefined>, body: string): boolean {
  const id = headers['webhook-id'];
  const timestamp = Number(headers['webhook-timestamp']);
  const given = headers['webhook-signature'];
  if (typeof id !== 'string' || typeof given !== 'string' || !Number.isInteger(timestamp)) return false;
  if (Math.abs(Date.now() / 1_000 - timestamp) > TOLERANCE_S) return false;
  const expected = Buffer.from(sign(secret, id, timestamp, body));
  return given.split(' ').some((candidate) => {
    const bytes = Buffer.from(candidate);
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  });
}
