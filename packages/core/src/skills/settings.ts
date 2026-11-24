import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { OpeningHours } from './hours.js';

const { skillSettings, tenants } = schema;

/** What skills know about a bot beyond its own row: its opening hours, in its time zone. */
export interface SkillSettings {
  hours?: OpeningHours;
  /** The hours' own time zone, else the account's. */
  timezone: string;
}

/** A bot's skill settings. Stored hours that no longer parse count as none. */
export async function getSkillSettings(tx: TenantTx, botId: string): Promise<SkillSettings> {
  const [[row], [tenant]] = await Promise.all([
    tx.select().from(skillSettings).where(eq(skillSettings.botId, botId)),
    tx.select({ timezone: tenants.timezone }).from(tenants),
  ]);
  const parsed = row?.hours ? OpeningHours.safeParse(row.hours) : undefined;
  const hours = parsed?.success ? parsed.data : undefined;
  return { ...(hours ? { hours } : {}), timezone: hours?.timezone ?? tenant?.timezone ?? 'UTC' };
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
