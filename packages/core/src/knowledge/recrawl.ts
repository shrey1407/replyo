import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type pg from 'pg';
import type { Source } from './sources.js';

const { kbSources } = schema;

/**
 * Websites are read again every week, by themselves (the worker's `recrawl-sources`, early on
 * Sunday in India, when chats are fewest). A changed page reaches the bot without anyone asking;
 * an unchanged site costs nothing, and a changed one only its changed text (ingest.ts). Pages
 * that have disappeared are told to the owners by email (pages.ts).
 *
 * The job reads a few sites at a time (WEEKLY_READS): it marks the next few due sites to be
 * read, queues their reads like "Read again" does, and comes back after a pause for the next
 * few, until none is due. It adds more only while the reading queue is nearly empty, so the
 * reads go at the speed the workers read them, and an owner's own "Read again" never waits
 * behind more than a handful of them.
 */

export const WEEKLY_READS = {
  /**
   * Due once its last read (or try) is this old. A little under a week, so a site read late in
   * last Sunday's run is due again in this Sunday's.
   */
  dueAfterMs: 6 * 24 * 3_600_000,
  /** Sites queued at a time. */
  batch: 10,
  /** The pause before the next few, and while the reading queue is still busy. */
  pauseMs: 60_000,
} as const;

/**
 * Website sources due for their weekly read, across accounts (IDs only, migration 0027): not
 * read or tried since `before`, idle, of a bot that isn't deleted, in an account whose bots
 * answer. Oldest attempt first.
 */
export async function findDueWebsites(
  pool: pg.Pool,
  options: { before: Date; limit?: number; onlyTenants?: readonly string[] },
): Promise<{ tenantId: string; sourceId: string }[]> {
  const { rows } = await pool.query<{ tenant_id: string; source_id: string }>(
    'SELECT tenant_id, source_id FROM due_website_sources($1, $2, $3::uuid[])',
    [
      options.before,
      options.limit ?? WEEKLY_READS.batch,
      options.onlyTenants ? [...options.onlyTenants] : null,
    ],
  );
  return rows.map((row) => ({ tenantId: row.tenant_id, sourceId: row.source_id }));
}

/**
 * Marks one due website to be read again — as "Read again" does (pending, a new revision for
 * its job) — but only if it is still due: an owner who started a read meanwhile keeps theirs.
 * Undefined when it isn't due any more.
 */
export async function startWeeklyRead(
  db: Db,
  tenantId: string,
  sourceId: string,
  before: Date,
): Promise<Source | undefined> {
  const [source] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(kbSources)
      .set({ status: 'pending', error: null, revision: sql`${kbSources.revision} + 1` })
      .where(
        and(
          eq(kbSources.id, sourceId),
          eq(kbSources.kind, 'website'),
          inArray(kbSources.status, ['ready', 'failed']),
          lt(kbSources.updatedAt, before),
        ),
      )
      .returning(),
  );
  return source;
}
