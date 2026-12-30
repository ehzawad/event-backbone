import { createHash, randomBytes } from 'node:crypto';

/** Time-ordered random id (UUIDv7): new rows land at the end of the index instead of all over it. */
export function newId(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  return format(bytes, 0x70);
}

/**
 * The same parts always give the same id. This is what makes a repeated step harmless: the second attempt
 * produces the id of the first, and whoever receives it can see that it already happened.
 */
export function derivedId(...parts: (string | number)[]): string {
  // JSON keeps ('a','bc') and ('ab','c') apart.
  return format(createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16), 0x80);
}

/** Stable hash used to spread streams over partitions. */
export function hash32(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32BE(0);
}

function format(source: Uint8Array, version: number): string {
  const b = Buffer.from(source);
  b[6] = (b[6]! & 0x0f) | version;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
