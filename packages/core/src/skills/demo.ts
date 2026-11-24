import { DEMO_BOTS, withTenant, type Db } from '@replyo/db';
import { importProductCsv } from './products.js';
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

/** Demo Store's catalog: what its description says it sells, with prices in rupees. */
export const DEMO_PRODUCTS_CSV = [
  'Name,SKU,Price,Stock,URL,Description',
  'Blue cotton kurta,K-101,"₹1,299.00",12,https://demostore.example/k-101,Hand-block printed cotton; sizes S to XXL',
  'Silk kurta,K-201,"₹2,499",3,https://demostore.example/k-201,Festive silk kurta with a mandarin collar',
  'Linen kurta,K-301,"₹1,599",0,https://demostore.example/k-301,Breathable linen for summer',
  'Cotton t-shirt,T-101,₹499,40,https://demostore.example/t-101,Plain crew-neck t-shirt in 6 colours',
  'Printed dupatta,D-101,₹699,15,https://demostore.example/d-101,Mulmul cotton dupatta',
  'Leather wallet,A-101,₹899,8,https://demostore.example/a-101,Slim bifold wallet',
].join('\n');

/** Returns the handles of the bots it set up. Safe to run again. */
export async function seedDemoSkills(db: Db): Promise<string[]> {
  const seeded: string[] = [];
  for (const bot of DEMO_BOTS) {
    const hours = (DEMO_HOURS as Record<string, (typeof DEMO_HOURS)['demo-store']>)[bot.handle];
    if (!hours) continue;
    const current = await withTenant(db, bot.tenantId, (tx) => getSkillSettings(tx, bot.id));
    if (!current.hours) {
      await setOpeningHours(db, bot.tenantId, bot.id, hours);
      seeded.push(bot.handle);
    }
    // The customer-care demo gets a product catalog (search_products), once.
    if (bot.template === 'support' && !current.hasProducts) {
      await importProductCsv(db, bot.tenantId, Buffer.from(DEMO_PRODUCTS_CSV, 'utf8'));
      if (!seeded.includes(bot.handle)) seeded.push(bot.handle);
    }
  }
  return seeded;
}
