import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export interface PoolOptions {
  /** Shows up in pg_stat_activity, so you can tell api, worker and jobs apart. */
  applicationName: string;
  max?: number;
  /** Per-statement limit: 5 s for the API, longer for workers (SECURITY.md §5). */
  statementTimeoutMs?: number;
  /** An idle connection can fail (e.g. the database restarts); without a listener Node would crash. */
  onError: (err: Error) => void;
}

export function createPool(connectionString: string, options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    application_name: options.applicationName,
    max: options.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: options.statementTimeoutMs ?? 5_000,
    idle_in_transaction_session_timeout: 10_000,
  });
  pool.on('error', options.onError);
  return pool;
}

export type Db = NodePgDatabase<typeof schema>;

export function createDb(pool: pg.Pool): Db {
  return drizzle({ client: pool, schema });
}
