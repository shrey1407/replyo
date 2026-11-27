import { telegram } from '@replyo/channels';
import { randomToken, sha256, type Keyring } from '@replyo/crypto';
import { isUniqueViolation, schema, withTenant, type Db } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { botPrivacyUrl } from '../privacy/page.js';
import { botCommands, botDescription } from '../texts.js';

const { bots, channels, conversations, telegramBots } = schema;

export type TelegramConnectErrorCode =
  | 'invalid_token'
  | 'not_a_bot'
  | 'already_connected'
  | 'webhook_in_use'
  | 'telegram_setup_failed'
  | 'unknown_bot';

/** A connect problem the owner can act on. Messages are safe to show: no tokens in them. */
export class TelegramConnectError extends Error {
  constructor(
    readonly code: TelegramConnectErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TelegramConnectError';
  }
}

export interface ConnectTelegramOptions {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  tenantId: string;
  /** The Replyo bot that answers on this Telegram bot (D-051). */
  botId: string;
  token: string;
  /** polling: local development only (ARCHITECTURE §18.4). webhook: everywhere else. */
  transport: 'polling' | 'webhook';
  /** The api's public base URL (webhook mode only). */
  webhookBaseUrl?: string;
  /** PRIVACY_POLICY_URL: the bot's own page is this plus its handle (EC-J14). */
  privacyUrl: string;
}

export interface ConnectedBot {
  channelId: string;
  botUserId: number;
  username: string;
  transport: 'polling' | 'webhook';
}

/** Encryption context: binds a sealed token to its own row (D-044). */
export const telegramTokenContext = (channelId: string) => `telegram_bots.token:${channelId}`;

/** Where a webhook bot's updates go: the api's public base URL and the channel's key. */
export const telegramWebhookUrl = (baseUrl: string, webhookKey: string) =>
  `${baseUrl.replace(/\/+$/, '')}/webhooks/telegram/${webhookKey}`;

function asConnectError(err: unknown): Error {
  if (err instanceof TelegramConnectError) return err;
  if (
    err instanceof telegram.TelegramApiError &&
    (err.errorCode === 401 || err.errorCode === 404)
  ) {
    return new TelegramConnectError(
      'invalid_token',
      'Telegram rejected this token. Copy it again from @BotFather.',
    );
  }
  if (err instanceof telegram.TelegramApiError || err instanceof telegram.TelegramNetworkError) {
    return new TelegramConnectError('telegram_setup_failed', err.message);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Connects a business's Telegram bot (ARCHITECTURE §18.7, D-032). The bot is saved paused,
 * set up on Telegram's side, and only then marked active — a half-finished connect never
 * receives messages.
 */
export async function connectTelegramBot(options: ConnectTelegramOptions): Promise<ConnectedBot> {
  const { db, keyring, tenantId, botId, token, transport, privacyUrl } = options;
  if (!telegram.TELEGRAM_TOKEN_PATTERN.test(token)) {
    throw new TelegramConnectError(
      'invalid_token',
      'That does not look like a bot token from @BotFather.',
    );
  }
  if (transport === 'webhook' && !options.webhookBaseUrl) {
    throw new Error('webhook transport needs webhookBaseUrl');
  }
  const client = telegram.createTelegramClient({ baseUrl: options.telegramBaseUrl, token });

  let me: telegram.BotUser;
  try {
    me = await client.getMe();
    if (transport === 'polling' && (await client.getWebhookInfo()).url) {
      // Never delete a webhook: it belongs to another environment, e.g. staging (EC-N08).
      throw new TelegramConnectError(
        'webhook_in_use',
        'This bot already delivers its messages to a webhook, probably another environment. Use a separate bot for development.',
      );
    }
  } catch (err) {
    throw asConnectError(err);
  }
  const username = me.username;
  if (!me.is_bot || !username) {
    throw new TelegramConnectError('not_a_bot', 'That token does not belong to a bot.');
  }

  const webhookKey = transport === 'webhook' ? randomToken(16) : null;
  const secret = transport === 'webhook' ? randomToken(32) : null;

  // 1. Save the bot, paused.
  let saved: { channelId: string; business: string; handle: string; handoff: boolean };
  try {
    saved = await withTenant(db, tenantId, async (tx) => {
      // Locked, so deleting the bot (dashboard/bots.ts) and connecting it can't interleave.
      const [bot] = await tx.select().from(bots).where(eq(bots.id, botId)).for('update');
      if (!bot || bot.deletedAt) throw new TelegramConnectError('unknown_bot', 'No such bot.');

      const [existing] = await tx
        .select({
          channelId: telegramBots.channelId,
          secretHash: telegramBots.secretHash,
          botId: channels.botId,
        })
        .from(telegramBots)
        .innerJoin(channels, eq(channels.id, telegramBots.channelId))
        .where(eq(telegramBots.botUserId, me.id));
      const channelId = existing?.channelId ?? uuidv7();

      // One live Telegram bot per Replyo bot: connecting one retires any other — a new bot,
      // or an older one coming back. If the insert below fails, this rolls back too.
      const retired = await tx
        .update(channels)
        .set({ status: 'disconnected', webhookKey: null })
        .where(
          and(
            eq(channels.botId, botId),
            eq(channels.type, 'telegram'),
            ne(channels.status, 'disconnected'),
            ne(channels.id, channelId),
          ),
        )
        .returning({ id: channels.id });
      if (retired.length > 0) {
        await tx
          .update(telegramBots)
          .set({ tokenCiphertext: null, secretHash: null, prevSecretHash: null })
          .where(
            inArray(
              telegramBots.channelId,
              retired.map((r) => r.id),
            ),
          );
      }

      if (existing) {
        await tx
          .update(channels)
          .set({ botId, status: 'paused', displayName: `@${username}`, webhookKey })
          .where(eq(channels.id, channelId));
        if (existing.botId !== botId) {
          // The Telegram bot moved to another of the account's bots: its history moves with it.
          await tx
            .update(conversations)
            .set({ botId })
            .where(eq(conversations.channelId, channelId));
        }
      } else {
        await tx.insert(channels).values({
          id: channelId,
          tenantId,
          botId,
          type: 'telegram',
          status: 'paused',
          displayName: `@${username}`,
          webhookKey,
        });
      }

      const fields = {
        username,
        transport,
        tokenCiphertext: keyring.seal(token, telegramTokenContext(channelId)),
        keyVersion: keyring.currentVersion,
        secretHash: secret ? sha256(secret) : null,
        // After a rotation the old secret stays valid for 10 minutes, for webhooks in flight.
        prevSecretHash: existing?.secretHash ?? null,
        prevSecretValidUntil: existing?.secretHash ? new Date(Date.now() + 10 * 60_000) : null,
        lastWebhookError: null,
      };
      if (existing) {
        await tx.update(telegramBots).set(fields).where(eq(telegramBots.channelId, channelId));
      } else {
        await tx.insert(telegramBots).values({ ...fields, tenantId, channelId, botUserId: me.id });
      }
      return {
        channelId,
        business: bot.name,
        handle: bot.handle,
        handoff: bot.skills.handoff === true,
      };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'telegram_bots_bot_user_id_key')) {
      // Deliberately doesn't say which business has it.
      throw new TelegramConnectError(
        'already_connected',
        'This bot is already connected to another Replyo business.',
      );
    }
    throw err;
  }

  // 2. Telegram's side: where updates go, the command menu, the profile text.
  try {
    if (transport === 'webhook') {
      const url = telegramWebhookUrl(options.webhookBaseUrl!, webhookKey!);
      await client.setWebhook({
        url,
        secretToken: secret!,
        allowedUpdates: telegram.TELEGRAM_ALLOWED_UPDATES,
        maxConnections: telegram.TELEGRAM_LIMITS.webhookMaxConnections,
      });
      if ((await client.getWebhookInfo()).url !== url) {
        throw new TelegramConnectError(
          'telegram_setup_failed',
          'Telegram did not keep the webhook URL.',
        );
      }
    }
    await client.setMyCommands(botCommands('en', saved.handoff));
    await client.setMyCommands(botCommands('hi', saved.handoff), 'hi');
    const description = botDescription(
      saved.business,
      botPrivacyUrl(privacyUrl, saved.handle),
      saved.handoff,
    );
    await client.setMyDescription(description.long);
    await client.setMyShortDescription(description.short);
  } catch (err) {
    const problem = asConnectError(err);
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(telegramBots)
        .set({ lastWebhookError: problem.message.slice(0, 500) })
        .where(eq(telegramBots.channelId, saved.channelId)),
    );
    throw problem;
  }

  // 3. Live — unless the bot was deleted or the channel disconnected meanwhile.
  const [live] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(channels)
      .set({ status: 'active', connectedAt: new Date() })
      .where(and(eq(channels.id, saved.channelId), eq(channels.status, 'paused')))
      .returning({ id: channels.id }),
  );
  if (!live) {
    throw new TelegramConnectError('unknown_bot', 'The bot was deleted or disconnected meanwhile.');
  }
  return { channelId: saved.channelId, botUserId: me.id, username, transport };
}
