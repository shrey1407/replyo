/**
 * The pieces of the weekly re-read that need no database: the crawl keeps what each failed page
 * answered (a 404 is news, a time-out isn't), and the owners' email says which bot, which site
 * and which pages, with a link when there is one.
 */
import { describe, expect, it } from 'vitest';
import {
  crawlSite,
  FetchRefusedError,
  isGoneStatus,
  pageFingerprint,
  pagePath,
  pagesGoneMessage,
  type SafeFetcher,
} from '../src/index.js';

const html = (title: string, text: string, links: string[] = []) =>
  Buffer.from(
    `<html><head><title>${title}</title></head><body>${links
      .map((href) => `<a href="${href}">${href}</a>`)
      .join(
        ' ',
      )}<article><h1>${title}</h1><p>${text} ${'Some more words for the reader. '.repeat(4)}</p></article></body></html>`,
  );

/** A site in memory: a page, an error status, or a time-out, by address. */
function fakeSite(pages: Record<string, Buffer | number | 'timeout'>): SafeFetcher {
  return (url) => {
    const page = pages[url];
    if (page === undefined || typeof page === 'number') {
      const status = page ?? 404;
      return Promise.reject(
        new FetchRefusedError('http_status', `The site answered ${status}.`, status),
      );
    }
    if (page === 'timeout') {
      return Promise.reject(new FetchRefusedError('timeout', 'The site took too long to answer.'));
    }
    return Promise.resolve({ url, status: 200, contentType: 'text/html', body: page });
  };
}

describe('crawling keeps what each page answered', () => {
  it('a page read has its status; a failed one keeps the HTTP status it answered, if any', async () => {
    const start = 'https://shop.example/';
    const result = await crawlSite(
      start,
      fakeSite({
        [start]: html('Home', 'Welcome.', ['/hours', '/offers', '/menu', '/slow']),
        'https://shop.example/hours': html('Hours', 'Open 10 to 8.'),
        'https://shop.example/offers': 410,
        'https://shop.example/menu': 503,
        'https://shop.example/slow': 'timeout',
      }),
    );
    expect(result.pages.map((p) => [p.url, p.status, p.title])).toEqual([
      [start, 200, 'Home'],
      ['https://shop.example/hours', 200, 'Hours'],
    ]);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { url: 'https://shop.example/offers', reason: 'The site answered 410.', status: 410 },
        { url: 'https://shop.example/menu', reason: 'The site answered 503.', status: 503 },
        { url: 'https://shop.example/slow', reason: 'The site took too long to answer.' },
      ]),
    );
  });

  it('only "not found" and "gone" mean a page is gone', () => {
    expect([404, 410].every(isGoneStatus)).toBe(true);
    expect([undefined, 200, 403, 500, 503].some(isGoneStatus)).toBe(false);
  });

  it('names a page by its path, and tells a changed page by its text', () => {
    expect(pagePath('https://shop.example/offers?city=pune#top')).toBe('/offers?city=pune');
    expect(pagePath('https://shop.example')).toBe('/');
    expect(pagePath('not a url')).toBe('not a url');
    const a = [{ titlePath: 'Hours', text: 'Open 10 to 8.' }];
    expect(pageFingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(pageFingerprint(a)).toBe(pageFingerprint([{ ...a[0]! }]));
    expect(pageFingerprint(a)).not.toBe(
      pageFingerprint([{ titlePath: 'Hours', text: 'Open 9 to 9.' }]),
    );
  });
});

describe("the owners' email about gone pages", () => {
  const base = {
    to: 'asha@example.com',
    name: 'Asha',
    botName: 'Kurta Corner',
    site: 'shop.example/help',
  };

  it('names the bot, the site and the page, says the bot stopped using it, and links to its content', () => {
    const message = pagesGoneMessage({
      ...base,
      pages: [{ path: '/offers', goneOn: '29 Nov 2026' }],
      contentLink: 'https://app.replyo.example/bots/b1',
    });
    expect(message.subject).toBe('Kurta Corner: a page of shop.example/help is gone');
    expect(message.text).toContain('Hi Asha, Replyo read shop.example/help again for Kurta Corner');
    expect(message.text).toContain('a page it used to read now answers "not found":');
    expect(message.text).toContain('/offers (gone since 29 Nov 2026)');
    expect(message.text).toContain('Kurta Corner no longer answers from it.');
    expect(message.text.endsWith('https://app.replyo.example/bots/b1')).toBe(true);
    expect(message.html).toContain('href="https://app.replyo.example/bots/b1"');
  });

  it('counts several pages, lists a few, and goes without a link when there is none', () => {
    const message = pagesGoneMessage({
      ...base,
      botName: '<b>Shop</b>',
      pages: [
        { path: '/a', goneOn: '29 Nov 2026' },
        { path: '/b?x=<script>', goneOn: '29 Nov 2026' },
      ],
      more: 3,
    });
    expect(message.subject).toBe('<b>Shop</b>: 5 pages of shop.example/help are gone');
    expect(message.text).toContain('5 pages it used to read now answer "not found":');
    expect(message.text).toContain('…and 3 more.');
    expect(message.text).toContain('no longer answers from them.');
    expect(message.html).not.toContain('<a ');
    // Everything we didn't write is escaped.
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;b&gt;Shop&lt;/b&gt;');
  });
});
