import { randomBytes } from 'node:crypto';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The last ID made from the clock, for IDs made in the same millisecond (below). */
let lastMs = -1;
let lastCounter = 0;
const COUNTER_MAX = 0xfff;

/** A random 12-bit counter start in the lower half, leaving room to count up. */
const counterStart = () => randomBytes(2).readUInt16BE(0) & 0x7ff;

/**
 * RFC 9562 UUIDv7: a 48-bit Unix timestamp in milliseconds followed by random bits.
 * Unguessable like a v4 UUID, but new IDs sort by creation time, which keeps
 * database indexes compact (D-027).
 *
 * IDs made from the clock in the same millisecond keep their order within this process: the
 * 12 `rand_a` bits are a counter that starts at a random value each millisecond and counts up
 * (RFC 9562 §6.2, method 1). Lists sorted by ID, such as a chat's messages, then show rows
 * made in one transaction in the order they were made. An explicit `nowMs` is kept as given.
 */
export function uuidv7(nowMs?: number): string {
  let ms: number;
  let counter: number;
  if (nowMs === undefined) {
    const now = Date.now();
    if (now > lastMs) {
      ms = now;
      counter = counterStart();
    } else if (lastCounter < COUNTER_MAX) {
      // The same millisecond, or the clock stepped back: count up from the last ID.
      ms = lastMs;
      counter = lastCounter + 1;
    } else {
      // 4,096 IDs in one millisecond: carry on in the next one.
      ms = lastMs + 1;
      counter = counterStart();
    }
    lastMs = ms;
    lastCounter = counter;
  } else {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new RangeError('uuidv7: timestamp must be a non-negative integer');
    }
    ms = nowMs;
    counter = randomBytes(2).readUInt16BE(0) & COUNTER_MAX;
  }
  const bytes = randomBytes(16);
  let ts = BigInt(ms);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }
  bytes[6] = 0x70 | (counter >> 8); // version 7, then the counter's top 4 bits
  bytes[7] = counter & 0xff;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** True for a well-formed RFC 9562 UUID (versions 1–8). */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
