import { telegram, type ChannelType } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { telegramTokenContext } from '../telegram/connect.js';

const { channels, telegramBots, whatsappAccounts } = schema;

/**
 * A bot's channels as the builder shows them, and disconnecting one (ARCHITECTURE §18.7):
 * the channel stops at once, its secrets are wiped, and Telegram is told to stop sending —
 * best effort, after the database already says "disconnected". History stays, under the
 * account's retention settings.
 */

export interface ChannelView {
  id: string;
  type: ChannelType;
  status: 'active' | 'paused' | 'error' | 'disconnected';
  /** @username or the phone number — never a token. */
  displayName: string;
  connectedAt: Date | null;
  /** Telegram: polling (local development) or webhook. */
  transport: 'webhook' | 'polling' | null;
  /** The last problem setting the channel up, in words the owner can act on. */
  lastError: string | null;
}

export async function listBotChannels(
  db: Db,
  tenantId: string,
  botId: string,
): Promise<ChannelView[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: channels.id,
        type: channels.type,
        status: channels.status,
        displayName: channels.displayName,
        connectedAt: channels.connectedAt,
        transport: telegramBots.transport,
        lastError: telegramBots.lastWebhookError,
      })
      .from(channels)
      .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
      .where(and(eq(channels.botId, botId), ne(channels.status, 'disconnected')))
      .orderBy(channels.createdAt),
  );
}

/** What it takes to tell Telegram to stop, once the transaction has committed. */
export interface PendingCleanup {
  channelId: string;
  telegramToken?: Buffer;
  transport?: 'webhook' | 'polling';
}

/**
 * Marks channels disconnected and wipes their secrets, inside the caller's transaction.
 * Returns what's needed for the best-effort cleanup on Telegram's side.
 */
export async function disconnectChannelsIn(
  tx: TenantTx,
  channelIds: string[],
): Promise<PendingCleanup[]> {
  if (channelIds.length === 0) return [];
  const rows = await tx
    .select({
      channelId: channels.id,
      token: telegramBots.tokenCiphertext,
      transport: telegramBots.transport,
    })
    .from(channels)
    .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
    .where(inArray(channels.id, channelIds));
  await tx
    .update(channels)
    .set({ status: 'disconnected', webhookKey: null })
    .where(inArray(channels.id, channelIds));
  await tx
    .update(telegramBots)
    .set({ tokenCiphertext: null, secretHash: null, prevSecretHash: null, pollLeaseOwner: null })
    .where(inArray(telegramBots.channelId, channelIds));
  await tx
    .update(whatsappAccounts)
    .set({ tokenCiphertext: null, appSecretCiphertext: null, verifyTokenHash: null })
    .where(inArray(whatsappAccounts.channelId, channelIds));
  return rows.map((r) => ({
    channelId: r.channelId,
    ...(r.token ? { telegramToken: r.token } : {}),
    ...(r.transport ? { transport: r.transport } : {}),
  }));
}

export interface CleanupDependencies {
  keyring: Keyring;
  telegramBaseUrl: string;
  logger: { warn(obj: object, msg?: string): void };
}

/** Asks Telegram to stop delivering to us. A failure only means Telegram's updates get a 200. */
export async function finishCleanup(
  deps: CleanupDependencies,
  pending: PendingCleanup[],
): Promise<void> {
  for (const item of pending) {
    if (!item.telegramToken || item.transport !== 'webhook') continue;
    try {
      const api = telegram.createTelegramClient({
        baseUrl: deps.telegramBaseUrl,
        token: deps.keyring.open(item.telegramToken, telegramTokenContext(item.channelId)),
        timeoutMs: 5_000,
      });
      await api.deleteWebhook();
    } catch (err) {
      // Updates for a disconnected bot are dropped by the webhook anyway (EC-N04).
      deps.logger.warn({ err, channel_id: item.channelId }, 'telegram deleteWebhook failed');
    }
  }
}

/** Disconnects one channel of a bot; false when the bot has no such live channel. */
export async function disconnectChannel(
  deps: CleanupDependencies & { db: Db },
  tenantId: string,
  botId: string,
  channelId: string,
): Promise<boolean> {
  const pending = await withTenant(deps.db, tenantId, async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.botId, botId),
          ne(channels.status, 'disconnected'),
        ),
      )
      .for('update');
    if (!channel) return undefined;
    return disconnectChannelsIn(tx, [channel.id]);
  });
  if (!pending) return false;
  await finishCleanup(deps, pending);
  return true;
}
