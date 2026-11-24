import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Proving a WhatsApp webhook is genuine (ARCHITECTURE §2 Step 1, EC-A02…A04, EC-A14).
 *
 * Meta signs every POST with HMAC-SHA256 of the body, keyed with the app secret, and sends it
 * as `X-Hub-Signature-256: sha256=<hex>`. It signs the body exactly as sent (non-ASCII arrives
 * \u-escaped), so only the raw bytes verify: re-serialised JSON doesn't.
 * Checked 24 Nov 2026:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint
 * https://developers.facebook.com/docs/messenger-platform/webhooks (the escaped-unicode note)
 */

const SIGNATURE_HEADER = /^sha256=([0-9a-fA-F]{64})$/;

export function verifyWhatsAppSignature(
  rawBody: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  // An empty key would let anyone compute a valid signature.
  if (!header || !appSecret) return false;
  const match = SIGNATURE_HEADER.exec(header);
  if (!match) return false;
  const presented = Buffer.from(match[1]!, 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Longer than any challenge Meta sends; stops us echoing arbitrary amounts of text. */
const MAX_CHALLENGE_LENGTH = 1024;

/**
 * Meta's setup handshake: `GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`.
 * Returns the challenge to echo with a 200 (as plain text), or undefined for a 403.
 */
export function answerVerifyChallenge(
  query: Record<string, unknown>,
  verifyToken: string,
): string | undefined {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  // Repeated parameters arrive as arrays: refused, like anything else unexpected.
  if (mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string') {
    return undefined;
  }
  if (!verifyToken || challenge.length === 0 || challenge.length > MAX_CHALLENGE_LENGTH) {
    return undefined;
  }
  // Hashing first gives equal lengths, so the comparison leaks neither content nor length.
  const presented = createHash('sha256').update(token, 'utf8').digest();
  const expected = createHash('sha256').update(verifyToken, 'utf8').digest();
  return timingSafeEqual(presented, expected) ? challenge : undefined;
}
