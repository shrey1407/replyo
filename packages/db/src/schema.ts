/**
 * Typed view of the tables, for queries. The source of truth is the hand-written SQL in
 * ../migrations (D-010); a test fails if the two ever disagree.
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

/** An account: a business, a creator or a team. It can have many bots (D-051). */
export const tenants = pgTable('tenants', {
  id: id(),
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status', { enum: ['active', 'suspended', 'deleted'] })
    .notNull()
    .default('active'),
  ...timestamps,
});

export const BOT_TEMPLATES = ['qa', 'support', 'leads', 'custom'] as const;
export type BotTemplate = (typeof BOT_TEMPLATES)[number];

/** What a bot can do beyond answering (D-050). Missing means off. */
export interface BotSkills {
  handoff?: boolean;
  tickets?: boolean;
  orders?: boolean;
  leads?: boolean;
}

/**
 * What each bot type starts with (D-050): a type is only a preset, and owners can change the
 * skills later. Only start-from-scratch bots may answer from general knowledge.
 */
export const TEMPLATE_PRESETS: Record<BotTemplate, { grounded: boolean; skills: BotSkills }> = {
  qa: { grounded: true, skills: {} },
  support: { grounded: true, skills: { handoff: true, tickets: true, orders: true } },
  leads: { grounded: true, skills: { leads: true } },
  custom: { grounded: false, skills: {} },
};

/** One chatbot inside an account (D-051): its type, settings and, through channels, where it lives. */
export const bots = pgTable('bots', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  handle: text('handle').notNull(),
  template: text('template', { enum: BOT_TEMPLATES }).notNull(),
  description: text('description'),
  instructions: text('instructions'),
  tone: text('tone'),
  language: text('language', { enum: ['auto', 'en', 'hi'] })
    .notNull()
    .default('auto'),
  greeting: text('greeting'),
  fallbackContact: text('fallback_contact'),
  grounded: boolean('grounded').notNull().default(true),
  skills: jsonb('skills').$type<BotSkills>().notNull().default({}),
  healthTopics: boolean('health_topics').notNull().default(false),
  appearance: jsonb('appearance').$type<Record<string, unknown>>().notNull().default({}),
  allowedOrigins: text('allowed_origins').array().notNull().default([]),
  identitySecretCiphertext: bytea('identity_secret_ciphertext'),
  keyVersion: integer('key_version'),
  dailyBudgetMicroUsd: bigint('daily_budget_micro_usd', { mode: 'number' })
    .notNull()
    .default(2_000_000),
  status: text('status', { enum: ['draft', 'live', 'paused'] })
    .notNull()
    .default('live'),
  ...timestamps,
});

export const channels = pgTable('channels', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id').notNull(),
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
  appSecretCiphertext: bytea('app_secret_ciphertext'),
  verifyTokenHash: bytea('verify_token_hash'),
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
  pollLeaseOwner: text('poll_lease_owner'),
  pollLeaseExpiresAt: timestamp('poll_lease_expires_at', { withTimezone: true }),
  lastDriftCheckAt: timestamp('last_drift_check_at', { withTimezone: true }),
  lastWebhookError: text('last_webhook_error'),
  ...timestamps,
});

export const webhookEvents = pgTable('webhook_events', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  dedupKey: text('dedup_key').notNull(),
  payload: jsonb('payload').$type<unknown>().notNull(),
  status: text('status', { enum: ['received', 'processed', 'ignored', 'failed'] })
    .notNull()
    .default('received'),
  lastError: text('last_error'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
});

export const contacts = pgTable('contacts', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  externalId: text('external_id').notNull(),
  displayName: text('display_name'),
  username: text('username'),
  languageCode: text('language_code'),
  phoneE164: text('phone_e164'),
  phoneHash: bytea('phone_hash'),
  phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
  optedOutAt: timestamp('opted_out_at', { withTimezone: true }),
  blockedAt: timestamp('blocked_at', { withTimezone: true }),
  aiConsentAt: timestamp('ai_consent_at', { withTimezone: true }),
  consentNoticeVersion: integer('consent_notice_version'),
  consentPromptedAt: timestamp('consent_prompted_at', { withTimezone: true }),
  ...timestamps,
});

export const conversations = pgTable('conversations', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  botId: uuid('bot_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  externalChatId: text('external_chat_id').notNull(),
  source: text('source'),
  mode: text('mode', { enum: ['ai', 'human'] })
    .notNull()
    .default('ai'),
  status: text('status', { enum: ['open', 'resolved'] })
    .notNull()
    .default('open'),
  lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
  aiLeaseOwner: text('ai_lease_owner'),
  aiLeaseExpiresAt: timestamp('ai_lease_expires_at', { withTimezone: true }),
  ...timestamps,
});

export const MESSAGE_STATUSES = [
  'received',
  'queued',
  'sending',
  'sent',
  'delivered',
  'read',
  'failed',
  'cancelled',
] as const;

export const messages = pgTable('messages', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(),
  author: text('author', { enum: ['customer', 'ai', 'agent', 'system'] }).notNull(),
  purpose: text('purpose', { enum: ['conversation', 'notice', 'compliance', 'command'] })
    .notNull()
    .default('conversation'),
  kind: text('kind').notNull().default('text'),
  text: text('text'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  providerMessageId: text('provider_message_id'),
  providerTimestamp: timestamp('provider_timestamp', { withTimezone: true }),
  status: text('status', { enum: MESSAGE_STATUSES }).notNull(),
  sourceEventId: uuid('source_event_id'),
  attempts: integer('attempts').notNull().default(0),
  errorCode: text('error_code'),
  editedAt: timestamp('edited_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  aiState: text('ai_state', { enum: ['pending', 'answered', 'skipped', 'failed'] }),
  providerSeq: bigint('provider_seq', { mode: 'number' }),
  ...timestamps,
});

export const pendingActions = pgTable('pending_actions', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  action: text('action', { enum: ['consent', 'handoff', 'erase'] }).notNull(),
  nonce: text('nonce').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const optOuts = pgTable('opt_outs', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  channelType: text('channel_type', { enum: ['whatsapp', 'telegram'] }).notNull(),
  identityHash: bytea('identity_hash').notNull(),
  optedOutAt: timestamp('opted_out_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One model call: tokens, cost and latency — never message text (ARCHITECTURE §6). */
export const llmRuns = pgTable('llm_runs', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  botId: uuid('bot_id'),
  conversationId: uuid('conversation_id'),
  purpose: text('purpose', { enum: ['reply'] }).notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  reasoningTokens: integer('reasoning_tokens').notNull().default(0),
  costMicroUsd: bigint('cost_micro_usd', { mode: 'number' }),
  latencyMs: integer('latency_ms').notNull(),
  outcome: text('outcome', {
    enum: ['replied', 'no_reply', 'handoff', 'discarded', 'error'],
  }).notNull(),
  errorCode: text('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Every table that belongs to a tenant. */
export const tenantTables = {
  tenants,
  bots,
  channels,
  whatsappAccounts,
  telegramBots,
  webhookEvents,
  contacts,
  conversations,
  messages,
  pendingActions,
  optOuts,
  llmRuns,
};
