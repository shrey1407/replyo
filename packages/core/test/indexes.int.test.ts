/**
 * Indexes for what deletes and pages through an account's rows (migration 0026): a chat or a
 * person deleted (retention, erasure) finds every row that points at them by an index, the
 * retention purge finds an account's old webhook copies by one, and the export reads each of
 * its tables a page at a time by (tenant_id, id) — never by walking every account's rows.
 */
import { createPool } from '@replyo/db';
import { afterAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { EXPORT_DATASETS } from '../src/index.js';

const pool = createPool(testUrls.app, {
  applicationName: 'test-indexes',
  max: 1,
  onError: () => {},
});
afterAll(() => pool.end());

describe('indexes (0026)', () => {
  it('every foreign key that follows a deleted chat, person or message has an index', async () => {
    // The key's columns lead a valid index (in any order); a partial one only skips NULLs of
    // the key, which the cascade never looks for.
    const { rows } = await pool.query<{ table: string; key: string }>(`
      SELECT c.conrelid::regclass::text AS table, c.conname AS key
        FROM pg_constraint c
       WHERE c.contype = 'f' AND c.confdeltype IN ('c', 'n')
         AND c.confrelid::regclass::text IN ('conversations', 'contacts', 'messages')
         AND NOT EXISTS (
           SELECT 1 FROM pg_index i
            WHERE i.indrelid = c.conrelid AND i.indisvalid
              AND (SELECT array_agg(k ORDER BY k)
                     FROM unnest((string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)]) k)
                  = (SELECT array_agg(k ORDER BY k) FROM unnest(c.conkey) k)
              AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) IN (
                     SELECT format('(%s IS NOT NULL)', a.attname) FROM pg_attribute a
                      WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))))
       ORDER BY 1, 2`);
    expect(rows).toEqual([]);
  });

  it('every table the export pages through has a (tenant_id, id) index', async () => {
    const tables = EXPORT_DATASETS.map((d) => d.table);
    const { rows } = await pool.query<{ table: string }>(
      `SELECT t AS table FROM unnest($1::text[]) t
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_index i
            JOIN pg_attribute a0 ON a0.attrelid = i.indrelid AND a0.attnum = i.indkey[0]
            JOIN pg_attribute a1 ON a1.attrelid = i.indrelid AND a1.attnum = i.indkey[1]
           WHERE i.indrelid = t::regclass AND i.indisvalid AND i.indpred IS NULL
             AND a0.attname = 'tenant_id' AND a1.attname = 'id')`,
      [tables],
    );
    expect(tables.length).toBeGreaterThan(10);
    expect(rows).toEqual([]);
  });

  it("finds an account's webhook copies by age", async () => {
    const { rows } = await pool.query<{ name: string }>(
      `SELECT indexrelid::regclass::text AS name FROM pg_index
        WHERE indrelid = 'webhook_events'::regclass AND indisvalid AND indpred IS NULL
          AND indkey[0] = (SELECT attnum FROM pg_attribute
                            WHERE attrelid = 'webhook_events'::regclass AND attname = 'tenant_id')
          AND indkey[1] = (SELECT attnum FROM pg_attribute
                            WHERE attrelid = 'webhook_events'::regclass AND attname = 'received_at')`,
    );
    expect(rows).toEqual([{ name: 'webhook_events_tenant_received_idx' }]);
  });
});
