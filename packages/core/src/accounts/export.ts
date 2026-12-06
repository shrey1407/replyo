import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { WEB_VISITOR_PREFIX } from '../identity.js';
import { safeFileName } from '../inbox/media.js';

const { authUsers, blobs, invitations, kbSources, memberships, tenants } = schema;

/**
 * "Export everything" (Phase 6, D-108): an account's data as one ZIP file, for an owner who
 * confirmed it's them. JSON Lines, one file per kind of thing, plus the files that were
 * uploaded as content. Written as it is read, a page at a time, so a big account never sits in
 * memory and no query runs long.
 *
 * Only listed columns leave: a column added to a table later isn't exported until someone adds
 * it here, and a test fails until they decide (export.int.test.ts). Secrets never leave: bot
 * tokens, API keys, identity secrets, order-source credentials, keyed hashes.
 */

interface Dataset {
  /** Where it goes in the ZIP. */
  file: string;
  table: string;
  columns: readonly string[];
  /** Columns that leave with some values hidden: the SQL that stands in for each, and why. */
  masked?: Readonly<Record<string, { sql: string; why: string }>>;
  /** Columns left out on purpose, and why. */
  skipped: Readonly<Record<string, string>>;
}

const ACCOUNT_ID = 'the same for every row: the account itself';

/**
 * A web visitor's ID (`visitor:<random>`) is the only key to their chat (T-62): whoever holds it
 * can open the chat as them. It leaves as null; a Telegram or WhatsApp ID leaves as it is.
 */
const withoutVisitorIds = (column: string) => ({
  sql: `CASE WHEN starts_with("${column}", '${WEB_VISITOR_PREFIX}') THEN NULL ELSE "${column}" END`,
  why: "a web visitor's ID is the key to their chat: null for web visitors",
});

export const EXPORT_DATASETS: readonly Dataset[] = [
  {
    file: 'bots.jsonl',
    table: 'bots',
    columns: [
      'id',
      'name',
      'handle',
      'template',
      'description',
      'instructions',
      'tone',
      'language',
      'greeting',
      'fallback_contact',
      'grounded',
      'skills',
      'health_topics',
      'appearance',
      'allowed_origins',
      'daily_budget_micro_usd',
      'status',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'channels.jsonl',
    table: 'channels',
    columns: [
      'id',
      'bot_id',
      'type',
      'status',
      'display_name',
      'connected_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID, webhook_key: 'a secret part of our webhook address' },
  },
  {
    file: 'bot-skills.jsonl',
    table: 'skill_settings',
    columns: ['id', 'bot_id', 'hours', 'alert_email', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'knowledge/sources.jsonl',
    table: 'kb_sources',
    columns: [
      'id',
      'bot_id',
      'kind',
      'title',
      'status',
      'error',
      'content',
      'file_name',
      'url',
      'stats',
      'last_synced_at',
      'created_at',
      'updated_at',
    ],
    skipped: {
      tenant_id: ACCOUNT_ID,
      blob_id: 'the file itself is in knowledge/files/, named after the source',
      version: 'internal bookkeeping',
      revision: 'internal bookkeeping',
      content_hash: 'internal bookkeeping',
    },
  },
  {
    file: 'knowledge/faqs.jsonl',
    table: 'faqs',
    columns: ['id', 'bot_id', 'source_id', 'question', 'answer', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'knowledge/website-pages.jsonl',
    table: 'kb_pages',
    columns: [
      'id',
      'source_id',
      'url',
      'title',
      'status',
      'http_status',
      'first_seen_at',
      'last_seen_at',
      'gone_at',
    ],
    skipped: {
      tenant_id: ACCOUNT_ID,
      fingerprint: 'internal bookkeeping (a hash of the text, to tell a changed page)',
    },
  },
  {
    file: 'knowledge/unanswered-questions.jsonl',
    table: 'knowledge_gaps',
    columns: [
      'id',
      'bot_id',
      'question',
      'times_asked',
      'status',
      'last_asked_at',
      'created_at',
      'updated_at',
    ],
    skipped: {
      tenant_id: ACCOUNT_ID,
      query_en: 'an English rewording made only for searching',
      embedding: 'a search index',
      embedding_model: 'a search index',
    },
  },
  {
    file: 'chats/contacts.jsonl',
    table: 'contacts',
    columns: [
      'id',
      'channel_id',
      'external_id',
      'display_name',
      'username',
      'language_code',
      'phone_e164',
      'phone_verified_at',
      'email',
      'email_verified_at',
      'opted_out_at',
      'blocked_at',
      'ai_consent_at',
      'consent_notice_version',
      'consent_prompted_at',
      'created_at',
      'updated_at',
    ],
    masked: { external_id: withoutVisitorIds('external_id') },
    skipped: { tenant_id: ACCOUNT_ID, phone_hash: 'a keyed hash, of no use outside Replyo' },
  },
  {
    file: 'chats/conversations.jsonl',
    table: 'conversations',
    columns: [
      'id',
      'channel_id',
      'bot_id',
      'contact_id',
      'external_chat_id',
      'source',
      'mode',
      'status',
      'last_inbound_at',
      'last_message_at',
      'created_at',
      'updated_at',
    ],
    masked: { external_chat_id: withoutVisitorIds('external_chat_id') },
    skipped: {
      tenant_id: ACCOUNT_ID,
      ai_lease_owner: 'an internal lock',
      ai_lease_expires_at: 'an internal lock',
    },
  },
  {
    file: 'chats/messages.jsonl',
    table: 'messages',
    columns: [
      'id',
      'conversation_id',
      'channel_id',
      'direction',
      'author',
      'purpose',
      'kind',
      'text',
      'payload',
      'provider_message_id',
      'provider_timestamp',
      'status',
      'error_code',
      'edited_at',
      'sent_at',
      'ai_state',
      'topic',
      'created_at',
      'updated_at',
    ],
    // A web message's ID here is `<sender>:<client message ID>`.
    masked: { provider_message_id: withoutVisitorIds('provider_message_id') },
    skipped: {
      tenant_id: ACCOUNT_ID,
      source_event_id: 'internal delivery bookkeeping',
      attempts: 'internal delivery bookkeeping',
      provider_seq: 'internal delivery bookkeeping',
    },
  },
  {
    file: 'chats/answer-ratings.jsonl',
    table: 'message_feedback',
    columns: ['id', 'message_id', 'rating', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'chats/team-notes.jsonl',
    table: 'conversation_notes',
    columns: ['id', 'conversation_id', 'author_user_id', 'text', 'created_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'chats/saved-replies.jsonl',
    table: 'saved_replies',
    columns: ['id', 'shortcut', 'body', 'updated_by', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'chats/handoffs.jsonl',
    table: 'handoffs',
    columns: [
      'id',
      'bot_id',
      'conversation_id',
      'reason',
      'note',
      'summary',
      'summarized_at',
      'claimed_at',
      'claimed_by',
      'alerted_at',
      'ended_at',
      'created_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'leads.jsonl',
    table: 'leads',
    columns: [
      'id',
      'bot_id',
      'conversation_id',
      'contact_id',
      'status',
      'interest',
      'name',
      'phone_e164',
      'email',
      'consent_version',
      'consent_message_id',
      'asked_at',
      'consented_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'tickets.jsonl',
    table: 'support_tickets',
    columns: [
      'id',
      'bot_id',
      'conversation_id',
      'contact_id',
      'number',
      'summary',
      'category',
      'priority',
      'status',
      'closed_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'orders/orders.jsonl',
    table: 'imported_orders',
    columns: [
      'id',
      'display_number',
      'status',
      'tracking_url',
      'tracking_number',
      'carrier',
      'eta',
      'items',
      'placed_at',
      'imported_at',
    ],
    skipped: {
      tenant_id: ACCOUNT_ID,
      order_key: 'a normalised copy of the number, for matching',
      order_digits: 'a normalised copy of the number, for matching',
      phone_hash: 'a keyed hash, of no use outside Replyo',
      email_hash: 'a keyed hash, of no use outside Replyo',
    },
  },
  {
    file: 'orders/products.jsonl',
    table: 'products',
    columns: [
      'id',
      'sku',
      'name',
      'description',
      'price_paise',
      'stock',
      'in_stock',
      'url',
      'imported_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID, search: 'a search index' },
  },
  {
    file: 'bookings/settings.jsonl',
    table: 'booking_settings',
    columns: [
      'id',
      'bot_id',
      'window_days',
      'min_notice_minutes',
      'hold_minutes',
      'cancel_deadline_minutes',
      'max_active_per_customer',
      'approval_required',
      'refund_deadline_minutes',
      'remind_day_before',
      'remind_hours_before',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'bookings/resources.jsonl',
    table: 'booking_resources',
    columns: ['id', 'bot_id', 'name', 'hours', 'active', 'archived_at', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'bookings/services.jsonl',
    table: 'booking_services',
    columns: [
      'id',
      'bot_id',
      'name',
      'description',
      'duration_minutes',
      'step_minutes',
      'buffer_minutes',
      'price_paise',
      'advance_kind',
      'advance_value',
      'active',
      'archived_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'bookings/service-resources.jsonl',
    table: 'booking_service_resources',
    columns: ['id', 'bot_id', 'service_id', 'resource_id', 'created_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'bookings/bookings.jsonl',
    table: 'bookings',
    columns: [
      'id',
      'bot_id',
      'kind',
      'status',
      'reference',
      'service_id',
      'service_name',
      'resource_id',
      'starts_at',
      'ends_at',
      'busy_until',
      'hold_expires_at',
      'price_paise',
      'conversation_id',
      'contact_id',
      'customer_name',
      'customer_phone',
      'phone_verified',
      'note',
      'block_reason',
      'source',
      'created_by',
      'moved_from',
      'customer_notified',
      'cancelled_at',
      'cancel_reason',
      'cancelled_by',
      'advance_paise',
      'payment_status',
      'payment_link_id',
      'payment_link_url',
      'paid_at',
      'cancel_warned_at',
      'day_reminder_at',
      'day_reminder',
      'day_reminder_message_id',
      'hours_reminder_at',
      'hours_reminder',
      'hours_reminder_message_id',
      'approval_alerted_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    // Advances paid through the business's own Razorpay: Razorpay's IDs and amounts, never the
    // payer's card, phone or email (Replyo never had them).
    file: 'bookings/payments.jsonl',
    table: 'booking_payments',
    columns: [
      'id',
      'bot_id',
      'booking_id',
      'provider',
      'provider_payment_id',
      'payment_link_id',
      'amount_paise',
      'status',
      'refund_reason',
      'refund_id',
      'refunded_paise',
      'refund_attempts',
      'next_refund_at',
      'last_error',
      'paid_at',
      'refunded_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    // Which Razorpay account took the advances: never its secrets.
    file: 'bookings/payment-account.jsonl',
    table: 'booking_payment_accounts',
    columns: [
      'id',
      'provider',
      'key_id',
      'mode',
      'status',
      'last_error',
      'connected_by',
      'connected_at',
      'created_at',
      'updated_at',
    ],
    masked: {
      key_id: {
        sql: `'rzp_test_••••' || right("key_id", 4)`,
        why: 'its last 4 characters only, as the dashboard shows it',
      },
    },
    skipped: {
      tenant_id: ACCOUNT_ID,
      public_id: 'a part of our webhook address',
      key_secret_ciphertext: 'secret',
      webhook_secret_ciphertext: 'secret',
      key_version: 'internal bookkeeping',
    },
  },
  {
    file: 'bookings/whatsapp-templates.jsonl',
    table: 'whatsapp_templates',
    columns: ['id', 'purpose', 'name', 'language', 'created_at', 'updated_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'usage/ai-replies.jsonl',
    table: 'llm_runs',
    columns: [
      'id',
      'bot_id',
      'conversation_id',
      'purpose',
      'provider',
      'model',
      'input_tokens',
      'cached_input_tokens',
      'output_tokens',
      'reasoning_tokens',
      'cost_micro_usd',
      'latency_ms',
      'outcome',
      'error_code',
      'search_confidence',
      'created_at',
    ],
    skipped: {
      tenant_id: ACCOUNT_ID,
      chunk_ids: "pointers into the search index, which isn't exported",
    },
  },
  {
    file: 'usage/tool-calls.jsonl',
    table: 'tool_calls',
    columns: [
      'id',
      'bot_id',
      'conversation_id',
      'contact_id',
      'tool',
      'outcome',
      'latency_ms',
      'created_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'billing/subscriptions.jsonl',
    table: 'subscriptions',
    columns: [
      'id',
      'plan_id',
      'razorpay_subscription_id',
      'status',
      'short_url',
      'current_start',
      'current_end',
      'paid_count',
      'ended_at',
      'cancels_at_cycle_end',
      'created_by',
      'synced_at',
      'created_at',
      'updated_at',
    ],
    skipped: { tenant_id: ACCOUNT_ID },
  },
  {
    file: 'audit-log.jsonl',
    table: 'audit_logs',
    columns: ['id', 'actor_user_id', 'action', 'target_type', 'target_id', 'details', 'created_at'],
    skipped: { tenant_id: ACCOUNT_ID },
  },
];

/**
 * An account's tables that aren't exported row by row, and why. With EXPORT_DATASETS and the
 * account itself (account.json), every table with a tenant_id is one or the other: the test
 * fails on a new table until someone decides.
 */
export const NOT_EXPORTED: Readonly<Record<string, string>> = {
  tenants: 'in account.json',
  memberships: 'in account.json, with names and addresses',
  invitations: 'in account.json (only the open ones; never the link)',
  blobs: 'as the files themselves, in knowledge/files/',
  kb_chunks: 'a search index, rebuilt from the sources',
  telegram_bots: 'holds bot tokens: secret',
  whatsapp_accounts: 'holds access tokens: secret',
  api_keys: 'hashes of secret keys',
  identity_secrets: 'secret',
  order_connectors: 'holds credentials: secret',
  web_sessions: 'temporary chat sessions',
  webhook_events: 'raw copies of incoming updates, kept 14 days',
  pending_actions: 'temporary buttons',
  notifications: 'the outbox of emails to the team',
  opt_outs: 'keyed hashes only, of no use outside Replyo',
  erasure_requests: 'keyed hashes only, of no use outside Replyo',
  conversation_facts: 'numbers worked out from the chats, which are exported',
  daily_costs: 'sums worked out from the AI records and messages, which are exported',
  usage_alerts: 'a note of which usage emails were sent',
  booking_slot_offers: 'the slots a chat was just shown, kept 15 minutes',
  booking_payment_events: "Razorpay's webhook event IDs, kept only to ignore repeats",
};

const README = `Everything in a Replyo account

Made by "Export everything" on the Account page. Each .jsonl file has one JSON object per
line; times are UTC (ISO 8601); money is in millionths of a US dollar (AI) or in paise
(products, bookings). IDs link the files together: a message's conversation_id is a
conversation's id.

  account.json                 the account, its settings and the team
  bots.jsonl, channels.jsonl   the bots and where they live (never their tokens)
  bot-skills.jsonl             opening hours and alert addresses
  knowledge/                   content: pasted text, Q&As, websites (and each page read from
                               them), uploaded files, and the questions the bots couldn't answer
  chats/                       customers, conversations, messages (with the AI's topic),
                               ratings of answers, handoffs, team notes, saved replies
  leads.jsonl, tickets.jsonl   what the bots collected
  orders/                      imported orders and products
  bookings/                    what can be booked (resources, services, settings) and the
                               bookings and blocks, with customers' names and phones; advances
                               paid and refunded through your Razorpay (never its keys); the
                               WhatsApp templates set up for reminders and updates
  usage/                       AI replies (tokens and cost, never text) and tool calls
  billing/                     the account's subscriptions on Razorpay (never card details)
  audit-log.jsonl              who on the team did what

Not included: secrets (bot tokens, API keys, credentials), keyed hashes, search indexes,
temporary sessions and buttons, and raw copies of incoming updates. A web visitor's ID is the
key to their chat, so it is null (external_id, external_chat_id, provider_message_id); other
apps' IDs are there.
`;

/** Rows a page at a time: one short query each. */
const PAGE = 500;
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

const line = (row: unknown) => strToU8(`${JSON.stringify(row)}\n`);

export interface ExportSummary {
  files: number;
  rows: number;
}

/**
 * Writes the ZIP through `write`, chunk by chunk, and resolves once it is complete. The caller
 * streams the chunks to the browser: when `write` returns a promise (the connection is slow),
 * the reading waits for it, so a big account never piles up in memory. Once `signal` aborts
 * (the browser went away), it stops before the next page and rejects.
 */
export async function writeAccountExport(
  db: Db,
  tenantId: string,
  write: (chunk: Uint8Array) => void | Promise<void>,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<ExportSummary> {
  const summary: ExportSummary = { files: 0, rows: 0 };
  // fflate hands over the ZIP's bytes at once, while data is pushed in; they wait here until
  // the reading stops to pass them on, after each page and each file.
  const ready: Uint8Array[] = [];
  let failed: Error | undefined;
  const zip = new Zip((err, chunk) => {
    if (err) failed ??= err;
    else ready.push(chunk);
  });
  const flush = async () => {
    for (;;) {
      if (failed) throw failed;
      signal?.throwIfAborted();
      const chunk = ready.shift();
      if (!chunk) return;
      await write(chunk);
    }
  };

  async function build() {
    const text = (name: string, content: string) => {
      const file = new ZipDeflate(name, { level: 6 });
      file.mtime = now;
      zip.add(file);
      file.push(strToU8(content), true);
      summary.files += 1;
    };

    text('README.txt', README);
    text('account.json', `${JSON.stringify(await accountFile(db, tenantId, now), null, 2)}\n`);
    await flush();

    for (const dataset of EXPORT_DATASETS) {
      const file = new ZipDeflate(dataset.file, { level: 6 });
      file.mtime = now;
      zip.add(file);
      summary.files += 1;
      const columns = dataset.columns
        .map((c) => {
          const masked = dataset.masked?.[c];
          return masked ? `${masked.sql} AS "${c}"` : `"${c}"`;
        })
        .join(', ');
      let after = FIRST_ID;
      for (;;) {
        // Postgres writes each row as JSON itself: dates stay dates, big numbers stay exact.
        const page = await withTenant(db, tenantId, async (tx) => {
          await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
          return tx.execute<{ id: string; row: Record<string, unknown> }>(
            sql`SELECT t.id, to_jsonb(t) AS row FROM (
                  SELECT ${sql.raw(columns)} FROM ${sql.raw(`"${dataset.table}"`)}
                   WHERE id > ${after}::uuid ORDER BY id LIMIT ${PAGE}) t
                ORDER BY t.id`,
          );
        });
        for (const { row } of page.rows) file.push(line(row));
        summary.rows += page.rows.length;
        await flush();
        if (page.rows.length < PAGE) break;
        after = page.rows.at(-1)!.id;
      }
      file.push(new Uint8Array(0), true);
      await flush();
    }

    // Uploaded files, one at a time (each up to 20 MB), stored as they are: already compressed.
    let after = FIRST_ID;
    for (;;) {
      const [source] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: kbSources.id, fileName: kbSources.fileName, content: blobs.content })
          .from(kbSources)
          .innerJoin(blobs, eq(blobs.id, kbSources.blobId))
          .where(and(eq(kbSources.kind, 'file'), gt(kbSources.id, after)))
          .orderBy(kbSources.id)
          .limit(1),
      );
      if (!source) break;
      const file = new ZipPassThrough(
        `knowledge/files/${source.id}-${safeFileName(source.fileName ?? undefined, 'file')}`,
      );
      file.mtime = now;
      zip.add(file);
      file.push(new Uint8Array(source.content), true);
      summary.files += 1;
      await flush();
      after = source.id;
    }
  }

  try {
    await build();
    zip.end();
    await flush();
  } catch (err) {
    zip.terminate();
    throw err;
  }
  return summary;
}

/** The account itself, its team and its open invitations. */
async function accountFile(db: Db, tenantId: string, now: Date) {
  return withTenant(db, tenantId, async (tx) => {
    const [account] = await tx
      .select({
        id: tenants.id,
        name: tenants.name,
        timezone: tenants.timezone,
        settings: tenants.settings,
        status: tenants.status,
        closesAt: tenants.closesAt,
        createdAt: tenants.createdAt,
      })
      .from(tenants);
    const team = await tx
      .select({
        userId: memberships.userId,
        name: authUsers.name,
        email: authUsers.email,
        role: memberships.role,
        since: memberships.createdAt,
      })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .orderBy(memberships.createdAt);
    const open = await tx
      .select({
        email: invitations.email,
        role: invitations.role,
        expiresAt: invitations.expiresAt,
        createdAt: invitations.createdAt,
      })
      .from(invitations)
      .where(
        and(
          sql`${invitations.acceptedAt} IS NULL`,
          sql`${invitations.revokedAt} IS NULL`,
          gt(invitations.expiresAt, now),
        ),
      );
    return { exportedAt: now.toISOString(), account, team, invitations: open };
  });
}
