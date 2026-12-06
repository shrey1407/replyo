import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, count, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { OpeningHours } from '../skills/hours.js';
import { getSkillSettings } from '../skills/settings.js';
import { AdvanceInput, advanceOf, advanceProblem, NO_ADVANCE, type Advance } from './advance.js';
import { BookingError } from './errors.js';
import {
  bookingView,
  resourceView,
  serviceView,
  type ResourceView,
  type ServiceView,
} from './views.js';

const {
  bookingResources,
  bookingServiceResources,
  bookingServices,
  bookingSettings,
  bookings,
  bots,
} = schema;

/**
 * A bot's booking setup (docs/BOOKINGS.md §2, §7): its settings, what gets busy (resources) and
 * what customers book (services). Owners and admins change it from the dashboard; everything is
 * checked here, strictly, so the dashboard and any other caller get the same rules.
 *
 * `active` decides whether a resource or service is offered. Removing one (DELETE) switches it
 * off and notes when (archived_at); switching it on again (PATCH active) brings it back, with the
 * services it was part of. Bookings already made keep pointing at it either way.
 */

/** §2's settings, with their defaults: what a bot without a settings row uses. */
export interface BookingRules {
  windowDays: number;
  minNoticeMinutes: number;
  holdMinutes: number;
  cancelDeadlineMinutes: number;
  maxActivePerCustomer: number;
  approvalRequired: boolean;
  /**
   * Milestone 2 (§11): a customer who cancels at least this long before the start gets the
   * whole advance back; later, it is kept.
   */
  refundDeadlineMinutes: number;
  /** Milestone 3 (§15): a reminder 24 hours before. */
  remindDayBefore: boolean;
  /** Milestone 3 (§15): a reminder this many hours before (0–12; 0: none). */
  remindHoursBefore: number;
}

export const DEFAULT_BOOKING_RULES: Readonly<BookingRules> = {
  windowDays: 14,
  minNoticeMinutes: 60,
  holdMinutes: 10,
  cancelDeadlineMinutes: 120,
  maxActivePerCustomer: 2,
  approvalRequired: false,
  refundDeadlineMinutes: 1_440,
  remindDayBefore: true,
  remindHoursBefore: 2,
};

/** Keeps a bot's setup a size its slots can be worked out from quickly. */
export const BOOKING_SETUP_LIMITS = {
  resources: 30,
  services: 50,
  resourcesPerService: 20,
} as const;

/** The settings as the dashboard reads and writes them; `timezone` is read-only. */
export interface BookingSettingsView extends BookingRules {
  /** The bot offers bookings: its `bookings` skill. */
  enabled: boolean;
  /** The bot's time zone (its opening hours', else the account's). */
  timezone: string;
}

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new BookingError('invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  return result.data;
}

export async function bookingRules(tx: TenantTx, botId: string): Promise<BookingRules> {
  const [row] = await tx.select().from(bookingSettings).where(eq(bookingSettings.botId, botId));
  if (!row) return { ...DEFAULT_BOOKING_RULES };
  return {
    windowDays: row.windowDays,
    minNoticeMinutes: row.minNoticeMinutes,
    holdMinutes: row.holdMinutes,
    cancelDeadlineMinutes: row.cancelDeadlineMinutes,
    maxActivePerCustomer: row.maxActivePerCustomer,
    approvalRequired: row.approvalRequired,
    refundDeadlineMinutes: row.refundDeadlineMinutes,
    remindDayBefore: row.remindDayBefore,
    remindHoursBefore: row.remindHoursBefore,
  };
}

/** A live (not deleted) bot of the account, locked when asked; not_found otherwise. */
async function liveBot(tx: TenantTx, botId: string, lock = false) {
  const query = tx
    .select({ id: bots.id, skills: bots.skills })
    .from(bots)
    .where(and(eq(bots.id, botId), isNull(bots.deletedAt)));
  const [bot] = lock ? await query.for('update') : await query;
  if (!bot) throw new BookingError('not_found', 'That bot was not found.');
  return bot;
}

async function settingsView(
  tx: TenantTx,
  botId: string,
  enabled: boolean,
): Promise<BookingSettingsView> {
  // One query after another: a transaction is one connection.
  const rules = await bookingRules(tx, botId);
  const { timezone } = await getSkillSettings(tx, botId);
  return { enabled, ...rules, timezone };
}

/**
 * Everything the bot's Bookings tab shows: the settings, the bot's own opening hours (a resource
 * without hours of its own uses them), and every resource and service — switched-off and removed
 * ones too (active false), so they can be switched on again.
 */
export async function getBookingSetup(
  db: Db,
  tenantId: string,
  botId: string,
): Promise<{
  settings: BookingSettingsView;
  botHours: OpeningHours | null;
  resources: ResourceView[];
  services: ServiceView[];
}> {
  return withTenant(db, tenantId, async (tx) => {
    const bot = await liveBot(tx, botId);
    const settings = await settingsView(tx, botId, bot.skills.bookings === true);
    const { hours } = await getSkillSettings(tx, botId);
    const resources = await tx
      .select()
      .from(bookingResources)
      .where(eq(bookingResources.botId, botId))
      .orderBy(asc(bookingResources.createdAt), asc(bookingResources.id));
    const services = await tx
      .select()
      .from(bookingServices)
      .where(eq(bookingServices.botId, botId))
      .orderBy(asc(bookingServices.createdAt), asc(bookingServices.id));
    const links = await serviceLinks(
      tx,
      services.map((s) => s.id),
    );
    return {
      settings,
      botHours: hours ?? null,
      resources: resources.map(resourceView),
      services: services.map((s) => serviceView(s, links.get(s.id) ?? [])),
    };
  });
}

/** Each service's resources, in the order they were added (switched off or not). */
async function serviceLinks(tx: TenantTx, serviceIds: string[]): Promise<Map<string, string[]>> {
  const links = new Map<string, string[]>();
  if (serviceIds.length === 0) return links;
  const rows = await tx
    .select({ serviceId: bookingServiceResources.serviceId, resourceId: bookingResources.id })
    .from(bookingServiceResources)
    .innerJoin(bookingResources, eq(bookingResources.id, bookingServiceResources.resourceId))
    .where(inArray(bookingServiceResources.serviceId, serviceIds))
    .orderBy(asc(bookingResources.createdAt), asc(bookingResources.id));
  for (const row of rows)
    links.set(row.serviceId, [...(links.get(row.serviceId) ?? []), row.resourceId]);
  return links;
}

const minutes = (min: number, max: number) => z.number().int().min(min).max(max);

/** PUT /booking-setup/settings: every field of §2. */
export const BookingSettingsInput = z
  .object({
    enabled: z.boolean(),
    windowDays: minutes(1, 90),
    minNoticeMinutes: minutes(0, 2_880),
    holdMinutes: minutes(2, 30),
    cancelDeadlineMinutes: minutes(0, 10_080),
    maxActivePerCustomer: minutes(1, 10),
    approvalRequired: z.boolean(),
    // Milestone 2 (§11). Optional, so a form from before it keeps the bot's value.
    refundDeadlineMinutes: minutes(0, 10_080).optional(),
    // Milestone 3 (§15). Left out: as they were (on, 2 hours, for a bot that never set them).
    remindDayBefore: z.boolean().optional(),
    remindHoursBefore: minutes(0, 12).optional(),
    // Read-only (it comes from the bot's opening hours): a form may send back what it was given;
    // it is never saved from here.
    timezone: z.string().max(64).optional(),
  })
  .strict();

/**
 * Saves the settings, and turns the bot's `bookings` skill on or off with them: the chat's
 * booking tools are offered exactly while it is on.
 */
export async function saveBookingSettings(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
): Promise<BookingSettingsView> {
  const {
    enabled,
    timezone: _readOnly,
    refundDeadlineMinutes,
    ...given
  } = parse(BookingSettingsInput, input);
  const rules = {
    ...given,
    ...(refundDeadlineMinutes === undefined ? {} : { refundDeadlineMinutes }),
  };
  return withTenant(db, tenantId, async (tx) => {
    const bot = await liveBot(tx, botId, true);
    await tx
      .insert(bookingSettings)
      .values({ tenantId, botId, ...rules })
      .onConflictDoUpdate({
        target: [bookingSettings.tenantId, bookingSettings.botId],
        set: rules,
      });
    if ((bot.skills.bookings === true) !== enabled) {
      await tx
        .update(bots)
        .set({ skills: { ...bot.skills, bookings: enabled } })
        .where(eq(bots.id, botId));
    }
    return settingsView(tx, botId, enabled);
  });
}

const Name = z.string().trim().min(1).max(80);

/**
 * A resource's own hours: the same shape as the bot's (core/skills/hours.ts), always read in the
 * bot's time zone, so any time zone given here is dropped.
 */
const ResourceHours = OpeningHours.nullable().transform((hours) => {
  if (!hours) return null;
  const { timezone: _ignored, ...rest } = hours;
  return rest;
});

/** POST /booking-resources. */
export const ResourceInput = z
  .object({ name: Name, hours: ResourceHours, active: z.boolean().optional() })
  .strict();
/** PATCH /booking-resources/:id: any of the same fields. */
export const ResourceChange = z
  .object({ name: Name, hours: ResourceHours, active: z.boolean() })
  .partial()
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Nothing to change.');

async function resourceOf(tx: TenantTx, botId: string, resourceId: string, lock = false) {
  const query = tx
    .select()
    .from(bookingResources)
    .where(and(eq(bookingResources.id, resourceId), eq(bookingResources.botId, botId)));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new BookingError('not_found', 'That resource was not found.');
  return row;
}

export async function createResource(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
): Promise<ResourceView> {
  const data = parse(ResourceInput, input);
  return withTenant(db, tenantId, async (tx) => {
    await liveBot(tx, botId, true);
    const [existing] = await tx
      .select({ n: count() })
      .from(bookingResources)
      .where(and(eq(bookingResources.botId, botId), isNull(bookingResources.archivedAt)));
    if ((existing?.n ?? 0) >= BOOKING_SETUP_LIMITS.resources) {
      throw new BookingError(
        'invalid_input',
        `A bot can have up to ${BOOKING_SETUP_LIMITS.resources} resources.`,
      );
    }
    const [row] = await tx
      .insert(bookingResources)
      .values({
        tenantId,
        botId,
        name: data.name,
        hours: data.hours,
        ...(data.active === undefined ? {} : { active: data.active }),
      })
      .returning();
    return resourceView(row!);
  });
}

export async function updateResource(
  db: Db,
  tenantId: string,
  botId: string,
  resourceId: string,
  input: unknown,
): Promise<ResourceView> {
  const data = parse(ResourceChange, input);
  return withTenant(db, tenantId, async (tx) => {
    await resourceOf(tx, botId, resourceId, true);
    const [row] = await tx
      .update(bookingResources)
      // Switched on again: no longer removed.
      .set({ ...data, ...(data.active === true ? { archivedAt: null } : {}) })
      .where(eq(bookingResources.id, resourceId))
      .returning();
    return resourceView(row!);
  });
}

/**
 * Removes a resource (switched off, and archived_at says when; its bookings keep pointing at it,
 * and switching it on again brings it back). Refused while customers' bookings ahead still keep
 * it busy: the owner cancels or moves them first, and sees which ones in the answer.
 */
export async function archiveResource(
  db: Db,
  tenantId: string,
  botId: string,
  resourceId: string,
  now: Date = new Date(),
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const resource = await resourceOf(tx, botId, resourceId, true);
    const ahead = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.resourceId, resourceId),
          eq(bookings.kind, 'booking'),
          inArray(bookings.status, ['pending_approval', 'pending_payment', 'confirmed', 'held']),
          gt(bookings.busyUntil, now),
          // A hold whose time has passed holds nothing.
          sql`(${bookings.status} <> 'held' OR ${bookings.holdExpiresAt} > ${now})`,
        ),
      )
      .orderBy(asc(bookings.startsAt))
      .limit(50);
    if (ahead.length > 0) {
      throw new BookingError(
        'has_bookings',
        `${resource.name} has bookings ahead. Cancel or move them first.`,
        ahead.map((b) => bookingView(b, resource.name)),
      );
    }
    await tx
      .update(bookingResources)
      .set({ archivedAt: now, active: false })
      .where(eq(bookingResources.id, resourceId));
  });
}

const Fields = {
  name: Name,
  description: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .transform((value) => (value ? value : null)),
  durationMinutes: minutes(5, 1_440),
  stepMinutes: minutes(5, 1_440),
  bufferMinutes: minutes(0, 1_440),
  // Paise (EC-E12): ₹1,200 is 120000. At most ₹1 crore.
  pricePaise: z.number().int().min(0).max(1_000_000_000),
  resourceIds: z
    .array(z.uuid())
    .min(1, 'pick at least one resource that can do it')
    .max(BOOKING_SETUP_LIMITS.resourcesPerService),
  active: z.boolean(),
  // Milestone 2 (§11): what a chat booking pays online to be confirmed. Default none.
  advance: AdvanceInput,
};

/** POST /booking-services. */
export const ServiceInput = z
  .object(Fields)
  .partial({ description: true, active: true, advance: true })
  .strict();
/** PATCH /booking-services/:id: any of the same fields. */
export const ServiceChange = z
  .object(Fields)
  .partial()
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Nothing to change.');

/** The resources must be this bot's own (one switched off is offered once it is on again). */
async function checkResources(tx: TenantTx, botId: string, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  const found = await tx
    .select({ id: bookingResources.id })
    .from(bookingResources)
    .where(and(inArray(bookingResources.id, unique), eq(bookingResources.botId, botId)));
  if (found.length !== unique.length) {
    throw new BookingError('invalid_input', "resourceIds: one of them isn't this bot's resource.");
  }
  return unique;
}

async function linkResources(
  tx: TenantTx,
  tenantId: string,
  botId: string,
  serviceId: string,
  resourceIds: string[],
) {
  await tx.delete(bookingServiceResources).where(eq(bookingServiceResources.serviceId, serviceId));
  await tx
    .insert(bookingServiceResources)
    .values(resourceIds.map((resourceId) => ({ tenantId, botId, serviceId, resourceId })));
}

/** The advance as stored, after checking it suits the price (Razorpay takes nothing under ₹1). */
function advanceColumns(pricePaise: number, advance: Advance) {
  const problem = advanceProblem(pricePaise, advance);
  if (problem) throw new BookingError('invalid_input', problem);
  return { advanceKind: advance.kind, advanceValue: advance.value };
}

export async function createService(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
): Promise<ServiceView> {
  const { resourceIds, advance, ...fields } = parse(ServiceInput, input);
  const data = { ...fields, ...advanceColumns(fields.pricePaise, advance ?? NO_ADVANCE) };
  return withTenant(db, tenantId, async (tx) => {
    await liveBot(tx, botId, true);
    const [existing] = await tx
      .select({ n: count() })
      .from(bookingServices)
      .where(and(eq(bookingServices.botId, botId), isNull(bookingServices.archivedAt)));
    if ((existing?.n ?? 0) >= BOOKING_SETUP_LIMITS.services) {
      throw new BookingError(
        'invalid_input',
        `A bot can have up to ${BOOKING_SETUP_LIMITS.services} services.`,
      );
    }
    const ids = await checkResources(tx, botId, resourceIds);
    const [row] = await tx
      .insert(bookingServices)
      .values({ tenantId, botId, ...data, description: data.description ?? null })
      .returning();
    await linkResources(tx, tenantId, botId, row!.id, ids);
    return serviceView(row!, (await serviceLinks(tx, [row!.id])).get(row!.id) ?? []);
  });
}

async function serviceOf(tx: TenantTx, botId: string, serviceId: string) {
  const [row] = await tx
    .select()
    .from(bookingServices)
    .where(and(eq(bookingServices.id, serviceId), eq(bookingServices.botId, botId)))
    .for('update');
  if (!row) throw new BookingError('not_found', 'That service was not found.');
  return row;
}

/** Bookings already made keep the name and price they were made with. */
export async function updateService(
  db: Db,
  tenantId: string,
  botId: string,
  serviceId: string,
  input: unknown,
): Promise<ServiceView> {
  const { resourceIds, advance, ...fields } = parse(ServiceChange, input);
  return withTenant(db, tenantId, async (tx) => {
    const current = await serviceOf(tx, botId, serviceId);
    // A new price, a new advance, or both: the advance must still suit the price.
    const data =
      advance !== undefined || fields.pricePaise !== undefined
        ? {
            ...fields,
            ...advanceColumns(
              fields.pricePaise ?? current.pricePaise,
              advance ?? advanceOf(current),
            ),
          }
        : fields;
    if (resourceIds) {
      await linkResources(
        tx,
        tenantId,
        botId,
        serviceId,
        await checkResources(tx, botId, resourceIds),
      );
    }
    const [row] =
      Object.keys(data).length > 0
        ? await tx
            .update(bookingServices)
            // Switched on again (a removed service restored): no longer removed.
            .set({ ...data, ...(data.active === true ? { archivedAt: null } : {}) })
            .where(eq(bookingServices.id, serviceId))
            .returning()
        : await tx.select().from(bookingServices).where(eq(bookingServices.id, serviceId));
    return serviceView(row!, (await serviceLinks(tx, [serviceId])).get(serviceId) ?? []);
  });
}

/**
 * Removes a service (switched off; archived_at says when, and PATCH active brings it back).
 * Bookings already made keep their copied name and price.
 */
export async function archiveService(
  db: Db,
  tenantId: string,
  botId: string,
  serviceId: string,
  now: Date = new Date(),
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    await serviceOf(tx, botId, serviceId);
    await tx
      .update(bookingServices)
      .set({ archivedAt: now, active: false })
      .where(eq(bookingServices.id, serviceId));
  });
}
