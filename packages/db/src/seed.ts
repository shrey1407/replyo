import type { Db } from './pool.js';
import { tenants } from './schema.js';
import { withTenant } from './tenant.js';

/**
 * Demo businesses for local development. Fixed IDs, so they are easy to find and the
 * seed is safe to run again. Their Telegram bots are connected in Phase 1.
 */
export const DEMO_TENANTS = [
  { id: '0193a8b0-0000-7000-8000-000000000001', name: 'Demo Store', businessType: 'd2c' },
  { id: '0193a8b0-0000-7000-8000-000000000002', name: 'Demo Clinic', businessType: 'clinic' },
] as const;

/** Runs as the app role, through withTenant — the seed obeys the same RLS rules as the app. */
export async function seedDemoData(db: Db): Promise<void> {
  for (const tenant of DEMO_TENANTS) {
    await withTenant(db, tenant.id, async (tx) => {
      await tx.insert(tenants).values(tenant).onConflictDoNothing();
    });
  }
}
