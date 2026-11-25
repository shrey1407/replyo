/**
 * Typed view of insights' and costs' tables (Phase 6, D-112, D-113): 👍/👎 on answers, the
 * nightly rollups, usage emails already sent, and WhatsApp's dated rupee prices. schema.ts
 * re-exports everything here. The SQL in ../migrations (0023) is the source of truth (D-010).
 */
import { uuidv7 } from '@replyo/shared';
import {
  bigint,
  boolean,
  date,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

/** 👍/👎 on an AI answer, from the web chat; one per message, the latest stands. */
export const messageFeedback = pgTable('message_feedback', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  messageId: uuid('message_id').notNull(),
  rating: text('rating', { enum: ['up', 'down'] }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One row per conversation and day with a customer message: the nightly rollup. */
export const conversationFacts = pgTable('conversation_facts', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  conversationId: uuid('conversation_id'),
  day: date('day', { mode: 'string' }).notNull(),
  botId: uuid('bot_id'),
  channelType: text('channel_type', { enum: ['telegram', 'whatsapp', 'web'] }).notNull(),
  firstCustomerAt: timestamp('first_customer_at', { withTimezone: true }).notNull(),
  firstReplySeconds: numeric('first_reply_seconds', { precision: 12, scale: 3 }),
  aiReplies: integer('ai_replies').notNull().default(0),
  agentReplies: integer('agent_replies').notNull().default(0),
  handedOff: boolean('handed_off').notNull().default(false),
  pickupSeconds: numeric('pickup_seconds', { precision: 12, scale: 3 }),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Costs per day, bot and app: the AI in millionths of a dollar, WhatsApp in rupees. */
export const dailyCosts = pgTable('daily_costs', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  day: date('day', { mode: 'string' }).notNull(),
  botId: uuid('bot_id'),
  channelType: text('channel_type', { enum: ['telegram', 'whatsapp', 'web', 'none'] }).notNull(),
  aiMicroUsd: bigint('ai_micro_usd', { mode: 'number' }).notNull().default(0),
  aiCalls: integer('ai_calls').notNull().default(0),
  aiReplies: integer('ai_replies').notNull().default(0),
  unpricedCalls: integer('unpriced_calls').notNull().default(0),
  waMessages: integer('wa_messages').notNull().default(0),
  waCharged: integer('wa_charged').notNull().default(0),
  waFreeTier: integer('wa_free_tier').notNull().default(0),
  waFreeOther: integer('wa_free_other').notNull().default(0),
  waInr: numeric('wa_inr', { precision: 14, scale: 4 }).notNull().default('0'),
  waUnrated: integer('wa_unrated').notNull().default(0),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Usage emails already sent (80 % and 100 % of a budget or a plan): each goes once. */
export const usageAlerts = pgTable('usage_alerts', {
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind', { enum: ['bot_budget', 'ai_replies'] }).notNull(),
  subjectId: uuid('subject_id').notNull(),
  period: text('period').notNull(),
  threshold: integer('threshold').notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
});

/** WhatsApp's price per delivered message, by category, in rupees, dated. Global. */
export const waRates = pgTable('wa_rates', {
  id: id(),
  market: text('market').notNull().default('IN'),
  category: text('category').notNull(),
  inrPerMessage: numeric('inr_per_message', { precision: 10, scale: 4 }).notNull(),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  source: text('source').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
