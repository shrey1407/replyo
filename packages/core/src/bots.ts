import { randomBytes } from 'node:crypto';
import { isUniqueViolation, schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, inArray, ne, notLike } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import type { BotProfile } from './ai/prompt.js';
import { WEB_TEST_PREFIX } from './identity.js';

const { bots, channels, contacts } = schema;

/**
 * Bots (D-050, D-051): an account has many; each has a type, settings and channels. A type is
 * a preset of skills, so most rules here are about what a type allows.
 */

export type Bot = typeof bots.$inferSelect;
export type BotTemplate = schema.BotTemplate;
export type BotSkills = schema.BotSkills;
export const BOT_TEMPLATES = schema.BOT_TEMPLATES;
export const TEMPLATE_PRESETS = schema.TEMPLATE_PRESETS;

export type BotErrorCode =
  | 'invalid_input'
  | 'handle_taken'
  | 'handle_locked'
  | 'not_found'
  | 'whatsapp_not_allowed'
  | 'general_knowledge_not_allowed';

/** A problem the owner can fix. Messages are safe to show. */
export class BotError extends Error {
  constructor(
    readonly code: BotErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BotError';
  }
}

export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** "Kurta Corner!" → "kurta-corner-3f9a2c": readable, and unlikely to be taken. */
export function suggestHandle(name: string): string {
  const slug =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/, '') || 'bot';
  return `${slug}-${randomBytes(3).toString('hex')}`;
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === '' ? null : value));

const SkillsInput = z
  .object({
    handoff: z.boolean(),
    tickets: z.boolean(),
    orders: z.boolean(),
    leads: z.boolean(),
    // Also what the bookings settings' "enabled" sets (core/bookings/setup.ts).
    bookings: z.boolean(),
  })
  .partial()
  .strict();

const fields = {
  name: z.string().trim().min(1).max(80),
  handle: z.string().regex(HANDLE_PATTERN, 'use 3–40 lowercase letters, digits and hyphens'),
  template: z.enum(BOT_TEMPLATES),
  description: text(2000).nullable(),
  instructions: text(2000).nullable(),
  tone: text(200).nullable(),
  language: z.enum(['auto', 'en', 'hi']),
  greeting: text(500).nullable(),
  fallbackContact: text(300).nullable(),
  grounded: z.boolean(),
  skills: SkillsInput,
  healthTopics: z.boolean(),
  dailyBudgetMicroUsd: z.number().int().min(0).max(1_000_000_000),
  status: z.enum(['draft', 'live', 'paused']),
};

export const CreateBotInput = z
  .object(fields)
  .partial()
  .required({ name: true, template: true })
  .strict();
export type CreateBotInput = z.input<typeof CreateBotInput>;

export const UpdateBotInput = z.object(fields).partial().strict();
export type UpdateBotInput = z.input<typeof UpdateBotInput>;

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new BotError(
      'invalid_input',
      `${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`,
    );
  }
  return result.data;
}

/** Only start-from-scratch bots may answer from general knowledge (D-050). */
function checkGrounding(template: BotTemplate, grounded: boolean) {
  if (!grounded && template !== 'custom') {
    throw new BotError(
      'general_knowledge_not_allowed',
      'Only start-from-scratch bots may answer from general knowledge.',
    );
  }
}

/** WhatsApp only takes bots about the owner's own business (Meta's rule, D-050). */
export function assertChannelAllowed(bot: Pick<Bot, 'template'>, type: 'telegram' | 'whatsapp') {
  if (type === 'whatsapp' && bot.template === 'custom') {
    throw new BotError(
      'whatsapp_not_allowed',
      "Start-from-scratch bots can't use WhatsApp: Meta only allows bots about your own business there.",
    );
  }
}

const handleTaken = (err: unknown) => isUniqueViolation(err, 'bots_handle_key');

export async function createBot(
  db: Db,
  tenantId: string,
  input: CreateBotInput,
  /** Runs first inside the transaction: the plan's room for bots (D-111), without a race. */
  guard?: (tx: TenantTx) => Promise<void>,
): Promise<Bot> {
  const data = parse(CreateBotInput, input);
  const preset = TEMPLATE_PRESETS[data.template];
  const grounded = data.grounded ?? preset.grounded;
  checkGrounding(data.template, grounded);
  try {
    return await withTenant(db, tenantId, async (tx) => {
      await guard?.(tx);
      const [bot] = await tx
        .insert(bots)
        .values({
          ...data,
          tenantId,
          handle: data.handle ?? suggestHandle(data.name),
          grounded,
          skills: { ...preset.skills, ...data.skills },
        })
        .returning();
      return bot!;
    });
  } catch (err) {
    if (handleTaken(err)) throw new BotError('handle_taken', 'That handle is taken.');
    throw err;
  }
}

export async function getBot(tx: TenantTx, botId: string): Promise<Bot | undefined> {
  const [bot] = await tx.select().from(bots).where(eq(bots.id, botId));
  return bot;
}

/**
 * Whether a bot's handle is fixed for good (D-074, D-119). The handle is in every link the bot
 * gives out (its chat link and QR code, its privacy page), and no other bot may ever answer at
 * a link someone already has. A draft answers no one but its team's test chat, so nobody else
 * can have its link yet: its handle stays free. It is fixed once the bot has been live (a bot
 * never becomes a draft again), once it has been connected to Telegram or WhatsApp, or once
 * anyone outside its team has talked to it.
 */
export async function handleLockedIn(
  tx: TenantTx,
  bot: Pick<Bot, 'id' | 'status'>,
): Promise<boolean> {
  if (bot.status !== 'draft') return true;
  const [connected] = await tx
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.botId, bot.id), ne(channels.type, 'web')))
    .limit(1);
  if (connected) return true;
  const [outsider] = await tx
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        inArray(
          contacts.channelId,
          tx.select({ id: channels.id }).from(channels).where(eq(channels.botId, bot.id)),
        ),
        notLike(contacts.externalId, `${WEB_TEST_PREFIX}%`),
      ),
    )
    .limit(1);
  return outsider !== undefined;
}

/**
 * Changing a bot's type re-applies that type's preset (skills and grounding) unless the update
 * says otherwise. Content, channels and history stay (EC-Q01). A deleted bot can't be changed —
 * least of all made live again: the row is locked like deleteBot locks it, so an update racing a
 * delete waits for it and then finds the bot gone. The same lock keeps a handle change and going
 * live in order, so a handle can't move under a link that has just gone out (D-119).
 */
export async function updateBot(
  db: Db,
  tenantId: string,
  botId: string,
  input: UpdateBotInput,
): Promise<Bot> {
  const data = parse(UpdateBotInput, input);
  try {
    return await withTenant(db, tenantId, async (tx) => {
      const [current] = await tx.select().from(bots).where(eq(bots.id, botId)).for('update');
      if (!current || current.deletedAt) throw new BotError('not_found', 'No such bot.');
      // "Has been live" must stay a fact, or a bot could step back to free its handle.
      if (data.status === 'draft' && current.status !== 'draft') {
        throw new BotError(
          'invalid_input',
          "A bot that has been live can't become a draft again. Pause it instead.",
        );
      }
      if (
        data.handle !== undefined &&
        data.handle !== current.handle &&
        (await handleLockedIn(tx, current))
      ) {
        throw new BotError(
          'handle_locked',
          "This bot has been live or connected, so people may already have its link: its handle can't change now. Its name still can.",
        );
      }
      const template = data.template ?? current.template;
      const typeChanged = template !== current.template;
      const preset = TEMPLATE_PRESETS[template];
      const grounded = data.grounded ?? (typeChanged ? preset.grounded : current.grounded);
      checkGrounding(template, grounded);
      // Bookings are in no type's preset and have their own setup: a new type keeps them.
      const kept =
        current.skills.bookings === undefined ? {} : { bookings: current.skills.bookings };
      const skills = typeChanged
        ? { ...preset.skills, ...kept, ...data.skills }
        : { ...current.skills, ...data.skills };

      if (template === 'custom') {
        const [whatsapp] = await tx
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.botId, botId),
              eq(channels.type, 'whatsapp'),
              ne(channels.status, 'disconnected'),
            ),
          );
        if (whatsapp) assertChannelAllowed({ template }, 'whatsapp');
      }

      const [bot] = await tx
        .update(bots)
        .set({ ...data, template, grounded, skills })
        .where(eq(bots.id, botId))
        .returning();
      return bot!;
    });
  } catch (err) {
    if (handleTaken(err)) throw new BotError('handle_taken', 'That handle is taken.');
    throw err;
  }
}

/** What the AI is told about a bot (ARCHITECTURE §6, "Prompt layout"). */
export function botProfile(bot: Bot): BotProfile {
  return {
    name: bot.name,
    template: bot.template,
    description: bot.description,
    instructions: bot.instructions,
    tone: bot.tone,
    language: bot.language,
    grounded: bot.grounded,
    healthTopics: bot.healthTopics,
    handoff: bot.skills.handoff === true,
    fallbackContact: bot.fallbackContact,
    skills: bot.skills,
  };
}

/** All bots of an account, oldest first. */
export function listBots(db: Db, tenantId: string): Promise<Bot[]> {
  return withTenant(db, tenantId, (tx) => tx.select().from(bots).orderBy(bots.createdAt));
}

/**
 * The account behind a public handle — the one bot lookup made before an account is known,
 * through a narrow database function (like the webhook lookups).
 */
export async function resolveBotHandle(
  pool: pg.Pool,
  handle: string,
): Promise<{ tenantId: string; botId: string; status: string } | undefined> {
  if (!HANDLE_PATTERN.test(handle)) return undefined;
  const { rows } = await pool.query<{ tenant_id: string; bot_id: string; status: string }>(
    'SELECT tenant_id, bot_id, status FROM resolve_bot_handle($1)',
    [handle],
  );
  const row = rows[0];
  return row && { tenantId: row.tenant_id, botId: row.bot_id, status: row.status };
}
