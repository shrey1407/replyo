import { DEMO_BOTS, withTenant, type Db } from '@replyo/db';
import { getSkillSettings, setOpeningHours } from './settings.js';

/**
 * What the demo bots need for their skills (local development only, like the rest of the
 * seed): opening hours that match their own descriptions. Never overwrites what an owner set.
 */
export const DEMO_HOURS = {
  'demo-store': {
    timezone: 'Asia/Kolkata',
    weekly: Object.fromEntries(
      ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((day) => [day, [['10:00', '19:00']]]),
    ),
    holidays: [],
    special: [],
  },
  'demo-clinic': {
    timezone: 'Asia/Kolkata',
    weekly: Object.fromEntries(
      ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((day) => [day, [['09:00', '19:00']]]),
    ),
    holidays: [],
    special: [],
  },
} as const;

/** Returns the handles of the bots it set up. Safe to run again. */
export async function seedDemoSkills(db: Db): Promise<string[]> {
  const seeded: string[] = [];
  for (const bot of DEMO_BOTS) {
    const hours = (DEMO_HOURS as Record<string, (typeof DEMO_HOURS)['demo-store']>)[bot.handle];
    if (!hours) continue;
    const current = await withTenant(db, bot.tenantId, (tx) => getSkillSettings(tx, bot.id));
    if (current.hours) continue;
    await setOpeningHours(db, bot.tenantId, bot.id, hours);
    seeded.push(bot.handle);
  }
  return seeded;
}
