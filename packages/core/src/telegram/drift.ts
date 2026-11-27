import { telegram } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { ownersOf } from '../accounts/lifecycle.js';
import { oneLine, type AlertMailer } from '../skills/housekeeping.js';
import { telegramTokenContext, telegramWebhookUrl } from './connect.js';

const { bots, channels, telegramBots } = schema;

export interface DriftCheckDependencies {
  pool: pg.Pool;
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  /**
   * The api's public base URL, which webhooks were set with (APP_BASE_URL): the whole URL must
   * be ours. Without it only the path is compared — which a copied path on another host passes.
   */
  webhookBaseUrl?: string;
  /** Owners hear about a hijacked bot by email (unset: the log and the dashboard only). */
  mailer?: AlertMailer;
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
        name: bots.name,
      })
      .from(telegramBots)
      .innerJoin(channels, eq(channels.id, telegramBots.channelId))
      .innerJoin(bots, eq(bots.id, channels.botId))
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

  const ours = deps.webhookBaseUrl
    ? info.url === telegramWebhookUrl(deps.webhookBaseUrl, bot.webhookKey)
    : info.url.endsWith(`/webhooks/telegram/${bot.webhookKey}`);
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
    await tellOwners(deps, tenantId, { username: bot.username, name: bot.name });
  }
  return !ours;
}

/**
 * The owners are told what happened and what to do (ARCHITECTURE §18.7). Once: the channel is
 * in `error` now, and only active ones are checked. Best effort — the log and the dashboard
 * say it too.
 */
async function tellOwners(
  deps: DriftCheckDependencies,
  tenantId: string,
  bot: { username: string; name: string },
) {
  if (!deps.mailer) return;
  try {
    for (const owner of await ownersOf(deps.db, tenantId)) {
      await deps.mailer.send({
        to: owner.email,
        subject: oneLine(
          `Action needed: Telegram bot @${bot.username} may be in someone else's hands`,
        ),
        text: [
          `Hi ${oneLine(owner.name)},`,
          '',
          `Someone changed where the Telegram bot @${bot.username} (${oneLine(bot.name)} on Replyo) sends its messages. Only someone with the bot's token can do that, so the token has probably leaked.`,
          'Replyo has stopped using the bot, and did not change it back: whoever has the token could simply do it again.',
          '',
          `What to do: in Telegram, open @BotFather, send /revoke and choose @${bot.username}. Then connect the bot again on the Bots page with the new token.`,
        ].join('\n'),
      });
    }
  } catch (err) {
    deps.logger.warn(
      { err, tenant_id: tenantId },
      'could not email the owners about a hijacked bot',
    );
  }
}
