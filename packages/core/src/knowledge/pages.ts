import { createHash } from 'node:crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { CrawledPage, CrawlResult } from './crawl.js';
import type { Section } from './extract.js';

const { bots, kbPages, kbSources, notifications, tenants } = schema;

/**
 * The pages of a website source (migration 0027). After every read of a website — the weekly
 * one or "Read again" — each page read is remembered as `ok`, with a fingerprint of its text;
 * a page that had been read and now answers 404 or 410 becomes `gone`. A newly gone page queues
 * a notice in the owners' email outbox (sent by the skills' minute job, one email per website).
 * Changed and new pages need no email: the new version of the source already has them.
 *
 * A page the crawl merely didn't reach this time — it took too long, nothing links to it any
 * more, the page limit — says nothing about the page itself, so its row stays as it was.
 */

/** "Not found" and "gone": the page itself is no more, not just slow or refusing us. */
export const isGoneStatus = (status: number | undefined): boolean =>
  status === 404 || status === 410;

/** Longer addresses aren't remembered (the database won't index them); their text still counts. */
const MAX_URL_LENGTH = 2_000;
const MAX_TITLE_LENGTH = 300;
/** Pages listed in one email, and per source on the Content page. */
const LISTED_PAGES = 20;

/** Tells a changed page from an unchanged one. */
export const pageFingerprint = (sections: Section[]): string =>
  createHash('sha256').update(JSON.stringify(sections)).digest('hex');

/** A path for people: "/offers?city=pune", or the address as it is if it can't be parsed. */
export function pagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/** Code points, not UTF-16 units: the database counts characters. */
const clip = (text: string, max: number) => [...text].slice(0, max).join('').trim();

interface PageSource {
  tenantId: string;
  id: string;
  botId: string;
}

/**
 * One notice per page, each told once (notifications are unique per kind and subject). A page
 * that came back and has gone again is a new disappearance: its old, sent notice is armed again.
 */
async function queueNotices(tx: TenantTx, source: PageSource, pageIds: string[]): Promise<void> {
  if (pageIds.length === 0) return;
  await tx
    .insert(notifications)
    .values(
      pageIds.map((subjectId) => ({
        tenantId: source.tenantId,
        botId: source.botId,
        kind: 'page_gone' as const,
        subjectId,
      })),
    )
    .onConflictDoUpdate({
      target: [notifications.tenantId, notifications.kind, notifications.subjectId],
      set: {
        status: 'pending',
        attempts: 0,
        lockedUntil: null,
        lastError: null,
        sentAt: null,
        createdAt: sql`now()`,
      },
      setWhere: ne(notifications.status, 'pending'),
    });
}

/**
 * What one read saw, saved with the version it built (inside its transaction): the pages read
 * become `ok`, and those that had been read but now answer 404 or 410 become `gone`, each with
 * a notice for the owners. Returns how many pages are newly gone.
 */
export async function recordPages(
  tx: TenantTx,
  source: PageSource,
  crawl: CrawlResult,
): Promise<number> {
  const read = new Map<string, CrawledPage>();
  for (const page of crawl.pages) {
    if (page.url.length <= MAX_URL_LENGTH && !read.has(page.url)) read.set(page.url, page);
  }
  if (read.size > 0) {
    await tx
      .insert(kbPages)
      .values(
        [...read.values()].map((page) => ({
          tenantId: source.tenantId,
          sourceId: source.id,
          url: page.url,
          fingerprint: pageFingerprint(page.sections),
          title: clip(page.title, MAX_TITLE_LENGTH) || clip(pagePath(page.url), MAX_TITLE_LENGTH),
          httpStatus: page.status,
        })),
      )
      .onConflictDoUpdate({
        target: [kbPages.tenantId, kbPages.sourceId, kbPages.url],
        set: {
          fingerprint: sql`excluded.fingerprint`,
          title: sql`excluded.title`,
          status: 'ok',
          httpStatus: sql`excluded.http_status`,
          lastSeenAt: sql`now()`,
          goneAt: null,
        },
      });
  }

  // Only a page we had read can be gone; one we never read is just a broken link. By status,
  // so each keeps what it answered (404 or 410).
  const gone = new Map<number, string[]>();
  for (const skipped of crawl.skipped) {
    if (!isGoneStatus(skipped.status) || skipped.url.length > MAX_URL_LENGTH) continue;
    const urls = gone.get(skipped.status!) ?? [];
    urls.push(skipped.url);
    gone.set(skipped.status!, urls);
  }
  const newlyGone: string[] = [];
  for (const [status, urls] of gone) {
    const rows = await tx
      .update(kbPages)
      .set({ status: 'gone', httpStatus: status, goneAt: sql`now()` })
      .where(
        and(eq(kbPages.sourceId, source.id), eq(kbPages.status, 'ok'), inArray(kbPages.url, urls)),
      )
      .returning({ id: kbPages.id });
    newlyGone.push(...rows.map((row) => row.id));
  }
  await queueNotices(tx, source, newlyGone);
  return newlyGone.length;
}

/**
 * The start page itself answers 404 or 410: every page of the source that was there is gone
 * with it (the source fails, ingest.ts). Returns how many pages are newly gone.
 */
export async function markAllPagesGone(
  tx: TenantTx,
  source: PageSource,
  status: number,
): Promise<number> {
  const rows = await tx
    .update(kbPages)
    .set({ status: 'gone', httpStatus: status, goneAt: sql`now()` })
    .where(and(eq(kbPages.sourceId, source.id), eq(kbPages.status, 'ok')))
    .returning({ id: kbPages.id });
  await queueNotices(
    tx,
    source,
    rows.map((row) => row.id),
  );
  return rows.length;
}

export interface GonePage {
  url: string;
  goneAt: Date;
  httpStatus: number | null;
}

/** For the Content page: each source's gone pages, newest first (a few listed, all counted). */
export async function gonePagesOf(
  db: Db,
  tenantId: string,
  sourceIds: string[],
): Promise<Map<string, { count: number; pages: GonePage[] }>> {
  const bySource = new Map<string, { count: number; pages: GonePage[] }>();
  if (sourceIds.length === 0) return bySource;
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        sourceId: kbPages.sourceId,
        url: kbPages.url,
        goneAt: kbPages.goneAt,
        httpStatus: kbPages.httpStatus,
      })
      .from(kbPages)
      .where(and(inArray(kbPages.sourceId, sourceIds), eq(kbPages.status, 'gone')))
      .orderBy(desc(kbPages.goneAt), kbPages.url),
  );
  for (const row of rows) {
    const entry = bySource.get(row.sourceId) ?? { count: 0, pages: [] };
    entry.count += 1;
    if (entry.pages.length < LISTED_PAGES) {
      entry.pages.push({ url: row.url, goneAt: row.goneAt!, httpStatus: row.httpStatus });
    }
    bySource.set(row.sourceId, entry);
  }
  return bySource;
}

export interface GonePagesEmail {
  botName: string;
  site: string;
  pages: { path: string; goneOn: string }[];
  more: number;
}

/**
 * For the skills' minute job: a `page_gone` notice, together with every other pending one of
 * the same website, so a read that finds five pages gone sends one email. The others are leased
 * with it (two minutes, as the first one is): another run leaves them alone. `email` is missing
 * when there is nothing left to tell — the pages came back, the source or its bot is gone.
 */
export async function gonePagesNotice(
  tx: TenantTx,
  notification: { id: string; subjectId: string },
): Promise<{ ids: string[]; email?: GonePagesEmail }> {
  const [page] = await tx
    .select({ sourceId: kbPages.sourceId })
    .from(kbPages)
    .where(eq(kbPages.id, notification.subjectId));
  if (!page) return { ids: [notification.id] };
  const others = await tx
    .update(notifications)
    .set({ lockedUntil: sql`now() + interval '2 minutes'` })
    .where(
      and(
        eq(notifications.kind, 'page_gone'),
        eq(notifications.status, 'pending'),
        ne(notifications.id, notification.id),
        or(isNull(notifications.lockedUntil), lt(notifications.lockedUntil, sql`now()`)),
        sql`${notifications.subjectId} IN (SELECT ${kbPages.id} FROM ${kbPages} WHERE ${kbPages.sourceId} = ${page.sourceId})`,
      ),
    )
    .returning({ id: notifications.id, subjectId: notifications.subjectId });
  const ids = [notification.id, ...others.map((other) => other.id)];
  const [source] = await tx
    .select({
      title: kbSources.title,
      botName: bots.name,
      botDeletedAt: bots.deletedAt,
      timezone: tenants.timezone,
    })
    .from(kbSources)
    .innerJoin(bots, eq(bots.id, kbSources.botId))
    .innerJoin(tenants, eq(tenants.id, kbSources.tenantId))
    .where(eq(kbSources.id, page.sourceId));
  if (!source || source.botDeletedAt) return { ids };
  const gone = await tx
    .select({ url: kbPages.url, goneAt: kbPages.goneAt })
    .from(kbPages)
    .where(
      and(
        inArray(kbPages.id, [notification.subjectId, ...others.map((other) => other.subjectId)]),
        eq(kbPages.status, 'gone'),
      ),
    )
    .orderBy(kbPages.url);
  if (gone.length === 0) return { ids };
  const day = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: source.timezone });
  return {
    ids,
    email: {
      botName: source.botName,
      site: source.title,
      pages: gone
        .slice(0, LISTED_PAGES)
        .map((p) => ({ path: pagePath(p.url), goneOn: day.format(p.goneAt!) })),
      more: Math.max(0, gone.length - LISTED_PAGES),
    },
  };
}
