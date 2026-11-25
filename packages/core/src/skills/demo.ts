import { DEMO_BOTS, withTenant, type Db } from '@replyo/db';
import { orderSourceStatus } from './orders/connector.js';
import { importOrderCsv } from './orders/csv.js';
import { importProductCsv } from './products.js';
import { getSkillSettings, setAlertEmail, setOpeningHours } from './settings.js';

/**
 * What the demo bots need for their skills (local development only, like the rest of the
 * seed): opening hours that match their own descriptions, Demo Store's catalog and orders, and
 * where Demo Academy's leads are emailed. Never overwrites what an owner set.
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

/**
 * Orders of the example shop's pretend customers (examples/shop/lib/users.ts), so a customer
 * logged in there gets "where is my order?" answered with no phone step: the shop's identity
 * token vouches for their phone and email. Some orders match by the phone, some by the email.
 * Undated, so they always count as recent.
 */
export const DEMO_ORDERS_CSV = [
  'Order Number,Phone,Email,Status,Courier,Tracking URL,Items',
  // Asha Verma
  '#1042,+91 98123 45678,,Shipped,Delhivery,https://track.example/AWB1042,Indigo cotton kurta',
  '#1044,,asha@example.com,Out for delivery,Delhivery,https://track.example/AWB1044,Block-print kurta',
  // Ravi Kumar
  '#1043,,ravi@example.com,Packed,,,"Linen kurta, sand"',
  // Meera Iyer
  '#1045,+91 98450 12345,,Shipped,Blue Dart,https://track.example/BD1045,Festive silk kurta',
  '#1046,,meera@example.com,Delivered,,,Indigo cotton kurta',
].join('\n');

/** Where Demo Academy's new leads are emailed: Mailpit catches it locally. */
export const DEMO_ALERT_EMAIL = 'owner@demoacademy.example';

/**
 * Returns the handles of the bots it set up. Safe to run again. Demo Store's orders need the
 * pepper the worker matches customers with (IDENTITY_HASH_PEPPER, D-083); without it they're
 * left out.
 */
export async function seedDemoSkills(db: Db, options: { pepper?: string } = {}): Promise<string[]> {
  const seeded = new Set<string>();
  for (const bot of DEMO_BOTS) {
    const current = await withTenant(db, bot.tenantId, (tx) => getSkillSettings(tx, bot.id));
    const hours = (DEMO_HOURS as Record<string, (typeof DEMO_HOURS)['demo-store']>)[bot.handle];
    if (hours && !current.hours) {
      await setOpeningHours(db, bot.tenantId, bot.id, hours);
      seeded.add(bot.handle);
    }
    if (bot.template === 'support') {
      // The customer-care demo gets a product catalog (search_products), once.
      if (!current.hasProducts) {
        await importProductCsv(db, bot.tenantId, Buffer.from(DEMO_PRODUCTS_CSV, 'utf8'));
        seeded.add(bot.handle);
      }
      // And the example shop's orders, unless the account already reads orders from somewhere.
      if (options.pepper && !(await orderSourceStatus(db, bot.tenantId))) {
        await importOrderCsv(db, bot.tenantId, Buffer.from(DEMO_ORDERS_CSV, 'utf8'), {
          pepper: options.pepper,
        });
        seeded.add(bot.handle);
      }
    }
    // The lead-capture demo emails its owner about every new lead (D-088).
    if (bot.template === 'leads' && !current.alertEmail) {
      await setAlertEmail(db, bot.tenantId, bot.id, DEMO_ALERT_EMAIL);
      seeded.add(bot.handle);
    }
  }
  return [...seeded];
}
