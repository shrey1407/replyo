import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** URL-safe random string: webhook keys, webhook secrets, button nonces. */
export function randomToken(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Compares two digests without leaking, through timing, how much of them matched. */
export function digestsEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Keyed hash of a customer identity (phone number, Telegram user ID) for opt-out and
 * erasure records (D-018). Without the secret pepper, trying every possible phone number
 * gets an attacker nowhere.
 */
export function identityHash(pepper: string, channel: string, externalId: string): Buffer {
  return createHmac('sha256', pepper).update(`${channel}:${externalId}`, 'utf8').digest();
}
