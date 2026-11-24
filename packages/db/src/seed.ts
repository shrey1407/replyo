import type { Db } from './pool.js';
import { sql } from 'drizzle-orm';
import { tenants } from './schema.js';
import { withTenant } from './tenant.js';

/**
 * Demo businesses for local development. Fixed IDs, so they are easy to find and the
 * seed is safe to run again. Their Telegram bots are connected in Phase 1.
 */
export const DEMO_TENANTS = [
  {
    id: '0193a8b0-0000-7000-8000-000000000001',
    name: 'Demo Store',
    businessType: 'd2c',
    settings: {
      description:
        'Demo Store sells cotton kurtas, t-shirts and accessories online. Delivery across India in 3-5 working days. Cash on delivery on orders under Rs 5,000. Returns within 7 days of delivery.',
      tone: 'friendly',
    },
  },
  {
    id: '0193a8b0-0000-7000-8000-000000000002',
    name: 'Demo Clinic',
    businessType: 'clinic',
    settings: {
      description:
        'Demo Clinic is a family clinic in Bengaluru, open Monday to Saturday, 9 am to 7 pm. Appointments by phone or at the front desk; walk-ins are welcome before 5 pm.',
      tone: 'calm and reassuring',
    },
  },
] as const;

/** Runs as the app role, through withTenant — the seed obeys the same RLS rules as the app. */
export async function seedDemoData(db: Db): Promise<void> {
  for (const tenant of DEMO_TENANTS) {
    await withTenant(db, tenant.id, async (tx) => {
      // Fills in demo settings that are missing; anything already set is kept.
      await tx
        .insert(tenants)
        .values(tenant)
        .onConflictDoUpdate({
          target: tenants.id,
          set: { settings: sql`excluded.settings || ${tenants.settings}` },
        });
    });
  }
}
