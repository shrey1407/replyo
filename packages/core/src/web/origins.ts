/**
 * Where a bot's web chat may run (ARCHITECTURE §18.10, D-047): a list of origins such as
 * `https://shop.example`, or `https://*.shop.example` for every subdomain. The list does two
 * jobs: browsers may only use the bot's publishable key from these origins (the `Origin`
 * header), and the bubble's iframe may only be shown inside them (`frame-ancestors`). Origins
 * end up in a Content-Security-Policy header, so they're checked strictly: the database refuses
 * anything else too (migration 0011).
 */

/** The same rule as the database's web_origins_valid(). */
export const ORIGIN_PATTERN =
  /^https?:\/\/(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;
export const MAX_ALLOWED_ORIGINS = 20;

/**
 * "HTTPS://Shop.Example/" → "https://shop.example". Undefined for anything that isn't a bare
 * http(s) origin: paths, queries, credentials, IP-less oddities.
 */
export function normalizeOrigin(input: string): string | undefined {
  const trimmed = input.trim();
  // Scheme and host, with nothing after but an optional "/": no path, query or credentials.
  if (!/^https?:\/\/[^/?#@\s]+\/?$/i.test(trimmed)) return undefined;
  const wildcard = /^https?:\/\/\*\./i.test(trimmed);
  let url: URL;
  try {
    url = new URL(wildcard ? trimmed.replace('*.', '') : trimmed);
  } catch {
    return undefined;
  }
  // The URL parser lower-cases the host, turns international names into punycode and drops
  // default ports (https://shop.example:443 is https://shop.example).
  const origin = `${url.protocol}//${wildcard ? '*.' : ''}${url.host}`;
  return ORIGIN_PATTERN.test(origin) ? origin : undefined;
}

function split(origin: string) {
  const match = /^(https?):\/\/(\*\.)?([^:]+)(?::(\d+))?$/.exec(origin);
  if (!match) return undefined;
  const [, scheme, star, host, port] = match;
  return {
    scheme: scheme!,
    wildcard: star !== undefined,
    host: host!,
    port: port ?? (scheme === 'https' ? '443' : '80'),
  };
}

/** Is a browser's `Origin` header one of the allowed origins? */
export function originAllowed(origin: string, allowed: readonly string[]): boolean {
  const visitor = split(origin.toLowerCase());
  if (!visitor || visitor.wildcard) return false;
  return allowed.some((entry) => {
    const rule = split(entry);
    if (!rule || rule.scheme !== visitor.scheme || rule.port !== visitor.port) return false;
    // Like CSP: *.shop.example covers a.shop.example and a.b.shop.example, not shop.example.
    return rule.wildcard ? visitor.host.endsWith(`.${rule.host}`) : visitor.host === rule.host;
  });
}

/** The value of `frame-ancestors` for a bot's bubble: its allowed origins, or nowhere. */
export function frameAncestors(allowed: readonly string[]): string {
  const valid = allowed.filter((origin) => ORIGIN_PATTERN.test(origin));
  return valid.length > 0 ? valid.join(' ') : "'none'";
}
