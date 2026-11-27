/**
 * Fetching websites safely (SSRF, T-07, EC-E01 – EC-E05) and crawling them (EC-E06, EC-E07).
 * A local server plays the website; by default it's refused (127.0.0.1 isn't public), and tests
 * that exercise the fetching itself let only that one address through.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  crawlSite,
  createSafeFetcher,
  DEFAULT_CRAWL_LIMITS,
  FetchRefusedError,
  isPublicAddress,
} from '../src/index.js';

let server: Server;
let base: string;
let port: number;
const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();

beforeAll(async () => {
  server = createServer((req, res) => {
    const route = routes.get(req.url ?? '/');
    if (route) route(req, res);
    else res.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const page =
  (body: string, type = 'text/html') =>
  (_req: IncomingMessage, res: ServerResponse) =>
    res.writeHead(200, { 'content-type': type }).end(body);

/** Lets exactly the local test server through, on its port. */
const testFetcher = () =>
  createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] });
const options = { maxBytes: 64 * 1024, timeoutMs: 2_000 };

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (err: unknown) => err as FetchRefusedError,
  );

describe('which addresses count as public', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.5.4',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ])('%s is private', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111'])('%s is public', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe('the safe fetcher refuses (EC-E01 – EC-E04)', () => {
  // Created inside each test: the server's port is only known once it's listening.
  const strict = () => createSafeFetcher({ allowPorts: [port] });

  it.each([
    ['localhost by IP', () => `${base}/`],
    ['an IP written as one number', () => `http://2130706433:${port}/`],
    ['an IPv6-mapped loopback', () => `http://[::ffff:127.0.0.1]:${port}/`],
    ['cloud metadata', () => 'http://169.254.169.254/latest/meta-data/'],
    ['a private network', () => 'http://10.0.0.5/'],
  ])('%s', async (_case, url) => {
    expect((await refusal(strict()(url(), options)))?.reason).toBe('blocked_address');
  });

  it('a name that resolves to a private address, even next to a public one (DNS rebinding, EC-E03)', async () => {
    const rebinding = createSafeFetcher({
      resolve: () =>
        Promise.resolve([
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]),
    });
    expect((await refusal(rebinding('http://rebind.test/', options)))?.reason).toBe(
      'blocked_address',
    );
  });

  it('a redirect from an allowed site to a private address (EC-E02)', async () => {
    routes.set('/jump', (_req, res) =>
      res.writeHead(302, { location: 'http://169.254.169.254/latest/' }).end(),
    );
    expect((await refusal(testFetcher()(`${base}/jump`, options)))?.reason).toBe('blocked_address');
  });

  it('other schemes, passwords in the address, and other ports', async () => {
    expect((await refusal(strict()('file:///etc/passwd', options)))?.reason).toBe('bad_url');
    expect((await refusal(strict()('ftp://example.com/', options)))?.reason).toBe('bad_url');
    expect((await refusal(strict()('http://user:pw@example.com/', options)))?.reason).toBe(
      'bad_url',
    );
    expect((await refusal(strict()('http://example.com:22/', options)))?.reason).toBe(
      'blocked_port',
    );
  });
});

describe('the safe fetcher, on an allowed site', () => {
  it('reads a page, following redirects', async () => {
    routes.set('/old', (_req, res) => res.writeHead(301, { location: '/new' }).end());
    routes.set('/new', page('<p>moved here</p>'));
    const res = await testFetcher()(`${base}/old`, options);
    expect(res).toMatchObject({ url: `${base}/new`, status: 200 });
    expect(res.body.toString()).toBe('<p>moved here</p>');
  });

  it('a redirect to a broken address is a refusal, not a crash of the process', async () => {
    routes.set('/broken', (_req, res) => res.writeHead(302, { location: 'http://[' }).end());
    expect((await refusal(testFetcher()(`${base}/broken`, options)))?.reason).toBe('bad_url');
  });

  it('stops at a redirect loop', async () => {
    routes.set('/loop', (_req, res) => res.writeHead(302, { location: '/loop' }).end());
    expect((await refusal(testFetcher()(`${base}/loop`, options)))?.reason).toBe(
      'too_many_redirects',
    );
  });

  it('stops a huge page, and a small compressed one that unpacks huge (EC-E05)', async () => {
    routes.set('/huge', page('x'.repeat(200 * 1024)));
    expect((await refusal(testFetcher()(`${base}/huge`, options)))?.reason).toBe('too_large');
    const bomb = gzipSync(Buffer.alloc(5 * 1024 * 1024));
    routes.set('/bomb', (_req, res) =>
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(bomb),
    );
    expect(bomb.length).toBeLessThan(options.maxBytes);
    expect((await refusal(testFetcher()(`${base}/bomb`, options)))?.reason).toBe('too_large');
  });

  it('gives up on a site that never answers', async () => {
    routes.set('/slow', () => undefined);
    const err = await refusal(testFetcher()(`${base}/slow`, { ...options, timeoutMs: 300 }));
    expect(err?.reason).toBe('timeout');
  });
});

describe('crawling a site', () => {
  const article = (title: string, words: string, links = '') =>
    page(
      `<html><head><title>${title}</title></head><body>${links}<article><h1>${title}</h1><p>${words} ${'More details about this topic for our customers. '.repeat(4)}</p></article></body></html>`,
    );

  it('reads the start page and its same-site links, respecting robots.txt and the page limit', async () => {
    routes.set('/robots.txt', page('User-agent: *\nDisallow: /admin', 'text/plain'));
    routes.set(
      '/',
      article(
        'Home',
        'Welcome to the shop.',
        '<a href="/about">About</a><a href="/admin">Admin</a><a href="https://elsewhere.example/">Out</a><a href="/app">App</a>',
      ),
    );
    routes.set('/about', article('About', 'We make kurtas in Jaipur.', '<a href="/team">Team</a>'));
    routes.set('/team', article('Team', 'Ten tailors.', '<a href="/deeper">Deeper</a>'));
    routes.set('/deeper', article('Deeper', 'Too deep to reach.'));
    routes.set('/admin', article('Admin', 'Secret.'));
    // Built with JavaScript only: nothing to read (EC-E06).
    routes.set(
      '/app',
      page('<html><body><div id="root"></div><script src="/app.js"></script></body></html>'),
    );

    const result = await crawlSite(`${base}/`, testFetcher(), DEFAULT_CRAWL_LIMITS);
    expect(result.pages.map((p) => new URL(p.url).pathname).sort()).toEqual([
      '/',
      '/about',
      '/team',
    ]);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { url: `${base}/admin`, reason: 'disallowed by robots.txt' },
        { url: `${base}/app`, reason: 'no text in the page (it may need JavaScript)' },
      ]),
    );
    expect(result.pages.find((p) => p.url.endsWith('/about'))?.sections[0]?.text).toContain(
      'Jaipur',
    );

    const capped = await crawlSite(`${base}/`, testFetcher(), {
      ...DEFAULT_CRAWL_LIMITS,
      maxPages: 2,
    });
    expect(capped.pages).toHaveLength(2);
  });

  it('prefers the sitemap', async () => {
    routes.set(
      '/sitemap.xml',
      page(
        `<?xml version="1.0"?><urlset><url><loc>${base}/deeper</loc></url></urlset>`,
        'application/xml',
      ),
    );
    const result = await crawlSite(`${base}/`, testFetcher(), {
      ...DEFAULT_CRAWL_LIMITS,
      maxDepth: 0,
    });
    expect(result.pages.map((p) => new URL(p.url).pathname)).toContain('/deeper');
    routes.delete('/sitemap.xml');
  });

  it('reads a site built to freeze the worker in moments: patterns that backtrack, endless links', async () => {
    // Each of these took the old regular expressions from seconds to most of an hour.
    routes.set(
      '/robots.txt',
      page(`User-agent: *\nDisallow:${' '.repeat(400_000)}/blocked\r/x`, 'text/plain'),
    );
    routes.set(
      '/sitemap.xml',
      page(
        `<urlset><url><loc>${base}/about</loc></url><url><loc>x${' '.repeat(1_500_000)}y</urlset>`,
        'application/xml',
      ),
    );
    const blocked = Array.from({ length: 3_000 }, (_, i) => `<a href="/blocked/${i}">.</a>`);
    routes.set(
      '/',
      article('Home', 'Welcome.', `<a href="/a${'/'.repeat(200_000)}b">Odd</a>${blocked.join('')}`),
    );
    const started = Date.now();
    const result = await crawlSite(`${base}/`, testFetcher(), DEFAULT_CRAWL_LIMITS);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(['/', '/about']);
    // Only so many addresses are kept: 3,000 links don't make 3,000 entries.
    const refused = result.skipped.filter((s) => s.reason === 'disallowed by robots.txt');
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(1_000);
    for (const path of ['/robots.txt', '/sitemap.xml', '/']) routes.delete(path);
  });

  it("fails clearly when the site itself can't be read", async () => {
    const strict = createSafeFetcher({ allowPorts: [port] });
    await expect(crawlSite(`${base}/`, strict)).rejects.toBeInstanceOf(FetchRefusedError);
  });
});
