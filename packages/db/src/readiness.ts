import type { ReadinessCheck } from '@replyo/shared';
import type pg from 'pg';
import { getSchemaVersion } from './migrations.js';

/**
 * Ready when the database answers and its schema is at least as new as this code needs.
 * "At least", not "exactly": migrations are backward compatible (expand → deploy →
 * contract), so old instances stay ready while a new schema rolls out.
 */
export function databaseReadinessCheck(pool: pg.Pool, requiredVersion: number): ReadinessCheck {
  return {
    name: 'database',
    check: async () => {
      const version = await getSchemaVersion(pool);
      if (version < requiredVersion) {
        throw new Error(`database schema is at ${version}, this code needs ${requiredVersion}`);
      }
    },
  };
}
