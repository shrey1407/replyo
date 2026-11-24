import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { clientIp } from '../src/dashboard/access.js';

const request = (remoteAddress: string, forwardedFor?: string) =>
  ({
    socket: { remoteAddress },
    get: (name: string) => (name.toLowerCase() === 'x-forwarded-for' ? forwardedFor : undefined),
  }) as unknown as Request;

describe('the client address used for rate limits', () => {
  it('is the connection itself when no proxy is trusted', () => {
    expect(clientIp(request('203.0.113.9', '1.2.3.4'), 0)).toBe('203.0.113.9');
  });

  it('is the entry the trusted proxy appended, whatever the client claimed before it', () => {
    // A client sent "X-Forwarded-For: 1.2.3.4" to dodge its limit; nginx appended the truth.
    expect(clientIp(request('172.18.0.5', '1.2.3.4, 198.51.100.7'), 1)).toBe('198.51.100.7');
    expect(clientIp(request('10.0.0.2', '1.2.3.4, 198.51.100.7, 10.0.0.9'), 2)).toBe(
      '198.51.100.7',
    );
  });

  it('falls back to the connection when the header is shorter than the proxies', () => {
    expect(clientIp(request('172.18.0.5'), 1)).toBe('172.18.0.5');
  });
});
