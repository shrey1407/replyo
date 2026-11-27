import {
  createDb,
  createPool,
  schema,
  withTenant,
  type TenantTx,
} from '../packages/db/src/index.js';
import { TEST_DATABASE, testUrls } from '../test/support.js';

export { schema };

/**
 * Reads the stack's database inside one account, as the app does: the app role, under RLS.
 * It's this worktree's test database + `_e2e_web`, made fresh by test/e2e-stack.ts.
 */
export async function inAccount<T>(
  accountId: string,
  work: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const pool = createPool(testUrls.app.replace(/\/[^/]+$/, `/${TEST_DATABASE}_e2e_web`), {
    applicationName: 'replyo-e2e-check',
    max: 1,
    onError: () => {},
  });
  try {
    return await withTenant(createDb(pool), accountId, work);
  } finally {
    await pool.end();
  }
}
