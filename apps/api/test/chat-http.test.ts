/** The visitor's IP for the abuse limits (D-065): what a proxy chain can and can't fake. */
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { clientIp } from '../src/chat/http.js';

const request = (socket: string, forwardedFor?: string) =>
  ({
    socket: { remoteAddress: socket },
    get: (name: string) => (name.toLowerCase() === 'x-forwarded-for' ? forwardedFor : undefined),
  }) as unknown as Request;

describe('clientIp', () => {
  it('uses the connection itself when nothing stands in front of the api', () => {
    expect(clientIp(request('203.0.113.9', '198.51.100.1'), 0)).toBe('203.0.113.9');
  });

  it('trusts only the entries our own proxies added', () => {
    // The visitor sent a fake header; our load balancer appended the real address.
    expect(clientIp(request('10.0.0.2', '6.6.6.6, 203.0.113.9'), 1)).toBe('203.0.113.9');
    // A CDN in front of the load balancer: two hops back.
    expect(clientIp(request('10.0.0.2', '6.6.6.6, 203.0.113.9, 172.16.0.5'), 2)).toBe(
      '203.0.113.9',
    );
  });

  it('falls back to the farthest address known when the chain is shorter than expected', () => {
    expect(clientIp(request('10.0.0.2'), 1)).toBe('10.0.0.2');
    expect(clientIp(request('10.0.0.2', '203.0.113.9'), 3)).toBe('203.0.113.9');
  });
});
