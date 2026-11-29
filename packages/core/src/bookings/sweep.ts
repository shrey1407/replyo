import type { Db } from '@replyo/db';
import type pg from 'pg';
import { clearOldOffers, declineUnhandled, expireHold } from './bookings.js';

/**
 * The bookings' minute job in the worker (docs/BOOKINGS.md §3, §5): holds whose time has passed
 * are marked expired (they already stopped keeping anyone out: every insert expires the ones in
 * its way first), bookings nobody approved by their start minus the minimum notice are declined
 * and their customers told, and slot labels past their 15 minutes are cleared. One look across
 * accounts finds the work (IDs only, migration 0029's bookings_work); each piece is then done
 * inside its own account.
 */

export interface BookingSweepDependencies {
  pool: pg.Pool;
  db: Db;
  logger: { warn(obj: object, msg?: string): void };
}

export interface BookingSweepResult {
  expired: number;
  declined: number;
  offersCleared: number;
  /** Customer messages queued (declines): the worker puts them on the send queue. */
  sends: { tenantId: string; messageId: string }[];
}

export async function sweepBookings(
  deps: BookingSweepDependencies,
  options: { onlyTenants?: readonly string[]; limit?: number; now?: () => Date } = {},
): Promise<BookingSweepResult> {
  const now = options.now?.() ?? new Date();
  const { rows } = await deps.pool.query<{ kind: string; tenant_id: string; id: string }>(
    // Some accounts only (tests share a database): filtered before the limit.
    'SELECT kind, tenant_id, id FROM bookings_work($1, $2::uuid[])',
    [options.limit ?? 200, options.onlyTenants ? [...options.onlyTenants] : null],
  );
  const done: BookingSweepResult = { expired: 0, declined: 0, offersCleared: 0, sends: [] };
  for (const row of rows) {
    try {
      if (row.kind === 'expire_hold') {
        if (await expireHold(deps.db, row.tenant_id, row.id, now)) done.expired += 1;
      } else if (row.kind === 'decline') {
        const result = await declineUnhandled(deps.db, row.tenant_id, row.id, now);
        if (result.declined) done.declined += 1;
        for (const messageId of result.sends)
          done.sends.push({ tenantId: row.tenant_id, messageId });
      } else if (row.kind === 'old_offers') {
        done.offersCleared += await clearOldOffers(deps.db, row.tenant_id, now);
      }
    } catch (err) {
      // IDs only: the next minute tries again.
      deps.logger.warn({ err, kind: row.kind, id: row.id }, 'bookings sweep step failed');
    }
  }
  return done;
}
