import { randomToken, sha256 } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, count, eq, isNull, lt, or } from 'drizzle-orm';
import type pg from 'pg';
import { WebChatError } from './sessions.js';

const { apiKeys, bots } = schema;

/**
 * A bot's chat API keys (D-061, ARCHITECTURE §18.10):
 * - publishable (`pk_…`): safe in a web page; starts chats with its bot only, and browsers may
 *   use it only from the bot's allowed origins;
 * - secret (`sk_…`): for the owner's servers; refused, and flagged, when it comes from a browser.
 * A request finds its key by the key's SHA-256. A secret key is never stored, so it's shown once.
 */

export type ApiKeyKind = 'publishable' | 'secret';

const PREFIX: Record<ApiKeyKind, string> = { publishable: 'pk_', secret: 'sk_' };

/**
 * Keys of each kind a bot may have working at once: enough to rotate one without downtime and
 * to give each server its own, few enough that a stolen session can't mint them by the thousand.
 */
export const MAX_ACTIVE_KEYS = 5;

/** 24 random bytes → 32 URL-safe characters after the prefix. */
export const API_KEY_PATTERN = /^(pk|sk)_[A-Za-z0-9_-]{32}$/;

export const kindOfKey = (key: string): ApiKeyKind | undefined =>
  API_KEY_PATTERN.test(key) ? (key.startsWith('pk_') ? 'publishable' : 'secret') : undefined;

export const hashApiKey = (key: string): Buffer => sha256(key);

/** What a list shows: never a secret key itself. */
export interface ApiKeyInfo {
  id: string;
  kind: ApiKeyKind;
  name: string | null;
  /** `pk_…x7Qa`: enough to tell keys apart. */
  label: string;
  /** Publishable keys only: they're public, and the dashboard shows their snippet again. */
  publishableKey: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  leakedAt: Date | null;
  revokedAt: Date | null;
}

type Row = typeof apiKeys.$inferSelect;

const info = (row: Row): ApiKeyInfo => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  label: `${PREFIX[row.kind]}…${row.hint}`,
  publishableKey: row.publishableKey,
  createdAt: row.createdAt,
  lastUsedAt: row.lastUsedAt,
  leakedAt: row.leakedAt,
  revokedAt: row.revokedAt,
});

/**
 * Creates a key. The returned `key` is the only time a secret key is ever seen. At most
 * MAX_ACTIVE_KEYS of a kind work at once: revoke one to make another.
 */
export async function createApiKey(
  db: Db,
  tenantId: string,
  botId: string,
  input: { kind: ApiKeyKind; name?: string },
): Promise<{ key: string; info: ApiKeyInfo }> {
  const key = `${PREFIX[input.kind]}${randomToken(24)}`;
  const name = input.name?.trim().slice(0, 80) || null;
  const row = await withTenant(db, tenantId, async (tx) => {
    // The bot's row lock makes two requests at once count one after the other; and a bot being
    // deleted (which revokes its keys under the same lock) gets no new ones.
    const [bot] = await tx
      .select({ deletedAt: bots.deletedAt })
      .from(bots)
      .where(eq(bots.id, botId))
      .for('update');
    if (!bot || bot.deletedAt) throw new WebChatError('bot_not_found', 'No such bot.');
    const [active] = await tx
      .select({ n: count() })
      .from(apiKeys)
      .where(
        and(eq(apiKeys.botId, botId), eq(apiKeys.kind, input.kind), isNull(apiKeys.revokedAt)),
      );
    if ((active?.n ?? 0) >= MAX_ACTIVE_KEYS) {
      throw new WebChatError(
        'too_many_keys',
        `A bot can have ${MAX_ACTIVE_KEYS} ${input.kind} keys at a time. Revoke one first.`,
      );
    }
    const [inserted] = await tx
      .insert(apiKeys)
      .values({
        tenantId,
        botId,
        kind: input.kind,
        name,
        keyHash: hashApiKey(key),
        publishableKey: input.kind === 'publishable' ? key : null,
        hint: key.slice(-4),
      })
      .returning();
    return inserted!;
  });
  return { key, info: info(row) };
}

export async function listApiKeys(db: Db, tenantId: string, botId: string): Promise<ApiKeyInfo[]> {
  const rows = await withTenant(db, tenantId, (tx) =>
    tx.select().from(apiKeys).where(eq(apiKeys.botId, botId)).orderBy(apiKeys.createdAt),
  );
  return rows.map(info);
}

/** Revoked keys stop working at once, and so do the sessions they started. */
export async function revokeApiKey(
  db: Db,
  tenantId: string,
  botId: string,
  keyId: string,
): Promise<ApiKeyInfo | undefined> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.botId, botId), isNull(apiKeys.revokedAt)))
      .returning(),
  );
  return row && info(row);
}

/** A live key, found before the account is known (a narrow database function). */
export interface ResolvedApiKey {
  tenantId: string;
  botId: string;
  keyId: string;
  kind: ApiKeyKind;
  botStatus: 'draft' | 'live' | 'paused';
  handle: string;
  allowedOrigins: string[];
}

export async function resolveApiKey(
  pool: pg.Pool,
  key: string,
): Promise<ResolvedApiKey | undefined> {
  if (!kindOfKey(key)) return undefined;
  const { rows } = await pool.query<{
    tenant_id: string;
    bot_id: string;
    key_id: string;
    kind: ApiKeyKind;
    bot_status: ResolvedApiKey['botStatus'];
    handle: string;
    allowed_origins: string[];
  }>('SELECT * FROM resolve_api_key($1)', [hashApiKey(key)]);
  const row = rows[0];
  return (
    row && {
      tenantId: row.tenant_id,
      botId: row.bot_id,
      keyId: row.key_id,
      kind: row.kind,
      botStatus: row.bot_status,
      handle: row.handle,
      allowedOrigins: row.allowed_origins,
    }
  );
}

/** A secret key arrived from a browser (T-42): the owner sees it flagged. */
export async function markApiKeyLeaked(db: Db, tenantId: string, keyId: string): Promise<void> {
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(apiKeys)
      .set({ leakedAt: new Date() })
      .where(and(eq(apiKeys.id, keyId), isNull(apiKeys.leakedAt))),
  );
}

/** "Last used", written at most once a minute per key. */
export async function touchApiKey(db: Db, tenantId: string, keyId: string): Promise<void> {
  const minuteAgo = new Date(Date.now() - 60_000);
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, minuteAgo)),
        ),
      ),
  );
}
