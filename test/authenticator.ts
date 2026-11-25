/**
 * Plays an authenticator app in tests (D-107): the six-digit code an app would show now for an
 * otpauth:// link, by RFC 6238 (HMAC-SHA-1, 6 digits, 30-second steps). Written out here, not
 * borrowed from the sign-in library, so the tests check its codes against an independent
 * reading of the standard.
 */
import { createHmac } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, as otpauth:// links carry their secret. */
function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text.replace(/=+$/, '').toUpperCase()) {
    const index = BASE32.indexOf(ch);
    if (index < 0) throw new Error('the secret is not base32');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code for a moment (default: now), e.g. `appCode(uri, Date.now() + 30_000)` for the next. */
export function appCode(otpauthUri: string, at = Date.now()): string {
  const secret = new URL(otpauthUri).searchParams.get('secret');
  if (!secret) throw new Error('no secret in the link');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** A code that is surely wrong now: the one from ten minutes ago, unless it happens to match. */
export function wrongCode(otpauthUri: string): string {
  const now = new Set([-30_000, 0, 30_000].map((d) => appCode(otpauthUri, Date.now() + d)));
  for (let minutes = 10; ; minutes += 1) {
    const old = appCode(otpauthUri, Date.now() - minutes * 60_000);
    if (!now.has(old)) return old;
  }
}
