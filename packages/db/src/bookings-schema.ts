/**
 * Typed view of the bookings' tables (migration 0029, docs/BOOKINGS.md), kept apart from
 * schema.ts like the skills' tables. schema.ts re-exports everything here. The SQL in
 * ../migrations is the source of truth (D-010); a test fails if the two ever disagree.
 */
import { uuidv7 } from '@replyo/shared';
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

/** How a bot takes bookings (§2); missing means the defaults. On or off is the bot's skill. */
export const bookingSettings = pgTable('booking_settings', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  windowDays: integer('window_days').notNull().default(14),
  minNoticeMinutes: integer('min_notice_minutes').notNull().default(60),
  holdMinutes: integer('hold_minutes').notNull().default(10),
  cancelDeadlineMinutes: integer('cancel_deadline_minutes').notNull().default(120),
  maxActivePerCustomer: integer('max_active_per_customer').notNull().default(2),
  approvalRequired: boolean('approval_required').notNull().default(false),
  /** Milestone 2 (0030): a cancellation this long before the start gets the advance back. */
  refundDeadlineMinutes: integer('refund_deadline_minutes').notNull().default(1440),
  // Milestone 3 (§15, migration 0031): a reminder 24 hours before, and one this many hours before.
  remindDayBefore: boolean('remind_day_before').notNull().default(true),
  remindHoursBefore: integer('remind_hours_before').notNull().default(2),
  ...timestamps,
});

/** What gets busy: a turf, a court, a doctor. `hours` null: the bot's own opening hours. */
export const bookingResources = pgTable('booking_resources', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  name: text('name').notNull(),
  /** Checked by the app (core/skills/hours.ts), read in the bot's time zone. */
  hours: jsonb('hours').$type<Record<string, unknown>>(),
  active: boolean('active').notNull().default(true),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  ...timestamps,
});

/** A service's advance (0030, §11): none, the full price, fixed paise, or a percentage. */
export const ADVANCE_KINDS = ['none', 'full', 'fixed', 'percent'] as const;
export type AdvanceKind = (typeof ADVANCE_KINDS)[number];

/** What a customer books: a duration, a start step, a buffer after it, a price in paise. */
export const bookingServices = pgTable('booking_services', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  durationMinutes: integer('duration_minutes').notNull(),
  stepMinutes: integer('step_minutes').notNull(),
  bufferMinutes: integer('buffer_minutes').notNull().default(0),
  pricePaise: bigint('price_paise', { mode: 'number' }).notNull().default(0),
  /** fixed: paise; percent: 1–100; none and full: null. */
  advanceKind: text('advance_kind', { enum: ADVANCE_KINDS }).notNull().default('none'),
  advanceValue: bigint('advance_value', { mode: 'number' }),
  active: boolean('active').notNull().default(true),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  ...timestamps,
});

/** Which resources can do a service (both of the same bot). */
export const bookingServiceResources = pgTable('booking_service_resources', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  serviceId: uuid('service_id').notNull(),
  resourceId: uuid('resource_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const BOOKING_KINDS = ['booking', 'block'] as const;
export const BOOKING_STATUSES = [
  'held',
  'pending_payment',
  'pending_approval',
  'confirmed',
  'completed',
  'no_show',
  'cancelled',
  'expired',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
/**
 * The statuses that keep a slot busy (a held one only until its hold runs out; one waiting for
 * its payment until the worker has asked Razorpay and let it go).
 */
export const BUSY_STATUSES = ['held', 'pending_payment', 'pending_approval', 'confirmed'] as const;
/** A booking's advance, summed up from its payments (0030, §13). */
export const PAYMENT_STATUSES = [
  'none',
  'awaiting',
  'paid',
  'refund_pending',
  'refunded',
  'refund_failed',
  'kept',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const BOOKING_SOURCES = ['chat', 'dashboard'] as const;
export const CANCELLED_BY = ['customer', 'team', 'system'] as const;
/**
 * How a reminder went (§15, migration 0031): a message in their chat, or why not — WhatsApp's 24
 * hours had passed and no template is set, or their chat can't take one now.
 */
export const REMINDER_OUTCOMES = ['sent', 'no_template', 'not_allowed'] as const;
export type ReminderOutcome = (typeof REMINDER_OUTCOMES)[number];

/** A booking or a block (kind 'block': the owner closed the resource, no customer). */
export const bookings = pgTable('bookings', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  kind: text('kind', { enum: BOOKING_KINDS }).notNull(),
  status: text('status', { enum: BOOKING_STATUSES }).notNull(),
  /** BK- and 4 characters without 0, O, 1 or I; bookings only. */
  reference: text('reference'),
  serviceId: uuid('service_id'),
  serviceName: text('service_name'),
  resourceId: uuid('resource_id').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  /** The end plus the service's buffer. */
  busyUntil: timestamp('busy_until', { withTimezone: true }).notNull(),
  holdExpiresAt: timestamp('hold_expires_at', { withTimezone: true }),
  pricePaise: bigint('price_paise', { mode: 'number' }),
  conversationId: uuid('conversation_id'),
  contactId: uuid('contact_id'),
  customerName: text('customer_name'),
  customerPhone: text('customer_phone'),
  phoneVerified: boolean('phone_verified').notNull().default(false),
  note: text('note'),
  blockReason: text('block_reason'),
  source: text('source', { enum: BOOKING_SOURCES }).notNull(),
  createdBy: uuid('created_by'),
  movedFrom: uuid('moved_from'),
  customerNotified: boolean('customer_notified'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: text('cancel_reason'),
  cancelledBy: text('cancelled_by', { enum: CANCELLED_BY }),
  /** Milestone 2 (0030): the advance, worked out when the slot was held. 0: none. */
  advancePaise: bigint('advance_paise', { mode: 'number' }).notNull().default(0),
  paymentStatus: text('payment_status', { enum: PAYMENT_STATUSES }).notNull().default('none'),
  /** The Razorpay payment link sent for it, and its address. */
  paymentLinkId: text('payment_link_id'),
  paymentLinkUrl: text('payment_link_url'),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  /** When the customer was told that cancelling now keeps the advance. */
  cancelWarnedAt: timestamp('cancel_warned_at', { withTimezone: true }),
  // Milestone 3 (§15, migration 0031): each reminder dealt with once — when, how it went, and
  // the message it became; and when the owners heard it has waited 30 minutes for approval.
  dayReminderAt: timestamp('day_reminder_at', { withTimezone: true }),
  dayReminder: text('day_reminder', { enum: REMINDER_OUTCOMES }),
  dayReminderMessageId: uuid('day_reminder_message_id'),
  hoursReminderAt: timestamp('hours_reminder_at', { withTimezone: true }),
  hoursReminder: text('hours_reminder', { enum: REMINDER_OUTCOMES }),
  hoursReminderMessageId: uuid('hours_reminder_message_id'),
  approvalAlertedAt: timestamp('approval_alerted_at', { withTimezone: true }),
  ...timestamps,
});

/** One offered slot, as a chat's label (S1…) points at it. */
export interface OfferedSlot {
  label: string;
  serviceId: string;
  /** ISO 8601. */
  startsAt: string;
  /** The resources free for it when offered, best first. */
  resourceIds: string[];
  /** ISO 8601: 15 minutes after it was offered. */
  expiresAt: string;
}

/** The slots a chat was just shown, by label, for 15 minutes. */
export const bookingSlotOffers = pgTable('booking_slot_offers', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  slots: jsonb('slots').$type<OfferedSlot[]>().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ...timestamps,
});

// ---- Milestone 2: the advance (migration 0030, docs/BOOKINGS.md §11–§14) ----

/** The business's own Razorpay account, one per Replyo account; secrets sealed (D-044). */
export const bookingPaymentAccounts = pgTable('booking_payment_accounts', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  provider: text('provider', { enum: ['razorpay'] })
    .notNull()
    .default('razorpay'),
  /** Names the account in its webhook's address; never the tenant's ID. */
  publicId: text('public_id').notNull(),
  keyId: text('key_id').notNull(),
  keySecretCiphertext: bytea('key_secret_ciphertext').notNull(),
  webhookSecretCiphertext: bytea('webhook_secret_ciphertext').notNull(),
  keyVersion: integer('key_version').notNull(),
  mode: text('mode', { enum: ['test'] })
    .notNull()
    .default('test'),
  status: text('status', { enum: ['ok', 'failing'] })
    .notNull()
    .default('ok'),
  lastError: text('last_error'),
  connectedBy: uuid('connected_by'),
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  ...timestamps,
});

export const BOOKING_PAYMENT_STATUSES = [
  'captured',
  'refund_pending',
  'refunded',
  'refund_failed',
] as const;
export const REFUND_REASONS = [
  'customer_cancelled',
  'team_cancelled',
  'booking_gone',
  'slot_taken',
  'double_payment',
  'manual',
] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

/** A payment Replyo believed (Razorpay's API said captured): kept, or refunded. */
export const bookingPayments = pgTable('booking_payments', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  provider: text('provider', { enum: ['razorpay'] })
    .notNull()
    .default('razorpay'),
  providerPaymentId: text('provider_payment_id').notNull(),
  paymentLinkId: text('payment_link_id'),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  status: text('status', { enum: BOOKING_PAYMENT_STATUSES }).notNull(),
  refundReason: text('refund_reason', { enum: REFUND_REASONS }),
  refundId: text('refund_id'),
  refundedPaise: bigint('refunded_paise', { mode: 'number' }).notNull().default(0),
  refundAttempts: integer('refund_attempts').notNull().default(0),
  nextRefundAt: timestamp('next_refund_at', { withTimezone: true }),
  lastError: text('last_error'),
  paidAt: timestamp('paid_at', { withTimezone: true }).notNull(),
  refundedAt: timestamp('refunded_at', { withTimezone: true }),
  ...timestamps,
});

/** Razorpay's webhook deliveries to an account, by event ID: each acted on once. */
export const bookingPaymentEvents = pgTable('booking_payment_events', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  eventId: text('event_id').notNull(),
  event: text('event').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---- Milestone 3 (§15, migration 0031) ----

/** What an account sends WhatsApp templates for. */
export const TEMPLATE_PURPOSES = ['booking_reminder', 'booking_update'] as const;
export type TemplatePurpose = (typeof TEMPLATE_PURPOSES)[number];

/**
 * The WhatsApp templates an account set up (approved at Meta under a name and a language), per
 * purpose: the reminder before a booking, and the team's approve / decline / cancel.
 */
export const whatsappTemplates = pgTable('whatsapp_templates', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  purpose: text('purpose', { enum: TEMPLATE_PURPOSES }).notNull(),
  name: text('name').notNull(),
  language: text('language').notNull(),
  ...timestamps,
});
