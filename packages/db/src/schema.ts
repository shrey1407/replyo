/**
 * Typed view of the tables, for queries. The source of truth is the hand-written SQL in
 * ../migrations (D-010); a test fails if the two ever disagree.
 */
import { uuidv7 } from '@replyo/shared';
import {
  bigint,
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

export const tenants = pgTable('tenants', {
  id: id(),
  name: text('name').notNull(),
  businessType: text('business_type', { enum: ['d2c', 'clinic', 'coaching', 'retail'] }).notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status', { enum: ['active', 'suspended', 'deleted'] })
    .notNull()
    .default('active'),
  ...timestamps,
});

export const channels = pgTable('channels', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  type: text('type', { enum: ['whatsapp', 'telegram'] }).notNull(),
  status: text('status', { enum: ['active', 'paused', 'error', 'disconnected'] })
    .notNull()
    .default('active'),
  displayName: text('display_name').notNull(),
  webhookKey: text('webhook_key'),
  connectedAt: timestamp('connected_at', { withTimezone: true }),
  ...timestamps,
});

export const whatsappAccounts = pgTable('whatsapp_accounts', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  channelType: text('channel_type', { enum: ['whatsapp'] })
    .notNull()
    .default('whatsapp'),
  phoneNumberId: text('phone_number_id').notNull(),
  wabaId: text('waba_id').notNull(),
  displayPhone: text('display_phone').notNull(),
  tokenCiphertext: bytea('token_ciphertext'),
  keyVersion: integer('key_version'),
  ...timestamps,
});

export const telegramBots = pgTable('telegram_bots', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  channelType: text('channel_type', { enum: ['telegram'] })
    .notNull()
    .default('telegram'),
  // Telegram IDs fit in 52 bits, so a JS number is exact.
  botUserId: bigint('bot_user_id', { mode: 'number' }).notNull(),
  username: text('username').notNull(),
  tokenCiphertext: bytea('token_ciphertext'),
  keyVersion: integer('key_version'),
  secretHash: bytea('secret_hash'),
  prevSecretHash: bytea('prev_secret_hash'),
  prevSecretValidUntil: timestamp('prev_secret_valid_until', { withTimezone: true }),
  transport: text('transport', { enum: ['webhook', 'polling'] })
    .notNull()
    .default('webhook'),
  pollOffset: bigint('poll_offset', { mode: 'number' }),
  lastDriftCheckAt: timestamp('last_drift_check_at', { withTimezone: true }),
  lastWebhookError: text('last_webhook_error'),
  ...timestamps,
});

/** Every table that belongs to a tenant. */
export const tenantTables = { tenants, channels, whatsappAccounts, telegramBots };
