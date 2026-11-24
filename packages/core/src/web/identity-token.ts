import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Identity tokens for logged-in web users (D-062, ARCHITECTURE §18.10, T-33).
 *
 * The owner's server signs who its user is with the bot's identity secret, and the browser only
 * carries the result. The format is a standard JWT with HS256, so any language's JWT library
 * makes one:
 *
 *   jwt.sign({ sub: user.id, email: user.email, exp: now + 600 }, identitySecret)
 *
 * Only HS256 is accepted (never `none`, never another algorithm chosen by the token), the
 * signature is compared in constant time, and a token must expire within an hour.
 */

export interface VerifiedWebUser {
  /** The owner's own user ID: the contact becomes `user:<id>`. */
  id: string;
  /** Lower-case. Saved as verified (contract 1 in docs/TRACKS.md). */
  email?: string;
  /** E.164. Saved as verified. */
  phone?: string;
  name?: string;
}

export type IdentityTokenProblem =
  | 'malformed'
  | 'unsupported_algorithm'
  | 'bad_signature'
  | 'expired'
  | 'not_yet_valid'
  | 'too_long_lived'
  | 'wrong_audience'
  | 'bad_claims'
  | 'no_identity_secret';

export type IdentityTokenResult =
  { ok: true; user: VerifiedWebUser } | { ok: false; reason: IdentityTokenProblem };

export const IDENTITY_TOKEN_LIMITS = {
  maxLength: 4_096,
  /** Clocks differ a little between servers. */
  clockSkewSeconds: 60,
  /** "An expiry of a few minutes" (ARCHITECTURE §18.10): anything longer is refused. */
  maxLifetimeSeconds: 3_600,
} as const;

const USER_ID = /^[^\s\p{Cc}]{1,128}$/u;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{1,63}$/;
const E164 = /^\+[1-9]\d{6,14}$/;

function decodeJson(part: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return undefined;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sign = (input: string, secret: string) =>
  createHmac('sha256', secret).update(input, 'utf8').digest();

/**
 * Checks a token against the bot's live identity secrets (the current one and, during a
 * rotation, the previous one). `audience`: the bot's ID and handle; a token may name one.
 */
export function verifyIdentityToken(
  token: string,
  secrets: readonly string[],
  options: { audience: readonly string[]; nowMs?: number },
): IdentityTokenResult {
  const fail = (reason: IdentityTokenProblem): IdentityTokenResult => ({ ok: false, reason });
  if (secrets.length === 0) return fail('no_identity_secret');
  if (typeof token !== 'string' || token.length > IDENTITY_TOKEN_LIMITS.maxLength) {
    return fail('malformed');
  }
  const parts = token.split('.');
  if (parts.length !== 3) return fail('malformed');
  const [head, body, signature] = parts as [string, string, string];
  const header = decodeJson(head);
  const claims = decodeJson(body);
  if (!isObject(header) || !isObject(claims) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
    return fail('malformed');
  }
  // The algorithm is ours to choose, not the token's ("alg": "none" attacks).
  if (header.alg !== 'HS256' || (header.typ !== undefined && header.typ !== 'JWT')) {
    return fail('unsupported_algorithm');
  }
  const presented = Buffer.from(signature, 'base64url');
  const signed = `${head}.${body}`;
  const valid = secrets.some((secret) => {
    const expected = sign(signed, secret);
    return expected.length === presented.length && timingSafeEqual(expected, presented);
  });
  if (!valid) return fail('bad_signature');

  const now = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const skew = IDENTITY_TOKEN_LIMITS.clockSkewSeconds;
  const { exp, iat, nbf, aud, sub, email, phone, name } = claims;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return fail('bad_claims');
  if (exp + skew < now) return fail('expired');
  if (exp - now > IDENTITY_TOKEN_LIMITS.maxLifetimeSeconds + skew) return fail('too_long_lived');
  if (
    (nbf !== undefined && (typeof nbf !== 'number' || nbf - skew > now)) ||
    (iat !== undefined && (typeof iat !== 'number' || iat - skew > now))
  ) {
    return fail('not_yet_valid');
  }
  if (aud !== undefined) {
    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.some((a) => typeof a === 'string' && options.audience.includes(a))) {
      return fail('wrong_audience');
    }
  }

  const user = webUserFrom({ id: sub, email, phone, name });
  return user ? { ok: true, user } : fail('bad_claims');
}

/**
 * Who a user is, from details the owner's server vouched for: an identity token's claims, or a
 * server-to-server call made with a secret key. Undefined when anything is malformed.
 */
export function webUserFrom(input: {
  id: unknown;
  email?: unknown;
  phone?: unknown;
  name?: unknown;
}): VerifiedWebUser | undefined {
  const { id: rawId, email, phone, name } = input;
  const id =
    typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : undefined;
  if (!id || !USER_ID.test(id)) return undefined;
  const user: VerifiedWebUser = { id };
  if (email !== undefined && email !== null) {
    if (typeof email !== 'string' || !EMAIL.test(email.trim())) return undefined;
    user.email = email.trim().toLowerCase();
  }
  if (phone !== undefined && phone !== null) {
    const compact = typeof phone === 'string' ? phone.replace(/[\s()-]/g, '') : '';
    if (!E164.test(compact)) return undefined;
    user.phone = compact;
  }
  if (typeof name === 'string' && name.trim()) user.name = name.trim().slice(0, 200);
  return user;
}

/**
 * Makes an identity token, as the owner's server would (tests, the example shop, the CLI's
 * docs). Never call this in a browser: the secret must stay on the server.
 */
export function signIdentityToken(
  claims: { sub: string; email?: string; phone?: string; name?: string; aud?: string },
  secret: string,
  options: { expiresInSeconds?: number; nowMs?: number } = {},
): string {
  const now = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode({ ...claims, iat: now, exp: now + (options.expiresInSeconds ?? 600) });
  return `${head}.${body}.${sign(`${head}.${body}`, secret).toString('base64url')}`;
}
