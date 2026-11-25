/**
 * Typed view of billing's tables (Phase 6, D-110, D-111): the plans, an account's Razorpay
 * subscriptions, and the webhook deliveries already acted on. schema.ts re-exports everything
 * here. The SQL in ../migrations (0022) is the source of truth (D-010); a test fails if the
 * two ever disagree.
 */
import { uuidv7 } from '@replyo/shared';
import { boolean, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** What an account may use: bots, AI replies a month, team members. Global; demo prices. */
export const plans = pgTable('plans', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  pricePaise: integer('price_paise').notNull(),
  botsMax: integer('bots_max').notNull(),
  aiRepliesMax: integer('ai_replies_max').notNull(),
  membersMax: integer('members_max').notNull(),
  razorpayPlanId: text('razorpay_plan_id'),
  sort: integer('sort').notNull().default(0),
});

/** An account's subscriptions on Razorpay, newest last. Razorpay's IDs only, no payer details. */
export const subscriptions = pgTable('subscriptions', {
  id: uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7()),
  tenantId: uuid('tenant_id').notNull(),
  planId: text('plan_id').notNull(),
  razorpaySubscriptionId: text('razorpay_subscription_id').notNull(),
  status: text('status').notNull(),
  shortUrl: text('short_url'),
  currentStart: timestamp('current_start', { withTimezone: true }),
  currentEnd: timestamp('current_end', { withTimezone: true }),
  paidCount: integer('paid_count').notNull().default(0),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  cancelsAtCycleEnd: boolean('cancels_at_cycle_end').notNull().default(false),
  createdBy: uuid('created_by'),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Razorpay webhook deliveries acted on, by event ID. Global; no payload is kept. */
export const razorpayEvents = pgTable('razorpay_events', {
  eventId: text('event_id').primaryKey(),
  event: text('event').notNull(),
  razorpaySubscriptionId: text('razorpay_subscription_id'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});
