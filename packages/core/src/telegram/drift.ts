import { telegram } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { telegramTokenContext } from './connect.js';

const { channels, telegramBots } = schema;

export interface DriftCheckDependencies {
  pool: pg.Pool;
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  logger: {
    warn(obj: object, msg?: string): void;
    error(obj: object, msg?: string): void;
  };
}

export interface DriftCheckResult {
  checked: number;
  /** Channels whose webhook now points somewhere else. */
  drifted: string[];
}

/**
 * Every 15 minutes (ARCHITECTURE §18.7, EC-N31): is each webhook bot still sending its updates
 * to us? If someone else set a webhook, they hold the token — so we never quietly set it back.
 * The channel goes to `error`, and the owner must revoke the token in @BotFather and reconnect.
 * Telegram's own delivery errors are kept for the dashboard.
 */
export async function checkTelegramWebhooks(
  deps: DriftCheckDependencies,
): Promise<DriftCheckResult> {
  const { rows } = await deps.pool.query<{ tenant_id: string; channel_id: string }>(
    'SELECT tenant_id, channel_id FROM webhook_telegram_channels()',
  );
  const result: DriftCheckResult = { checked: 0, drifted: [] };
  for (const { tenant_id: tenantId, channel_id: channelId } of rows) {
    try {
      if (await checkOne(deps, tenantId, channelId)) result.drifted.push(channelId);
      result.checked += 1;
    } catch (err) {
      // One broken bot (say, a token sealed with a retired key) never stops the others.
      deps.logger.warn({ err, channel_id: channelId }, 'webhook check failed; will try again');
    }
  }
  return result;
}

/** Returns true if this bot's webhook was changed by someone else. */
async function checkOne(
  deps: DriftCheckDependencies,
  tenantId: string,
  channelId: string,
): Promise<boolean> {
  const [bot] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({
        token: telegramBots.tokenCiphertext,
        username: telegramBots.username,
        webhookKey: channels.webhookKey,
      })
      .from(telegramBots)
      .innerJoin(channels, eq(channels.id, telegramBots.channelId))
      .where(eq(telegramBots.channelId, channelId)),
  );
  if (!bot?.token || !bot.webhookKey) return false;
  const api = telegram.createTelegramClient({
    baseUrl: deps.telegramBaseUrl,
    token: deps.keyring.open(bot.token, telegramTokenContext(channelId)),
    timeoutMs: 10_000,
  });

  let info: telegram.WebhookInfo;
  try {
    info = await api.getWebhookInfo();
  } catch (err) {
    if (err instanceof telegram.TelegramApiError && [401, 404].includes(err.errorCode)) {
      deps.logger.error(
        { channel_id: channelId, bot: `@${bot.username}` },
        'Telegram rejected the bot token; channel paused',
      );
      await withTenant(deps.db, tenantId, (tx) =>
        tx.update(channels).set({ status: 'paused' }).where(eq(channels.id, channelId)),
      );
      return false;
    }
    throw err;
  }

  const ours = info.url.endsWith(`/webhooks/telegram/${bot.webhookKey}`);
  const telegramError = info.last_error_message
    ? `${new Date((info.last_error_date ?? 0) * 1000).toISOString()} ${info.last_error_message}`
    : null;
  await withTenant(deps.db, tenantId, async (tx) => {
    if (ours) {
      await tx
        .update(telegramBots)
        .set({ lastWebhookError: telegramError?.slice(0, 500) ?? null })
        .where(eq(telegramBots.channelId, channelId));
      return;
    }
    await tx.update(channels).set({ status: 'error' }).where(eq(channels.id, channelId));
    await tx
      .update(telegramBots)
      .set({
        lastWebhookError: 'webhook changed by someone else: revoke the token and reconnect',
      })
      .where(eq(telegramBots.channelId, channelId));
  });
  if (!ours) {
    deps.logger.error(
      { channel_id: channelId, bot: `@${bot.username}` },
      "this bot's webhook was changed by someone else: the token may have leaked",
    );
  }
  return !ours;
}
