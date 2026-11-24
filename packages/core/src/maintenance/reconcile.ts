import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, lte, sql } from 'drizzle-orm';
import type pg from 'pg';

const { kbSources, messages } = schema;

/** Work to put back on the queues: IDs only, like every job (ARCHITECTURE §3). */
export interface StuckWork {
  events: { tenantId: string; eventId: string }[];
  aiTurns: { tenantId: string; conversationId: string; messageId: string }[];
  sends: { tenantId: string; messageId: string }[];
  /** Content saved but never read, or whose reading died midway (ARCHITECTURE §7). */
  ingests: { tenantId: string; sourceId: string; revision: number }[];
}

interface StuckRow {
  kind: 'event' | 'ai' | 'send' | 'sending' | 'ingest';
  tenant_id: string;
  id: string;
  conversation_id: string | null;
}

/**
 * Finds work that should be moving but isn't (ARCHITECTURE §4.1): events the queue lost,
 * unanswered messages, replies that never went out. Saving first (D-003) is what makes this
 * possible — Postgres knows everything that should happen, so Redis can lose jobs and nothing
 * is lost. Runs every minute; everything it returns is safe to queue again (D-005).
 */
export async function findStuckWork(
  deps: { pool: pg.Pool; db: Db },
  options: {
    limit?: number;
    waitSeconds?: number;
    sendingSeconds?: number;
    /** Only these businesses (tests share one database with other test files). */
    onlyTenants?: readonly string[];
  } = {},
): Promise<StuckWork> {
  const { limit = 500, waitSeconds = 120, sendingSeconds = 300, onlyTenants } = options;
  const { rows } = await deps.pool.query<StuckRow>(
    `SELECT kind, tenant_id, id, conversation_id
       FROM stuck_work($1, make_interval(secs => $2), make_interval(secs => $3))`,
    [limit, waitSeconds, sendingSeconds],
  );
  const work: StuckWork = { events: [], aiTurns: [], sends: [], ingests: [] };
  for (const row of rows) {
    if (onlyTenants && !onlyTenants.includes(row.tenant_id)) continue;
    switch (row.kind) {
      case 'event':
        work.events.push({ tenantId: row.tenant_id, eventId: row.id });
        break;
      case 'ai':
        work.aiTurns.push({
          tenantId: row.tenant_id,
          conversationId: row.conversation_id!,
          messageId: row.id,
        });
        break;
      case 'send':
        work.sends.push({ tenantId: row.tenant_id, messageId: row.id });
        break;
      case 'sending': {
        // Its worker died mid-call. We can't know whether the app got it, so it goes again:
        // a rare duplicate beats silence (D-006).
        const [reset] = await withTenant(deps.db, row.tenant_id, (tx) =>
          tx
            .update(messages)
            .set({ status: 'queued' })
            .where(
              and(
                eq(messages.id, row.id),
                eq(messages.status, 'sending'),
                lte(messages.updatedAt, sql`now() - make_interval(secs => ${sendingSeconds})`),
              ),
            )
            .returning({ id: messages.id }),
        );
        if (reset) work.sends.push({ tenantId: row.tenant_id, messageId: row.id });
        break;
      }
      case 'ingest': {
        // The job ID carries the content's revision, so look up the current one.
        const [source] = await withTenant(deps.db, row.tenant_id, (tx) =>
          tx
            .select({ revision: kbSources.revision })
            .from(kbSources)
            .where(eq(kbSources.id, row.id)),
        );
        if (source) {
          work.ingests.push({
            tenantId: row.tenant_id,
            sourceId: row.id,
            revision: source.revision,
          });
        }
        break;
      }
    }
  }
  return work;
}
