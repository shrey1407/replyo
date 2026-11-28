/**
 * Websites read again — every week by themselves, or with "Read again" (migration 0027): an
 * unchanged site costs nothing, a changed page is the only text embedded again (any kind of
 * source), each page is remembered, and a page that had been read and now answers 404 or 410 is
 * gone: the bot stops using it and the account's owners hear once, by email. The weekly job
 * finds only the websites that are due, of bots and accounts that are live.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, schema, withTenant } from '@replyo/db';
import { MockLlmProvider } from '@replyo/llm';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, quietLogger, type Harness } from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { createTestBot, createTestTenant } from '../../../test/tenants.js';
import {
  addFaqs,
  addMember,
  addTextSource,
  addWebsiteSource,
  createMemoryMailer,
  createSafeFetcher,
  findDueWebsites,
  gonePagesOf,
  ingestSource,
  pagePath,
  resyncSource,
  runSkillsHousekeeping,
  startWeeklyRead,
  WEEKLY_READS,
  type AlertMailer,
} from '../src/index.js';

const { kbChunks, kbPages, kbSources, llmRuns, notifications } = schema;

let h: Harness;
let server: Server;
let base: string;
let port: number;
/** What the local website serves, by path; anything else answers 404. */
const site = new Map<string, { status: number; html: string }>();

const pool = createPool(testUrls.app, {
  applicationName: 'test-weekly-reads',
  max: 2,
  onError: () => {},
});
/** Operators' role: suspends and closes accounts, as the admin commands do. */
const ops = createPool(testUrls.ops, {
  applicationName: 'test-weekly-reads-ops',
  max: 1,
  onError: () => {},
});
/** Superuser, only to backdate rows: the updated_at trigger would undo it for anyone else. */
const admin = createPool(testUrls.adminInTestDb, {
  applicationName: 'test-weekly-reads-admin',
  max: 1,
  onError: () => {},
});

beforeAll(async () => {
  h = await createHarness();
  server = createServer((req, res) => {
    const page = site.get(req.url ?? '');
    if (!page) res.writeHead(404, { 'content-type': 'text/html' }).end('not found');
    else res.writeHead(page.status, { 'content-type': 'text/html' }).end(page.html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([pool.end(), ops.end(), admin.end()]);
  await h.close();
});

const page = (title: string, text: string, links: string[] = []) => ({
  status: 200,
  html: `<html><head><title>${title}</title></head><body><nav>${links
    .map((href) => `<a href="${href}">${href}</a>`)
    .join(
      ' ',
    )}</nav><article><h1>${title}</h1><p>${text} ${'More details about this topic for our customers. '.repeat(4)}</p></article></body></html>`,
});

/** A shop's site of three pages under its own path; returns the start address. */
function shopSite(): { start: string; prefix: string } {
  const prefix = `/shop-${randomBytes(4).toString('hex')}`;
  site.set(
    prefix,
    page('Home', 'Welcome to our kurta shop.', [`${prefix}/hours`, `${prefix}/offers`]),
  );
  site.set(`${prefix}/hours`, page('Hours', 'We are open from 10 am to 8 pm, every day.'));
  site.set(`${prefix}/offers`, page('Offers', 'Diwali offer: 20% off on every kurta.'));
  return { start: `${base}${prefix}`, prefix };
}

/** The harness's dependencies, reading the local site, with an AI of its own to count calls. */
const reader = () => ({
  ...h.deps,
  llm: new MockLlmProvider(),
  fetcher: createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] }),
});

/** "Read again", as the weekly job and the dashboard both do it. */
async function readAgain(deps: ReturnType<typeof reader>, tenantId: string, sourceId: string) {
  await resyncSource(h.db, tenantId, sourceId);
  return ingestSource(deps, { tenantId, sourceId });
}

const pagesOf = (tenantId: string, sourceId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.select().from(kbPages).where(eq(kbPages.sourceId, sourceId)).orderBy(kbPages.url),
  );
const chunksOf = (tenantId: string, sourceId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.select().from(kbChunks).where(eq(kbChunks.sourceId, sourceId)).orderBy(kbChunks.ordinal),
  );
const embedRuns = (tenantId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.select().from(llmRuns).where(eq(llmRuns.purpose, 'embed')).orderBy(llmRuns.createdAt),
  );
const goneNotices = (tenantId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.select().from(notifications).where(eq(notifications.kind, 'page_gone')),
  );

async function withOwner(tenantId: string): Promise<string> {
  const email = `owner-${randomBytes(4).toString('hex')}@example.com`;
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id',
    ['Asha', email],
  );
  await withTenant(h.db, tenantId, (tx) => addMember(tx, tenantId, rows[0]!.id, 'owner'));
  return email;
}

/** The skills' minute job, for this account only. */
const housekeeping = (tenantId: string, mailer: AlertMailer) =>
  runSkillsHousekeeping(
    {
      pool,
      db: h.db,
      llm: h.llm,
      ai: h.deps.ai,
      mailer,
      dashboardUrl: 'https://app.replyo.example',
      logger: quietLogger,
    },
    { onlyTenants: [tenantId] },
  );

describe('reading again costs only what changed', () => {
  it('an unchanged site embeds nothing, and its pages are seen again', async () => {
    const tenantId = await createTestTenant(h.db, 'Kurta Corner');
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await expect(ingestSource(deps, { tenantId, sourceId: source.id })).resolves.toEqual({
      status: 'ready',
      chunks: 3,
    });
    const first = await pagesOf(tenantId, source.id);
    expect(first.map((p) => [pagePath(p.url), p.status, p.httpStatus, p.title])).toEqual([
      [prefix, 'ok', 200, 'Home'],
      [`${prefix}/hours`, 'ok', 200, 'Hours'],
      [`${prefix}/offers`, 'ok', 200, 'Offers'],
    ]);
    const calls = deps.llm.embedRequests.length;

    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({ status: 'unchanged' });
    expect(deps.llm.embedRequests).toHaveLength(calls);
    expect(await embedRuns(tenantId)).toHaveLength(1);
    const again = await pagesOf(tenantId, source.id);
    for (const [i, p] of again.entries()) {
      expect(p.fingerprint).toBe(first[i]!.fingerprint);
      expect(p.lastSeenAt.getTime()).toBeGreaterThanOrEqual(first[i]!.lastSeenAt.getTime());
    }
  });

  it('a changed page is the only one embedded again; the others keep their vectors', async () => {
    const tenantId = await createTestTenant(h.db, 'Saree House');
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: source.id });
    const before = await chunksOf(tenantId, source.id);
    const pagesBefore = await pagesOf(tenantId, source.id);
    const calls = deps.llm.embedRequests.length;

    site.set(`${prefix}/offers`, page('Offers', 'Holi offer: 30% off on every saree.'));
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'ready',
      chunks: 3,
    });
    // One request, with one input: the changed page's piece.
    const asked = deps.llm.embedRequests.slice(calls).flatMap((r) => r.input);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Holi offer');

    const after = await chunksOf(tenantId, source.id);
    expect(after.every((c) => c.version === 2)).toBe(true);
    const vectorOf = (chunks: typeof before, words: string) =>
      chunks.find((c) => c.content.includes(words))?.embedding;
    expect(vectorOf(after, 'open from 10 am')).toEqual(vectorOf(before, 'open from 10 am'));
    expect(vectorOf(after, 'Welcome to our kurta shop')).toEqual(
      vectorOf(before, 'Welcome to our kurta shop'),
    );
    expect(vectorOf(after, 'Diwali')).toBeUndefined();

    // The second read paid for that one piece only.
    const runs = await embedRuns(tenantId);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.inputTokens).toBe(Math.ceil(asked[0]!.length / 4));
    expect(runs[1]!.inputTokens).toBeLessThan(runs[0]!.inputTokens);

    // Only the changed page has a new fingerprint.
    const pagesAfter = await pagesOf(tenantId, source.id);
    expect(pagesAfter.map((p, i) => p.fingerprint === pagesBefore[i]!.fingerprint)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('works for any kind of source: a new Q&A pair is the only one embedded', async () => {
    const tenantId = await createTestTenant(h.db);
    const deps = reader();
    const source = await addFaqs(h.db, tenantId, tenantId, [
      { question: 'Do you ship abroad?', answer: 'Not yet, only within India.' },
      { question: 'Is COD available?', answer: 'Yes, under Rs 5,000.' },
    ]);
    await ingestSource(deps, { tenantId, sourceId: source.id });
    expect(deps.llm.embedRequests.flatMap((r) => r.input)).toHaveLength(2);

    await addFaqs(h.db, tenantId, tenantId, [
      { question: 'Can I return a kurta?', answer: 'Yes, within 7 days.' },
    ]);
    await expect(ingestSource(deps, { tenantId, sourceId: source.id })).resolves.toEqual({
      status: 'ready',
      chunks: 3,
    });
    const asked = deps.llm.embedRequests.slice(1).flatMap((r) => r.input);
    expect(asked).toEqual([expect.stringContaining('Can I return a kurta?') as unknown]);
  });

  it('embeds text repeated word for word once, and records nothing when nothing was embedded', async () => {
    const tenantId = await createTestTenant(h.db);
    const deps = reader();
    const twice = '# Delivery\nAcross India in 3-5 days.\n# Delivery\nAcross India in 3-5 days.';
    const source = await addTextSource(h.db, tenantId, tenantId, { title: 'Policy', text: twice });
    await expect(ingestSource(deps, { tenantId, sourceId: source.id })).resolves.toEqual({
      status: 'ready',
      chunks: 2,
    });
    expect(deps.llm.embedRequests.flatMap((r) => r.input)).toHaveLength(1);
    const chunks = await chunksOf(tenantId, source.id);
    expect(chunks[0]!.embedding).toEqual(chunks[1]!.embedding);

    // A site that lost a page has nothing new to embed: no call, no cost record.
    const { start, prefix } = shopSite();
    const website = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: website.id });
    site.set(prefix, page('Home', 'Welcome to our kurta shop.', [`${prefix}/hours`]));
    const calls = deps.llm.embedRequests.length;
    await expect(readAgain(deps, tenantId, website.id)).resolves.toEqual({
      status: 'ready',
      chunks: 2,
    });
    expect(deps.llm.embedRequests).toHaveLength(calls);
    expect(await embedRuns(tenantId)).toHaveLength(2);
  });
});

describe('pages that disappear', () => {
  it('a page that now answers 404 is gone: the bot stops using it, and the owners hear once', async () => {
    const tenantId = await createTestTenant(h.db, 'Chai Point');
    const owner = await withOwner(tenantId);
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: source.id });

    // Still linked from the home page, but deleted: it answers 404.
    site.delete(`${prefix}/offers`);
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'ready',
      chunks: 2,
    });
    expect((await chunksOf(tenantId, source.id)).map((c) => c.content).join(' ')).not.toContain(
      'Diwali',
    );
    const pages = await pagesOf(tenantId, source.id);
    expect(pages.map((p) => [pagePath(p.url), p.status, p.httpStatus])).toEqual([
      [prefix, 'ok', 200],
      [`${prefix}/hours`, 'ok', 200],
      [`${prefix}/offers`, 'gone', 404],
    ]);
    expect(pages[2]!.goneAt).toBeInstanceOf(Date);
    expect(await goneNotices(tenantId)).toMatchObject([
      { status: 'pending', subjectId: pages[2]!.id, botId: tenantId },
    ]);

    // The minute job emails the account's owner, once.
    const mailer = createMemoryMailer();
    await expect(housekeeping(tenantId, mailer)).resolves.toMatchObject({ emailed: 1 });
    expect(mailer.sent).toHaveLength(1);
    const [email] = mailer.sent;
    expect(email!.to).toBe(owner);
    expect(email!.subject).toBe(`Chai Point: a page of 127.0.0.1:${port}${prefix} is gone`);
    expect(email!.text).toContain(`${prefix}/offers (gone since `);
    expect(email!.text).toContain('Chai Point no longer answers from it.');
    expect(email!.text).toContain(`https://app.replyo.example/bots/${tenantId}`);
    expect(email!.html).toContain('Open the bot&#39;s content');
    await expect(housekeeping(tenantId, mailer)).resolves.toMatchObject({ emailed: 0 });

    // Next week the page is still gone: nothing new to say.
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({ status: 'unchanged' });
    expect(await goneNotices(tenantId)).toMatchObject([{ status: 'sent' }]);
    await expect(housekeeping(tenantId, mailer)).resolves.toMatchObject({ emailed: 0 });
    expect(mailer.sent).toHaveLength(1);

    // The Content page lists it.
    const gone = (await gonePagesOf(h.db, tenantId, [source.id])).get(source.id);
    expect(gone).toMatchObject({ count: 1, pages: [{ url: `${start}/offers`, httpStatus: 404 }] });
  });

  it("leaves a page alone that the read merely didn't reach: unlinked, or a server error", async () => {
    const tenantId = await createTestTenant(h.db);
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: source.id });
    const before = await pagesOf(tenantId, source.id);

    site.set(prefix, page('Home', 'Welcome to our kurta shop.', [`${prefix}/hours`]));
    site.set(`${prefix}/hours`, { status: 500, html: 'oops' });
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'ready',
      chunks: 1,
    });
    const after = await pagesOf(tenantId, source.id);
    expect(after.map((p) => p.status)).toEqual(['ok', 'ok', 'ok']);
    // Only the home page was seen; the others keep what they had.
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
    expect(await goneNotices(tenantId)).toEqual([]);
  });

  it('a start page that answers 410 fails the source and takes every page with it; when they come back and one goes again, the owners hear again', async () => {
    const tenantId = await createTestTenant(h.db, 'Dosa Hut');
    await withOwner(tenantId);
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: source.id });
    const home = site.get(prefix)!;

    site.set(prefix, { status: 410, html: 'gone' });
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'failed',
      error: 'The site answered 410.',
    });
    expect(await chunksOf(tenantId, source.id)).toEqual([]);
    const [failed] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(kbSources).where(eq(kbSources.id, source.id)),
    );
    expect(failed).toMatchObject({ status: 'failed', contentHash: null });
    expect((await pagesOf(tenantId, source.id)).map((p) => [p.status, p.httpStatus])).toEqual([
      ['gone', 410],
      ['gone', 410],
      ['gone', 410],
    ]);
    const mailer = createMemoryMailer();
    await expect(housekeeping(tenantId, mailer)).resolves.toMatchObject({ emailed: 1 });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      `Dosa Hut: 3 pages of 127.0.0.1:${port}${prefix} are gone`,
    ]);
    expect(mailer.sent[0]!.text).toContain('Dosa Hut no longer answers from them.');

    // The site is back: read in full again (nothing left to reuse), every page ok.
    site.set(prefix, home);
    const calls = deps.llm.embedRequests.length;
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'ready',
      chunks: 3,
    });
    expect(deps.llm.embedRequests.slice(calls).flatMap((r) => r.input)).toHaveLength(3);
    const back = await pagesOf(tenantId, source.id);
    expect(back.map((p) => [p.status, p.goneAt])).toEqual([
      ['ok', null],
      ['ok', null],
      ['ok', null],
    ]);
    expect((await gonePagesOf(h.db, tenantId, [source.id])).get(source.id)).toBeUndefined();

    // One page goes again: that is news, so the owners hear about that page alone.
    site.set(`${prefix}/offers`, { status: 410, html: 'gone' });
    await readAgain(deps, tenantId, source.id);
    await expect(housekeeping(tenantId, mailer)).resolves.toMatchObject({ emailed: 1 });
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]!.subject).toBe(`Dosa Hut: a page of 127.0.0.1:${port}${prefix} is gone`);
    expect(mailer.sent[1]!.text).toContain(`${prefix}/offers (gone since `);
    expect(mailer.sent[1]!.text).not.toContain(`${prefix}/hours`);
  });

  it('a site read before pages were remembered keeps its pieces when its start page goes, as any failed read does', async () => {
    const tenantId = await createTestTenant(h.db);
    const deps = reader();
    const { start, prefix } = shopSite();
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: start });
    await ingestSource(deps, { tenantId, sourceId: source.id });
    // As a site read before migration 0027 is: pieces, but no pages.
    await withTenant(h.db, tenantId, (tx) =>
      tx.delete(kbPages).where(eq(kbPages.sourceId, source.id)),
    );
    site.set(prefix, { status: 404, html: 'not found' });
    await expect(readAgain(deps, tenantId, source.id)).resolves.toEqual({
      status: 'failed',
      error: 'The site answered 404.',
    });
    expect(await chunksOf(tenantId, source.id)).toHaveLength(3);
    expect(await goneNotices(tenantId)).toEqual([]);
  });

  it('a first read of an address that is not found just fails, as before', async () => {
    const tenantId = await createTestTenant(h.db);
    const source = await addWebsiteSource(h.db, tenantId, tenantId, {
      url: `${base}/no-such-shop`,
    });
    await expect(ingestSource(reader(), { tenantId, sourceId: source.id })).resolves.toEqual({
      status: 'failed',
      error: 'The site answered 404.',
    });
    expect(await pagesOf(tenantId, source.id)).toEqual([]);
  });
});

/** Moves a source's last read and last change back by `days` (the trigger would undo it). */
async function backdate(sourceId: string, days: number, fields: { neverRead?: boolean } = {}) {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    await client.query(
      `UPDATE kb_sources
          SET updated_at = now() - make_interval(days => $2),
              last_synced_at = CASE WHEN $3 THEN NULL ELSE now() - make_interval(days => $2) END
        WHERE id = $1`,
      [sourceId, days, fields.neverRead ?? false],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

/** A website source in a given state, without reading it. */
async function website(
  tenantId: string,
  botId: string,
  state: {
    status: 'ready' | 'failed' | 'pending' | 'processing';
    daysAgo: number;
    neverRead?: boolean;
  },
) {
  const source = await addWebsiteSource(h.db, tenantId, botId, {
    url: `https://shop-${randomBytes(3).toString('hex')}.example/`,
  });
  await withTenant(h.db, tenantId, (tx) =>
    tx.update(kbSources).set({ status: state.status }).where(eq(kbSources.id, source.id)),
  );
  await backdate(source.id, state.daysAgo, { neverRead: state.neverRead ?? false });
  return source.id;
}

describe('the weekly job finds what is due', () => {
  it('only websites not read or tried for a week, of live bots in accounts that answer', async () => {
    const live = await createTestTenant(h.db, 'Live Shop');
    const due = await website(live, live, { status: 'ready', daysAgo: 8 });
    const failedLongAgo = await website(live, live, {
      status: 'failed',
      daysAgo: 9,
      neverRead: true,
    });
    // Not due: read yesterday, tried (and failed) an hour ago, waiting or being read.
    await website(live, live, { status: 'ready', daysAgo: 1 });
    await website(live, live, { status: 'failed', daysAgo: 0, neverRead: true });
    await website(live, live, { status: 'pending', daysAgo: 8 });
    await website(live, live, { status: 'processing', daysAgo: 8 });
    // Not a website.
    const text = await addTextSource(h.db, live, live, { title: 'Hours', text: '10 to 8.' });
    await withTenant(h.db, live, (tx) =>
      tx.update(kbSources).set({ status: 'ready' }).where(eq(kbSources.id, text.id)),
    );
    await backdate(text.id, 8);
    // A deleted bot's website.
    const deletedBot = await createTestBot(h.db, live, { name: 'Old Bot' });
    await website(live, deletedBot, { status: 'ready', daysAgo: 8 });
    await withTenant(h.db, live, (tx) =>
      tx
        .update(schema.bots)
        .set({ deletedAt: new Date(), status: 'paused' })
        .where(eq(schema.bots.id, deletedBot)),
    );
    // Accounts whose bots answer no one: suspended by Replyo, or closing.
    const suspended = await createTestTenant(h.db, 'Paused Shop');
    await website(suspended, suspended, { status: 'ready', daysAgo: 8 });
    await ops.query(
      `UPDATE tenants SET status = 'suspended', suspended_reason = 'test' WHERE id = $1`,
      [suspended],
    );
    const closing = await createTestTenant(h.db, 'Closing Shop');
    await website(closing, closing, { status: 'ready', daysAgo: 8 });
    await ops.query(`UPDATE tenants SET closes_at = now() + interval '30 days' WHERE id = $1`, [
      closing,
    ]);

    const before = new Date(Date.now() - WEEKLY_READS.dueAfterMs);
    const found = await findDueWebsites(pool, {
      before,
      limit: 50,
      onlyTenants: [live, suspended, closing],
    });
    // Oldest attempt first.
    expect(found).toEqual([
      { tenantId: live, sourceId: failedLongAgo },
      { tenantId: live, sourceId: due },
    ]);
    expect(await findDueWebsites(pool, { before, limit: 1, onlyTenants: [live] })).toHaveLength(1);

    // Marked to be read like "Read again" — once: then it isn't due any more.
    const started = await startWeeklyRead(h.db, live, due, before);
    expect(started).toMatchObject({ id: due, status: 'pending', revision: 1 });
    await expect(startWeeklyRead(h.db, live, due, before)).resolves.toBeUndefined();
    expect(await findDueWebsites(pool, { before, limit: 50, onlyTenants: [live] })).toEqual([
      { tenantId: live, sourceId: failedLongAgo },
    ]);
  });

  it("doesn't take a website its owner has just asked to read again", async () => {
    const tenantId = await createTestTenant(h.db);
    const sourceId = await website(tenantId, tenantId, { status: 'ready', daysAgo: 8 });
    const before = new Date(Date.now() - WEEKLY_READS.dueAfterMs);
    expect(await findDueWebsites(pool, { before, onlyTenants: [tenantId] })).toHaveLength(1);
    // The owner's "Read again" lands between the look and the mark.
    await resyncSource(h.db, tenantId, sourceId);
    await expect(startWeeklyRead(h.db, tenantId, sourceId, before)).resolves.toBeUndefined();
    const [source] = await withTenant(h.db, tenantId, (tx) =>
      tx
        .select({ revision: kbSources.revision })
        .from(kbSources)
        .where(and(eq(kbSources.id, sourceId), eq(kbSources.status, 'pending'))),
    );
    expect(source?.revision).toBe(1);
  });
});
