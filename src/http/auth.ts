import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Viewer } from '../core/index.ts';

/** Ids are part of stream names and actors, so no slashes, and nothing that cannot be seen. */
export const personId = z.string().max(100).regex(/^[^/\s\p{C}]+$/u, 'may not contain slashes, spaces or invisible characters');

const claims = z.object({ id: personId, name: z.string(), staff: z.boolean(), exp: z.number() });

/**
 * A small signed token, so that the project runs without an identity provider. Replace `readToken` with a check of
 * the tokens you already have; nothing else in here looks at them.
 */
export function issueToken(secret: string, user: Viewer, validForMs: number): string {
  const body = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + validForMs })).toString('base64url');
  return `${body}.${signature(secret, body)}`;
}

export function readToken(secret: string, token: string): (Viewer & { exp: number }) | undefined {
  const [body, given] = token.split('.');
  if (!body || !given) return undefined;
  const expected = Buffer.from(signature(secret, body));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
  const parsed = claims.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()));
  return parsed.success && parsed.data.exp > Date.now() ? parsed.data : undefined;
}

function signature(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}
