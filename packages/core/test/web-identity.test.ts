/**
 * Who someone is on the web (D-062, T-33, EC-P02, EC-P04) and where a bot's chat may run
 * (D-047, T-34): identity tokens and allowed origins, as pure logic.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { webChat } from '../src/index.js';

const { frameAncestors, normalizeOrigin, originAllowed, signIdentityToken, verifyIdentityToken } =
  webChat;

// Built at runtime, so no secret-shaped literal sits in the repository.
const SECRET = ['idsec', 'test'.repeat(8)].join('_');
const OTHER_SECRET = ['idsec', 'other'.repeat(7)].join('_');
const audience = ['bot-id-1', 'demo-store'];
const now = Date.parse('2026-11-24T10:00:00Z');

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function forge(header: object, claims: object, secret = SECRET) {
  const signed = `${b64(header)}.${b64(claims)}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}
const seconds = (ms: number) => Math.floor(ms / 1000);

describe('identity tokens', () => {
  it("accepts a token the owner's server signed, with its verified email and phone", () => {
    const token = signIdentityToken(
      { sub: 'user-42', email: ' Asha@Example.COM ', phone: '+91 98123 45678', name: 'Asha' },
      SECRET,
      { nowMs: now },
    );
    expect(verifyIdentityToken(token, [SECRET], { audience, nowMs: now })).toEqual({
      ok: true,
      user: { id: 'user-42', email: 'asha@example.com', phone: '+919812345678', name: 'Asha' },
    });
  });

  it('turns away a forged signature, and a token for another bot (EC-P02, EC-P04)', () => {
    const forged = signIdentityToken({ sub: 'user-42' }, OTHER_SECRET, { nowMs: now });
    expect(verifyIdentityToken(forged, [SECRET], { audience, nowMs: now })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    // Editing the claims breaks the signature: you can't become someone else.
    const real = signIdentityToken({ sub: 'user-42' }, SECRET, { nowMs: now });
    const [head, , signature] = real.split('.');
    const edited = `${head}.${b64({ sub: 'user-1', exp: seconds(now) + 300 })}.${signature}`;
    expect(verifyIdentityToken(edited, [SECRET], { audience, nowMs: now }).ok).toBe(false);
    const elsewhere = signIdentityToken({ sub: 'user-42', aud: 'another-bot' }, SECRET, {
      nowMs: now,
    });
    expect(verifyIdentityToken(elsewhere, [SECRET], { audience, nowMs: now })).toEqual({
      ok: false,
      reason: 'wrong_audience',
    });
  });

  it('refuses expired tokens, tokens from the future, and tokens that live too long', () => {
    const expired = signIdentityToken({ sub: 'u' }, SECRET, { nowMs: now - 3_600_000 });
    expect(verifyIdentityToken(expired, [SECRET], { audience, nowMs: now })).toMatchObject({
      reason: 'expired',
    });
    const early = forge(
      { alg: 'HS256' },
      { sub: 'u', iat: seconds(now) + 600, exp: seconds(now) + 900 },
    );
    expect(verifyIdentityToken(early, [SECRET], { audience, nowMs: now })).toMatchObject({
      reason: 'not_yet_valid',
    });
    const forever = signIdentityToken({ sub: 'u' }, SECRET, {
      nowMs: now,
      expiresInSeconds: 30 * 86_400,
    });
    expect(verifyIdentityToken(forever, [SECRET], { audience, nowMs: now })).toMatchObject({
      reason: 'too_long_lived',
    });
    // A minute of clock difference between servers is fine.
    const justExpired = signIdentityToken({ sub: 'u' }, SECRET, {
      nowMs: now - 630_000,
    });
    expect(verifyIdentityToken(justExpired, [SECRET], { audience, nowMs: now }).ok).toBe(true);
  });

  it('chooses the algorithm itself: "none" and other algorithms are refused', () => {
    const claims = { sub: 'u', exp: seconds(now) + 300 };
    const unsigned = `${b64({ alg: 'none' })}.${b64(claims)}.`;
    expect(verifyIdentityToken(unsigned, [SECRET], { audience, nowMs: now }).ok).toBe(false);
    for (const alg of ['none', 'HS512', 'RS256', 'hs256']) {
      expect(
        verifyIdentityToken(forge({ alg }, claims), [SECRET], { audience, nowMs: now }),
      ).toMatchObject({ ok: false, reason: 'unsupported_algorithm' });
    }
  });

  it('works with the previous secret during a rotation, and with none it can never pass', () => {
    const token = signIdentityToken({ sub: 'u' }, OTHER_SECRET, { nowMs: now });
    expect(verifyIdentityToken(token, [SECRET, OTHER_SECRET], { audience, nowMs: now }).ok).toBe(
      true,
    );
    expect(verifyIdentityToken(token, [], { audience, nowMs: now })).toEqual({
      ok: false,
      reason: 'no_identity_secret',
    });
  });

  it('refuses malformed tokens and bad claims without throwing', () => {
    const exp = seconds(now) + 300;
    for (const token of [
      '',
      'abc',
      'a.b.c',
      `${b64({ alg: 'HS256' })}.not-json.${'x'.repeat(43)}`,
      'x'.repeat(5_000),
    ]) {
      expect(verifyIdentityToken(token, [SECRET], { audience, nowMs: now }).ok).toBe(false);
    }
    for (const claims of [
      { exp },
      { sub: '', exp },
      { sub: 'has space', exp },
      { sub: 'u' },
      { sub: 'u', exp: 'soon' },
      { sub: 'u', exp, email: 'not-an-email' },
      { sub: 'u', exp, phone: '12345' },
    ]) {
      expect(
        verifyIdentityToken(forge({ alg: 'HS256', typ: 'JWT' }, claims), [SECRET], {
          audience,
          nowMs: now,
        }),
      ).toMatchObject({ ok: false });
    }
  });
});

describe('the kit and the server agree', () => {
  it("accepts a token from @replyo/client's signIdentityToken (what developers' servers use)", async () => {
    const { signIdentityToken: signWithWebCrypto } = await import('../../client/src/server.js');
    const token = await signWithWebCrypto({ id: 'user-9', email: 'Neha@Example.com' }, SECRET);
    expect(verifyIdentityToken(token, [SECRET], { audience })).toEqual({
      ok: true,
      user: { id: 'user-9', email: 'neha@example.com' },
    });
    await expect(signWithWebCrypto({ id: 'u' }, 'not-a-secret')).rejects.toThrow(/idsec_/);
  });
});

describe('allowed origins', () => {
  it('normalises what owners type into bare origins', () => {
    expect(normalizeOrigin('HTTPS://Shop.Example/')).toBe('https://shop.example');
    expect(normalizeOrigin('https://shop.example:443')).toBe('https://shop.example');
    expect(normalizeOrigin('http://localhost:3100')).toBe('http://localhost:3100');
    expect(normalizeOrigin('https://*.shop.example')).toBe('https://*.shop.example');
    expect(normalizeOrigin('https://dukaan.भारत')).toBe('https://dukaan.xn--h2brj9c');
  });

  it('refuses anything that would not be a plain origin in a CSP header', () => {
    for (const bad of [
      'shop.example',
      'ftp://shop.example',
      'https://shop.example/path',
      'https://shop.example?x=1',
      'https://user:pw@shop.example',
      "https://shop.example; script-src 'unsafe-inline'",
      'https://shop example.com',
      'https://*',
      'javascript:alert(1)',
    ]) {
      expect(normalizeOrigin(bad)).toBeUndefined();
    }
  });

  it('matches origins exactly, and wildcards like CSP does', () => {
    const allowed = ['https://shop.example', 'https://*.brand.example', 'http://localhost:3100'];
    expect(originAllowed('https://shop.example', allowed)).toBe(true);
    expect(originAllowed('https://a.brand.example', allowed)).toBe(true);
    expect(originAllowed('https://a.b.brand.example', allowed)).toBe(true);
    expect(originAllowed('http://localhost:3100', allowed)).toBe(true);
    for (const origin of [
      'https://brand.example',
      'http://shop.example',
      'https://shop.example:8443',
      'https://evil-shop.example',
      'https://shop.example.evil.example',
      'https://evilbrand.example',
      'http://localhost:3000',
      'null',
    ]) {
      expect(originAllowed(origin, allowed)).toBe(false);
    }
  });

  it("lets the bubble be framed only by the bot's own sites (EC-P01)", () => {
    expect(frameAncestors(['https://shop.example', 'https://*.shop.example'])).toBe(
      'https://shop.example https://*.shop.example',
    );
    expect(frameAncestors([])).toBe("'none'");
    expect(frameAncestors(['https://shop.example; img-src *'])).toBe("'none'");
  });
});
