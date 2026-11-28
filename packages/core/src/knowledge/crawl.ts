import { extractHtml, type Section } from './extract.js';
import { FetchRefusedError, type SafeFetcher } from './safe-fetch.js';

/**
 * Reading an owner's website (ARCHITECTURE §7): the sitemap first, else links from the start
 * page on the same site; robots.txt respected; at most 50 pages, 2 levels deep, 2 MB and 10 s per
 * page (EC-E05 – EC-E07, EC-E19).
 *
 * Everything read here is the site's own text, handled on the worker's one event loop: a
 * regular expression that backtracks can be made to take minutes on a crafted 2 MB file, and
 * an endless list can take as long, freezing replies for every account. So the site's files are
 * read with plain scans, and every list taken from them is capped.
 */

/** Only the start of a robots.txt counts, as for Google (500 KiB); and only so many rules. */
const ROBOTS_MAX_CHARS = 512 * 1024;
const ROBOTS_MAX_RULES = 1_000;
/** `<loc>` entries looked at in one sitemap; only `maxPages` of them are ever read. */
const SITEMAP_MAX_ENTRIES = 1_000;
/** Addresses the crawler keeps track of: plenty for 50 pages, and no endless queue. */
const MAX_KNOWN_URLS = 1_000;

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
  /** What the site answered (2xx; after any redirects). */
  status: number;
}

export interface SkippedPage {
  url: string;
  reason: string;
  /**
   * The HTTP status when the site answered with an error (404, 410, 500…): a page that now
   * answers 404 or 410 is gone (pages.ts), unlike one that merely took too long.
   */
  status?: number;
}

export interface CrawlResult {
  pages: CrawledPage[];
  skipped: SkippedPage[];
}

/** The rules for us in robots.txt: "User-agent: *" or "ReplyoBot", Disallow prefixes. */
export function parseRobots(text: string): { disallow: string[]; sitemaps: string[] } {
  const disallow: string[] = [];
  const sitemaps: string[] = [];
  let applies = false;
  let inAgents = false;
  // Lines end in CR, LF or both (RFC 9309).
  for (const raw of text.slice(0, ROBOTS_MAX_CHARS).split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf('#');
    const line = hash >= 0 ? raw.slice(0, hash) : raw;
    // "Field: value", split at the colon (a pattern for the whole line backtracked on long ones).
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z-]+$/.test(field)) continue;
    const value = line.slice(colon + 1).trim();
    if (field === 'sitemap') {
      sitemaps.push(value);
    } else if (field === 'user-agent') {
      const agent = value.toLowerCase();
      // Consecutive User-agent lines form one group.
      applies = (inAgents && applies) || agent === '*' || agent.includes('replyobot');
      inAgents = true;
    } else {
      inAgents = false;
      if (field === 'disallow' && applies && value && disallow.length < ROBOTS_MAX_RULES) {
        disallow.push(value);
      }
    }
  }
  return { disallow, sitemaps };
}

/**
 * The addresses in a sitemap's `<loc>` tags (at most `max`), found with `indexOf`: one pass
 * over the text, however it's written.
 */
export function sitemapLocations(xml: string, max: number): string[] {
  // Tags in any case, as before; only A–Z change, so positions stay the same in both copies.
  const lower = xml.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const locations: string[] = [];
  let at = 0;
  while (locations.length < max) {
    const open = lower.indexOf('<loc>', at);
    if (open < 0) break;
    const start = open + '<loc>'.length;
    // The address runs to the next tag, which must close it.
    const end = lower.indexOf('<', start);
    if (end < 0) break;
    if (lower.startsWith('</loc>', end)) {
      const location = xml.slice(start, end).trim().replaceAll('&amp;', '&');
      if (location) locations.push(location);
    }
    at = end;
  }
  return locations;
}

/** Same page, however it was linked: no fragment, no trailing slash on paths. */
function normalise(url: string): string {
  const u = new URL(url);
  u.hash = '';
  // A loop from the end: a pattern for "slashes at the end" backtracked on a long run of
  // slashes in the middle of a path.
  const path = u.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  if (end < path.length) u.pathname = path.slice(0, end);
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
  const fromSitemap = new Set<string>();
  const sitemapQueue = [...robots.sitemaps, `${origin}/sitemap.xml`].slice(0, 4);
  for (const sitemap of sitemapQueue) {
    if (fromSitemap.size >= limits.maxPages || Date.now() > deadline) break;
    let xml: string;
    try {
      xml = await fetchText(sitemap, 'application/xml,text/xml');
    } catch {
      continue; // No sitemap: follow links instead.
    }
    for (const loc of sitemapLocations(xml, SITEMAP_MAX_ENTRIES)) {
      if (fromSitemap.size >= limits.maxPages || Date.now() > deadline) break;
      if (/sitemap/i.test(loc) && /\.xml/i.test(loc) && sitemapQueue.length < 6) {
        sitemapQueue.push(loc); // a sitemap index: read a few of its sitemaps
        continue;
      }
      try {
        if (allowed(loc)) fromSitemap.add(normalise(loc));
      } catch {
        // Not an address: one bad entry doesn't spoil the rest.
      }
    }
  }

  const queue: { url: string; depth: number }[] = [
    { url: normalise(start), depth: 0 },
    ...[...fromSitemap].map((url) => ({ url, depth: limits.maxDepth })),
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
    let status: number;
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
      status = res.status;
    } catch (err) {
      if (depth === 0 && result.pages.length === 0 && err instanceof FetchRefusedError) throw err;
      result.skipped.push({
        url,
        reason: err instanceof Error ? err.message : 'failed',
        // Kept with the page: "not found" means something different from "too slow".
        ...(err instanceof FetchRefusedError && err.status !== undefined
          ? { status: err.status }
          : {}),
      });
      continue;
    }
    const page = extractHtml(html, url);
    if (page.sections.length === 0) {
      // Built with JavaScript only: nothing in the HTML to read (EC-E06).
      result.skipped.push({ url, reason: 'no text in the page (it may need JavaScript)' });
    } else {
      result.pages.push({ url, title: page.title, sections: page.sections, status });
    }
    if (depth < limits.maxDepth) {
      for (const link of page.links) {
        if (seen.size >= MAX_KNOWN_URLS) break;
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
