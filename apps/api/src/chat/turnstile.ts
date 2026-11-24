/**
 * The bot check (D-065, T-36): Cloudflare Turnstile, asked for only while a bot is under
 * attack. The browser solves a challenge and gets a token; we confirm it with Cloudflare. No IP
 * address is sent along (Cloudflare doesn't need it), and any failure counts as "not passed".
 */

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type TurnstileVerifier = (token: string) => Promise<boolean>;

export function createTurnstileVerifier(options: {
  secretKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}): TurnstileVerifier {
  const fetchFn = options.fetch ?? globalThis.fetch;
  return async (token) => {
    // Cloudflare's tokens are at most 2,048 characters.
    if (typeof token !== 'string' || token.length === 0 || token.length > 2_048) return false;
    try {
      const response = await fetchFn(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret: options.secretKey, response: token }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      });
      if (!response.ok) return false;
      const result = (await response.json()) as { success?: unknown };
      return result.success === true;
    } catch {
      return false;
    }
  };
}
