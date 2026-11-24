import { uuidv7 } from '../packages/shared/src/index.js';
import { schema, withTenant, type Db } from '../packages/db/src/index.js';

/** Creates a throwaway business for a test, through RLS like the app would. */
export async function createTestTenant(db: Db, name = 'Test Shop'): Promise<string> {
  const id = uuidv7();
  await withTenant(db, id, (tx) =>
    tx.insert(schema.tenants).values({ id, name, businessType: 'd2c' }),
  );
  return id;
}
