import { promises as dns } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';

/**
 * Fetching owners' websites without letting them reach anything else (SSRF, T-07,
 * EC-E01 – EC-E05): only public addresses, only web ports, every redirect checked again, and
 * the connection pinned to the address that was checked, so DNS can't change its answer
 * between the check and the connection (DNS rebinding, EC-E03).
 */

export type FetchRefusal =
  | 'bad_url'
  | 'blocked_address'
  | 'blocked_port'
  | 'too_many_redirects'
  | 'too_large'
  | 'timeout'
  | 'http_status'
  | 'network';

export class FetchRefusedError extends Error {
  constructor(
    readonly reason: FetchRefusal,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FetchRefusedError';
  }
}

export interface SafeResponse {
  /** The final URL, after redirects. */
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  accept?: string;
  /** Extra request headers (a business's own order API needs its signature, Phase 5). */
  headers?: Record<string, string>;
  /** Also stops the request, e.g. at a tool's time limit. */
  signal?: AbortSignal;
}

export type SafeFetcher = (url: string, options: SafeFetchOptions) => Promise<SafeResponse>;

export interface SafeFetcherConfig {
  /** Tests only: let these addresses through (a local test server). */
  allowAddress?: (address: string) => boolean;
  /** Tests only: ports besides 80 and 443. */
  allowPorts?: number[];
  /** Tests only: a stand-in for DNS. */
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  userAgent?: string;
}

// Addresses that are never the public internet (RFC 6890 and friends).
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** "::ffff:127.0.0.1" or "::ffff:7f00:1" → "127.0.0.1" (IPv4 hiding in IPv6). */
function mappedIpv4(address: string): string | undefined {
  const match = /^::ffff:(?:0:)?(.+)$/i.exec(address);
  if (!match) return undefined;
  const tail = match[1]!;
  if (isIP(tail) === 4) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!hex) return undefined;
  const high = parseInt(hex[1]!, 16);
  const low = parseInt(hex[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) {
    const v4 = mappedIpv4(address);
    if (v4) return !blocked.check(v4, 'ipv4');
    return !blocked.check(address, 'ipv6');
  }
  return false;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function createSafeFetcher(config: SafeFetcherConfig = {}): SafeFetcher {
  const allowed = (address: string) =>
    isPublicAddress(address) || (config.allowAddress?.(address) ?? false);
  const ports = new Set([80, 443, ...(config.allowPorts ?? [])]);
  const resolve =
    config.resolve ?? ((hostname: string) => dns.lookup(hostname, { all: true, verbatim: true }));
  const userAgent = config.userAgent ?? 'ReplyoBot/1.0 (+https://github.com/replyo)';

  /** Checks a URL and returns the address to connect to. */
  async function vet(raw: string): Promise<{ url: URL; address: string; family: number }> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new FetchRefusedError('bad_url', 'That is not a valid web address.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new FetchRefusedError('bad_url', 'Only http and https addresses can be read.');
    }
    if (url.username || url.password) {
      throw new FetchRefusedError('bad_url', 'Web addresses with a password are not allowed.');
    }
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    if (!ports.has(port)) {
      throw new FetchRefusedError('blocked_port', 'Only ports 80 and 443 can be read.');
    }
    // The URL parser has already normalised IP tricks ("2130706433", "0x7f.1") to dotted form.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: { address: string; family: number }[];
    if (isIP(host)) {
      addresses = [{ address: host, family: isIP(host) }];
    } else {
      try {
        addresses = await resolve(host);
      } catch {
        // One message for every address we won't or can't reach: naming the reason would let
        // anyone map which internal hostnames exist (the reason code stays for logs and tests).
        throw new FetchRefusedError('network', "We couldn't reach that address.");
      }
    }
    // Every address must be public: a name that points anywhere private is refused outright.
    if (addresses.length === 0 || !addresses.every((a) => allowed(a.address))) {
      throw new FetchRefusedError('blocked_address', "We couldn't reach that address.");
    }
    return { url, address: addresses[0]!.address, family: addresses[0]!.family };
  }

  function request(
    target: { url: URL; address: string; family: number },
    options: SafeFetchOptions,
    signal: AbortSignal,
  ): Promise<SafeResponse | { redirect: string }> {
    return new Promise((resolvePromise, reject) => {
      const client = target.url.protocol === 'https:' ? https : http;
      const req = client.request(
        target.url,
        {
          method: 'GET',
          signal,
          headers: {
            'user-agent': userAgent,
            accept: options.accept ?? 'text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.1',
            'accept-encoding': 'gzip, deflate, br',
            ...options.headers,
          },
          // Pinned: connect to exactly the address that was checked.
          lookup: (_hostname, lookupOptions, callback) => {
            if ((lookupOptions as { all?: boolean }).all) {
              (callback as (err: null, all: { address: string; family: number }[]) => void)(null, [
                { address: target.address, family: target.family },
              ]);
            } else {
              (callback as (err: null, address: string, family: number) => void)(
                null,
                target.address,
                target.family,
              );
            }
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (REDIRECTS.has(status) && res.headers.location) {
            res.resume();
            // This runs in an event callback, outside the promise: anything thrown here would be
            // an uncaught exception that ends the process. A site's own bad redirect is its
            // problem, so it is a refusal, never a crash.
            let next: string;
            try {
              next = new URL(res.headers.location, target.url).toString();
            } catch {
              reject(new FetchRefusedError('bad_url', 'The site redirected to a broken address.'));
              return;
            }
            resolvePromise({ redirect: next });
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            reject(new FetchRefusedError('http_status', `The site answered ${status}.`, status));
            return;
          }
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > options.maxBytes) {
            res.destroy();
            reject(new FetchRefusedError('too_large', 'The page is too large.'));
            return;
          }
          let stream: Readable = res;
          const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
          if (encoding === 'gzip') stream = res.pipe(createGunzip());
          else if (encoding === 'deflate') stream = res.pipe(createInflate());
          else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());
          const parts: Buffer[] = [];
          let size = 0;
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            // Counted after decompression: a small zip bomb still stops here.
            if (size > options.maxBytes) {
              res.destroy();
              stream.destroy();
              reject(new FetchRefusedError('too_large', 'The page is too large.'));
              return;
            }
            parts.push(chunk);
          });
          stream.on('end', () =>
            resolvePromise({
              url: target.url.toString(),
              status,
              contentType: String(res.headers['content-type'] ?? ''),
              body: Buffer.concat(parts),
            }),
          );
          stream.on('error', () =>
            reject(new FetchRefusedError('network', 'The page could not be read.')),
          );
        },
      );
      req.on('error', (err: Error & { name?: string }) => {
        if (err.name === 'AbortError') {
          reject(new FetchRefusedError('timeout', 'The site took too long to answer.'));
        } else {
          reject(new FetchRefusedError('network', 'Could not connect to the site.'));
        }
      });
      req.end();
    });
  }

  return async (raw, options) => {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let next = raw;
    for (let hop = 0; hop <= (options.maxRedirects ?? 5); hop += 1) {
      const target = await vet(next); // every hop is checked again (EC-E02)
      const result = await request(target, options, signal);
      if ('redirect' in result) {
        next = result.redirect;
        continue;
      }
      return result;
    }
    throw new FetchRefusedError('too_many_redirects', 'The site redirects too many times.');
  };
}
