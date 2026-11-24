/**
 * Masking for anything that leaves the process: logs and error reports (D-023).
 *
 * Two layers:
 * 1. By key: values under secret-looking keys are dropped; message content is hidden;
 *    phone/email fields are masked even when they are numbers.
 * 2. By pattern: every string is scanned for tokens, credentials, phone numbers, cards,
 *    Aadhaar, PAN and emails — wherever they appear (messages, URLs, error stacks).
 */

export const REDACTED = '[redacted]';
export const CONTENT_HIDDEN = '[content hidden]';

const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Keys whose values are secrets, matched after lower-casing and removing `-`/`_`. */
const SECRET_KEY_SUFFIXES = [
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'authorization',
  'cookie',
  'signature',
  'ciphertext',
  'privatekey',
  'credentials',
];
const SECRET_KEYS = new Set(['dsn', 'databaseurl', 'redisurl', 'connectionstring', 'setcookie']);

/** Keys that carry what customers wrote or what the AI said: never logged. */
const CONTENT_KEYS = new Set([
  'text',
  'caption',
  'body',
  'content',
  'messagetext',
  'prompt',
  'completion',
  'transcript',
]);

/** Keys holding personal identifiers: masked even when the value is a number. */
const PERSONAL_KEYS = new Set(['phone', 'phonenumber', 'phonee164', 'waid', 'msisdn', 'email']);

const isSecretKey = (key: string) => {
  const k = normalizeKey(key);
  return SECRET_KEYS.has(k) || SECRET_KEY_SUFFIXES.some((suffix) => k.endsWith(suffix));
};

const UUID_SPLIT = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const RULES: readonly [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
  // user:password@ inside any URL (database and Redis connection strings)
  [/([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]*):([^\s/@]+)@/gi, `$1$2:${REDACTED}@`],
  // Telegram bot tokens, also inside Bot API URLs (…/bot<token>/sendMessage)
  [/\d{5,16}:[A-Za-z0-9_-]{30,}/g, '[telegram-token]'],
  // Routing keys in webhook paths are secrets too (ARCHITECTURE §18.3)
  [/(\/webhooks\/(?:telegram|whatsapp\/t)\/)[A-Za-z0-9_-]+/g, '$1[key]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[api-key]'],
  [/\bEAA[A-Za-z0-9]{20,}/g, '[meta-token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]'],
  // emails: keep the first character and the domain
  [/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2'],
  // PAN (Indian tax ID)
  [/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[pan]'],
  // phone numbers, card numbers, Aadhaar: 10–19 digits, optionally split by spaces or dashes
  [
    /(?<![A-Za-z0-9])(\+?)\d(?:[ -]?\d){9,18}(?![A-Za-z0-9])/g,
    (match: string, plus: string) => {
      const digits = match.replace(/\D/g, '');
      // With an explicit "+" it's a phone number: keep the country code. Otherwise keep only
      // the last 4 digits, because Aadhaar and card numbers look the same.
      return plus ? `+${digits.slice(0, 2)}******${digits.slice(-4)}` : `******${digits.slice(-4)}`;
    },
  ],
];

function maskPlain(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement as string);
  }
  return out;
}

/** Masks secrets and personal data inside a string. UUIDs (our IDs) are left intact. */
export function maskString(text: string): string {
  if (text.length === 0) return text;
  return text
    .split(UUID_SPLIT)
    .map((part, i) => (i % 2 === 1 ? part : maskPlain(part)))
    .join('');
}

const MAX_DEPTH = 8;

function maskError(err: Error, depth: number, seen: WeakSet<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: err.name,
    message: maskString(err.message),
  };
  if (err.stack) out.stack = maskString(err.stack);
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') out.code = code;
  if (err.cause !== undefined) out.cause = maskValue(err.cause, depth + 1, seen);
  if (err instanceof AggregateError) {
    out.errors = err.errors.map((e: unknown) => maskValue(e, depth + 1, seen));
  }
  return out;
}

function maskValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return maskString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (value instanceof Error) return maskError(value, depth, seen);
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[binary ${value.byteLength} bytes]`;
  }
  if (Array.isArray(value)) return value.map((item) => maskValue(item, depth + 1, seen));
  if (value instanceof Map) {
    return maskValue(Object.fromEntries(value), depth + 1, seen);
  }
  if (value instanceof Set) return maskValue([...value], depth + 1, seen);

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    const normalized = normalizeKey(key);
    if (isSecretKey(key)) {
      out[key] = REDACTED;
    } else if (CONTENT_KEYS.has(normalized) && item !== null) {
      out[key] = CONTENT_HIDDEN;
    } else if (
      PERSONAL_KEYS.has(normalized) &&
      (typeof item === 'number' || typeof item === 'bigint')
    ) {
      out[key] = maskString(`+${item.toString()}`);
    } else {
      out[key] = maskValue(item, depth + 1, seen);
    }
  }
  return out;
}

/** Deep copy with secrets removed and personal data masked. Never throws. */
export function maskDeep<T>(value: T): unknown {
  try {
    return maskValue(value, 0, new WeakSet());
  } catch {
    return '[unloggable value]';
  }
}
