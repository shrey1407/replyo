import { randomBytes } from 'node:crypto';
import { uuidv7 } from '../packages/shared/src/index.js';
import { schema, withTenant, type Db } from '../packages/db/src/index.js';

type BotTemplate = (typeof schema.BOT_TEMPLATES)[number];

/** Settings for a test bot; anything left out gets the type's preset (D-050). */
export interface TestBotOptions {
  template?: BotTemplate;
  name?: string;
  description?: string;
  fallbackContact?: string;
  healthTopics?: boolean;
  /** Live unless said (a bot can't become a draft again later, D-119). */
  status?: 'draft' | 'live' | 'paused';
}

/** A unique public handle for a test bot. */
export const testHandle = () => `t-${randomBytes(6).toString('hex')}`;

/** Adds a bot to an account, through RLS like the app would. Returns its ID. */
export async function createTestBot(
  db: Db,
  tenantId: string,
  options: TestBotOptions = {},
  id: string = uuidv7(),
): Promise<string> {
  const template = options.template ?? 'support';
  const preset = schema.TEMPLATE_PRESETS[template];
  await withTenant(db, tenantId, (tx) =>
    tx.insert(schema.bots).values({
      id,
      tenantId,
      name: options.name ?? 'Test Bot',
      handle: testHandle(),
      template,
      grounded: preset.grounded,
      skills: preset.skills,
      description: options.description,
      fallbackContact: options.fallbackContact,
      healthTopics: options.healthTopics ?? false,
      status: options.status,
    }),
  );
  return id;
}

/**
 * Creates a throwaway account for a test, through RLS like the app would, with one bot whose
 * ID is the account's ID (as migration 0007 gives every Phase 1 business). The bot is a
 * customer-care bot unless the options say otherwise.
 */
export async function createTestTenant(
  db: Db,
  name = 'Test Shop',
  bot: TestBotOptions = {},
): Promise<string> {
  const id = uuidv7();
  await withTenant(db, id, (tx) => tx.insert(schema.tenants).values({ id, name }));
  await createTestBot(db, id, { name, ...bot }, id);
  return id;
}
