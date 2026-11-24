/**
 * For your server only (never ship this to a browser): signs a logged-in user's identity token
 * for Replyo with the bot's identity secret. A standard JWT (HS256), so any JWT library would do
 * the same; this one needs nothing but Web Crypto (Node 20+, Deno, Bun, edge runtimes).
 *
 *   import { signIdentityToken } from '@replyo/client/server';
 *   const token = await signIdentityToken({ id: user.id, email: user.email }, process.env.REPLYO_IDENTITY_SECRET);
 */

export interface IdentityClaims {
  /** Your own user ID. */
  id: string;
  /** Saved as the user's verified email. Only include what you have verified. */
  email?: string;
  /** E.164 (+919812345678). Saved as the user's verified phone. */
  phone?: string;
  name?: string;
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encodeJson = (value: object) => base64url(encoder.encode(JSON.stringify(value)));

export async function signIdentityToken(
  user: IdentityClaims,
  secret: string,
  options: { expiresInSeconds?: number } = {},
): Promise<string> {
  if (!secret.startsWith('idsec_')) {
    throw new Error('Replyo: that is not an identity secret (they start with idsec_).');
  }
  const expiresIn = Math.min(options.expiresInSeconds ?? 600, 3_600);
  const now = Math.floor(Date.now() / 1000);
  const head = encodeJson({ alg: 'HS256', typ: 'JWT' });
  const body = encodeJson({
    sub: user.id,
    ...(user.email ? { email: user.email } : {}),
    ...(user.phone ? { phone: user.phone } : {}),
    ...(user.name ? { name: user.name } : {}),
    iat: now,
    exp: now + expiresIn,
  });
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}
