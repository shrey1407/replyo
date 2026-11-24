import { extractHtml, type Section } from './extract.js';
import { FetchRefusedError, type SafeFetcher } from './safe-fetch.js';

/**
 * Reading an owner's website (ARCHITECTURE §7): the sitemap first, else links from the start
 * page on the same site; robots.txt respected; at most 50 pages, 2 levels deep, 2 MB and 10 s per
 * page (EC-E05 – EC-E07, EC-E19).
 */

export interface CrawlLimits {
  maxPages: number;
  maxDepth: number;
  maxBytesPerPage: number;
  timeoutMsPerPage: number;
  /** The whole crawl. */
  timeBudgetMs: number;
}

export const DEFAULT_CRAWL_LIMITS: CrawlLimits = {
  maxPages: 50,
  maxDepth: 2,
  maxBytesPerPage: 2 * 1024 * 1024,
  timeoutMsPerPage: 10_000,
  timeBudgetMs: 120_000,
};

export interface CrawledPage {
  url: string;
  title: string;
  sections: Section[];
}

export interface CrawlResult {
  pages: CrawledPage[];
  skipped: { url: string; reason: string }[];
}

/** The rules for us in robots.txt: "User-agent: *" or "ReplyoBot", Disallow prefixes. */
export function parseRobots(text: string): { disallow: string[]; sitemaps: string[] } {
  const disallow: string[] = [];
  const sitemaps: string[] = [];
  let applies = false;
  let inAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const field = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (field === 'sitemap') {
      sitemaps.push(value);
    } else if (field === 'user-agent') {
      const agent = value.toLowerCase();
      // Consecutive User-agent lines form one group.
      applies = (inAgents && applies) || agent === '*' || agent.includes('replyobot');
      inAgents = true;
    } else {
      inAgents = false;
      if (field === 'disallow' && applies && value) disallow.push(value);
    }
  }
  return { disallow, sitemaps };
}

/** Same page, however it was linked: no fragment, no trailing slash on paths. */
function normalise(url: string): string {
  const u = new URL(url);
  u.hash = '';
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString();
}

export async function crawlSite(
  start: string,
  fetcher: SafeFetcher,
  limits: CrawlLimits = DEFAULT_CRAWL_LIMITS,
): Promise<CrawlResult> {
  const origin = new URL(start).origin;
  const deadline = Date.now() + limits.timeBudgetMs;
  const fetchText = async (url: string, accept?: string) =>
    (
      await fetcher(url, {
        maxBytes: limits.maxBytesPerPage,
        timeoutMs: limits.timeoutMsPerPage,
        ...(accept ? { accept } : {}),
      })
    ).body.toString('utf8');

  let robots = { disallow: [] as string[], sitemaps: [] as string[] };
  try {
    robots = parseRobots(await fetchText(`${origin}/robots.txt`, 'text/plain'));
  } catch {
    // No robots.txt: everything is allowed.
  }
  const allowed = (url: string) => {
    const u = new URL(url);
    return (
      u.origin === origin &&
      !robots.disallow.some((prefix) => `${u.pathname}${u.search}`.startsWith(prefix))
    );
  };

  // The sitemap, when there is one, lists the pages the owner wants found.
  const fromSitemap: string[] = [];
  const sitemapQueue = [...robots.sitemaps, `${origin}/sitemap.xml`].slice(0, 4);
  for (const sitemap of sitemapQueue) {
    if (fromSitemap.length >= limits.maxPages) break;
    try {
      const xml = await fetchText(sitemap, 'application/xml,text/xml');
      for (const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
        const loc = match[1]!.replace(/&amp;/g, '&');
        if (/sitemap/i.test(loc) && /\.xml/i.test(loc) && sitemapQueue.length < 6) {
          sitemapQueue.push(loc); // a sitemap index: read a few of its sitemaps
        } else if (allowed(loc)) {
          fromSitemap.push(normalise(loc));
        }
      }
    } catch {
      // No sitemap: follow links instead.
    }
  }

  const queue: { url: string; depth: number }[] = [
    { url: normalise(start), depth: 0 },
    ...[...new Set(fromSitemap)].map((url) => ({ url, depth: limits.maxDepth })),
  ];
  const seen = new Set(queue.map((q) => q.url));
  const result: CrawlResult = { pages: [], skipped: [] };

  while (queue.length > 0 && result.pages.length < limits.maxPages) {
    if (Date.now() > deadline) {
      result.skipped.push(...queue.map((q) => ({ url: q.url, reason: 'time budget used up' })));
      break;
    }
    const { url, depth } = queue.shift()!;
    if (!allowed(url)) {
      result.skipped.push({ url, reason: 'disallowed by robots.txt' });
      continue;
    }
    let html: string;
    try {
      const res = await fetcher(url, {
        maxBytes: limits.maxBytesPerPage,
        timeoutMs: limits.timeoutMsPerPage,
      });
      if (!/html/i.test(res.contentType)) {
        result.skipped.push({ url, reason: 'not a web page' });
        continue;
      }
      html = res.body.toString('utf8');
    } catch (err) {
      if (depth === 0 && result.pages.length === 0 && err instanceof FetchRefusedError) throw err;
      result.skipped.push({ url, reason: err instanceof Error ? err.message : 'failed' });
      continue;
    }
    const page = extractHtml(html, url);
    if (page.sections.length === 0) {
      // Built with JavaScript only: nothing in the HTML to read (EC-E06).
      result.skipped.push({ url, reason: 'no text in the page (it may need JavaScript)' });
    } else {
      result.pages.push({ url, title: page.title, sections: page.sections });
    }
    if (depth < limits.maxDepth) {
      for (const link of page.links) {
        let next: string;
        try {
          next = normalise(link);
        } catch {
          continue;
        }
        if (!seen.has(next) && next.startsWith(origin)) {
          seen.add(next);
          queue.push({ url: next, depth: depth + 1 });
        }
      }
    }
  }
  return result;
}
