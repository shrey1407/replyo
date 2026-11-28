import { findDueWebsites, startWeeklyRead, WEEKLY_READS } from '@replyo/core';
import type { Db } from '@replyo/db';
import { enqueueIngest, type Queues } from '@replyo/queue';
import type pg from 'pg';

/**
 * The weekly re-read of websites (`recrawl-sources`, core/knowledge/recrawl.ts), one step at a
 * time. Each step queues the next few due websites, as "Read again" would; while more may be
 * due, the job puts itself back on the queue for WEEKLY_READS.pauseMs (jobs.ts) — like a send
 * waiting out a rate limit, it holds no worker meanwhile, so housekeeping goes on as usual.
 *
 * A step adds nothing while the reading queue still has a batch waiting: weekly reads go at the
 * speed the workers read them, and an owner's own "Read again" never waits behind more than one
 * batch of them. However big the install, nothing reads every site at once.
 */

/** Sundays at 04:00 in India: the quietest hours for chats. */
export const WEEKLY_READS_SCHEDULE = { pattern: '0 4 * * 0', tz: 'Asia/Kolkata' } as const;

export interface WeeklyReadsStep {
  queued: number;
  /** More may be due: run another step after the pause. */
  more: boolean;
}

export async function queueWeeklyReads(
  deps: { db: Db; pool: pg.Pool; queues: Pick<Queues, 'ingest'> },
  options: { batch?: number; onlyTenants?: readonly string[] } = {},
): Promise<WeeklyReadsStep> {
  const batch = options.batch ?? WEEKLY_READS.batch;
  if ((await deps.queues.ingest.getWaitingCount()) >= batch) return { queued: 0, more: true };
  const before = new Date(Date.now() - WEEKLY_READS.dueAfterMs);
  const due = await findDueWebsites(deps.pool, {
    before,
    limit: batch,
    ...(options.onlyTenants ? { onlyTenants: options.onlyTenants } : {}),
  });
  let queued = 0;
  for (const { tenantId, sourceId } of due) {
    // Saved first (D-003): if queuing fails, the reconciler finds it pending and queues it.
    const source = await startWeeklyRead(deps.db, tenantId, sourceId, before);
    if (!source) continue; // read by its owner meanwhile
    await enqueueIngest(deps.queues, { tenantId, sourceId, revision: source.revision });
    queued += 1;
  }
  return { queued, more: due.length === batch };
}
