import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { OpeningHours } from './hours.js';

const { products, skillSettings, tenants } = schema;

/** What skills know about a bot beyond its own row: its opening hours, in its time zone. */
export interface SkillSettings {
  hours?: OpeningHours;
  /** The hours' own time zone, else the account's. */
  timezone: string;
  /** The account has a product catalog (search_products is offered). */
  hasProducts?: boolean;
}

/** A bot's skill settings. Stored hours that no longer parse count as none. */
export async function getSkillSettings(tx: TenantTx, botId: string): Promise<SkillSettings> {
  // One after another: queries on one transaction's connection can't overlap.
  const [row] = await tx.select().from(skillSettings).where(eq(skillSettings.botId, botId));
  const [tenant] = await tx.select({ timezone: tenants.timezone }).from(tenants);
  const [product] = await tx.select({ id: products.id }).from(products).limit(1);
  const parsed = row?.hours ? OpeningHours.safeParse(row.hours) : undefined;
  const hours = parsed?.success ? parsed.data : undefined;
  return {
    ...(hours ? { hours } : {}),
    timezone: hours?.timezone ?? tenant?.timezone ?? 'UTC',
    hasProducts: product !== undefined,
  };
}

/** Sets (or, with null, clears) a bot's opening hours. Throws a ZodError on a bad shape. */
export async function setOpeningHours(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
): Promise<OpeningHours | null> {
  const hours = input === null ? null : OpeningHours.parse(input);
  await withTenant(db, tenantId, (tx) =>
    tx
      .insert(skillSettings)
      .values({ tenantId, botId, hours })
      .onConflictDoUpdate({
        target: [skillSettings.tenantId, skillSettings.botId],
        set: { hours },
      }),
  );
  return hours;
}
