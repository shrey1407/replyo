/**
 * Typed view of the skills' tables (Phase 5: tools, orders, products, tickets, handoffs, leads),
 * kept apart from schema.ts so the parallel tracks touch that shared file as little as possible
 * (docs/TRACKS.md). schema.ts re-exports everything here. The SQL in ../migrations is the
 * source of truth (D-010); a test fails if the two ever disagree.
 */
import { uuidv7 } from '@replyo/shared';
import { integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

/** Settings only skills use, one row per bot: opening hours for now. */
export const skillSettings = pgTable('skill_settings', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  /** Checked by the app (core/skills/hours.ts). */
  hours: jsonb('hours').$type<Record<string, unknown>>(),
  ...timestamps,
});

export const TOOL_CALL_OUTCOMES = ['ok', 'invalid', 'limited', 'error', 'timeout'] as const;

/** Every tool call: which tool, how it went, how long — never the arguments or the result. */
export const toolCalls = pgTable('tool_calls', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  conversationId: uuid('conversation_id'),
  contactId: uuid('contact_id'),
  tool: text('tool').notNull(),
  outcome: text('outcome', { enum: TOOL_CALL_OUTCOMES }).notNull(),
  latencyMs: integer('latency_ms').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const TICKET_CATEGORIES = [
  'order',
  'delivery',
  'payment',
  'refund',
  'product',
  'account',
  'other',
] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high'] as const;

/** A problem the team follows up on; one open per chat (EC-F10). */
export const supportTickets = pgTable('support_tickets', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  number: integer('number').notNull(),
  summary: text('summary').notNull(),
  category: text('category', { enum: TICKET_CATEGORIES }).notNull(),
  priority: text('priority', { enum: TICKET_PRIORITIES }).notNull(),
  status: text('status', { enum: ['open', 'closed'] })
    .notNull()
    .default('open'),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  ...timestamps,
});
