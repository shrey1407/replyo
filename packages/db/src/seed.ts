import { sql } from 'drizzle-orm';
import type { Db } from './pool.js';
import { bots, TEMPLATE_PRESETS, tenants } from './schema.js';
import { withTenant } from './tenant.js';

/**
 * Demo accounts for local development, each with one demo bot. Fixed IDs (a demo bot's ID is
 * its account's ID, as migration 0007 gives every Phase 1 business), so they're easy to find
 * and the seed is safe to run again.
 */
export const DEMO_TENANTS = [
  { id: '0193a8b0-0000-7000-8000-000000000001', name: 'Demo Store' },
  { id: '0193a8b0-0000-7000-8000-000000000002', name: 'Demo Clinic' },
  { id: '0193a8b0-0000-7000-8000-000000000003', name: 'Demo Academy' },
] as const;

export const DEMO_BOTS = [
  {
    id: DEMO_TENANTS[0].id,
    tenantId: DEMO_TENANTS[0].id,
    name: 'Demo Store',
    handle: 'demo-store',
    template: 'support',
    description:
      'Demo Store sells cotton kurtas, t-shirts and accessories online. Delivery across India in 3-5 working days. Cash on delivery on orders under Rs 5,000. Returns within 7 days of delivery.',
    tone: 'friendly',
    fallbackContact: 'help@demostore.example or +91 80 4000 1234 (10 am to 7 pm)',
    healthTopics: false,
  },
  {
    id: DEMO_TENANTS[1].id,
    tenantId: DEMO_TENANTS[1].id,
    name: 'Demo Clinic',
    handle: 'demo-clinic',
    template: 'qa',
    description:
      'Demo Clinic is a family clinic in Bengaluru, open Monday to Saturday, 9 am to 7 pm. Appointments by phone or at the front desk; walk-ins are welcome before 5 pm.',
    tone: 'calm and reassuring',
    fallbackContact: 'the front desk on +91 80 4000 5678',
    healthTopics: true,
  },
  {
    // A lead-capture bot, tried on its shareable link page (README, "Handoffs and leads").
    id: DEMO_TENANTS[2].id,
    tenantId: DEMO_TENANTS[2].id,
    name: 'Demo Academy',
    handle: 'demo-academy',
    template: 'leads',
    description:
      'Demo Academy teaches spoken English in Bengaluru, in weekday evening and weekend batches, in class or online. A free demo class every Saturday at 11 am.',
    tone: 'warm and encouraging',
    fallbackContact: 'admissions@demoacademy.example or +91 80 4000 9012',
    healthTopics: false,
  },
] as const;

/** Runs as the app role, through withTenant — the seed obeys the same RLS rules as the app. */
export async function seedDemoData(db: Db): Promise<void> {
  for (const tenant of DEMO_TENANTS) {
    await withTenant(db, tenant.id, (tx) =>
      // Given a plan by Replyo (D-111): the demo accounts are never billed.
      tx
        .insert(tenants)
        .values({ ...tenant, planId: 'demo', billingState: 'comp' })
        .onConflictDoNothing(),
    );
  }
  for (const bot of DEMO_BOTS) {
    const preset = TEMPLATE_PRESETS[bot.template];
    await withTenant(db, bot.tenantId, (tx) =>
      tx
        .insert(bots)
        .values({ ...bot, grounded: preset.grounded, skills: preset.skills })
        .onConflictDoUpdate({
          target: bots.id,
          // Fills in what's missing; anything already set (say, from the CLI) is kept. Migration
          // 0007 named an existing demo bot after its business plus a random suffix: give it
          // its demo handle.
          set: {
            handle: sql`CASE WHEN ${bots.handle} LIKE ${`${bot.handle}-%`} THEN excluded.handle ELSE ${bots.handle} END`,
            description: sql`coalesce(${bots.description}, excluded.description)`,
            tone: sql`coalesce(${bots.tone}, excluded.tone)`,
            fallbackContact: sql`coalesce(${bots.fallbackContact}, excluded.fallback_contact)`,
          },
        }),
    );
  }
}
