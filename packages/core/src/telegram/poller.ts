import { telegram } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { sleep } from '@replyo/shared';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type pg from 'pg';
import { telegramTokenContext } from './connect.js';
import { recordTelegramUpdate } from './record.js';

const { channels, telegramBots } = schema;

interface PollerLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface TelegramPollerOptions {
  /** App-role pool, for the narrow polling_telegram_channels() lookup. */
  pool: pg.Pool;
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  enqueueEvent: (job: { tenantId: string; eventId: string }) => Promise<unknown>;
  logger: PollerLogger;
  /** Identifies this process in the lease, e.g. "worker-<pid>-<random>". */
  ownerId: string;
  discoveryIntervalMs?: number;
  longPollSeconds?: number;
  /** Poll only these channels (tests share one database with other test files' bots). */
  onlyChannels?: readonly string[];
}

export interface TelegramPoller {
  stop(): Promise<void>;
}

/**
 * Local development only (ARCHITECTURE §18.4): asks Telegram for updates instead of
 * receiving webhooks, so a laptop needs no public URL.
 *
 * - One poller per bot, held by a lease on the bot's row (Telegram rejects a second one anyway).
 * - Updates go through the same save-first code as the webhook, and are confirmed to Telegram
 *   only after they are stored, so a crash means a repeat, never a loss (dedupe absorbs repeats).
 * - It never deletes a webhook: a 409 means another environment owns this bot (EC-N08).
 */
export function startTelegramPolling(options: TelegramPollerOptions): TelegramPoller {
  const {
    pool,
    db,
    keyring,
    logger,
    ownerId,
    discoveryIntervalMs = 10_000,
    longPollSeconds = telegram.TELEGRAM_LIMITS.longPollSeconds,
  } = options;
  const controller = new AbortController();
  const { signal } = controller;
  const loops = new Map<string, Promise<void>>();

  async function pollingChannels(): Promise<{ tenant_id: string; channel_id: string }[]> {
    const { rows } = await pool.query<{ tenant_id: string; channel_id: string }>(
      'SELECT tenant_id, channel_id FROM polling_telegram_channels()',
    );
    return options.onlyChannels
      ? rows.filter((row) => options.onlyChannels!.includes(row.channel_id))
      : rows;
  }

  /** Takes or renews the lease; returns the bot's sealed token and username, or nothing. */
  function lease(tenantId: string, channelId: string) {
    return withTenant(db, tenantId, async (tx) => {
      const [row] = await tx
        .update(telegramBots)
        .set({
          pollLeaseOwner: ownerId,
          pollLeaseExpiresAt: sql`now() + interval '60 seconds'`,
        })
        .where(
          and(
            eq(telegramBots.channelId, channelId),
            eq(telegramBots.transport, 'polling'),
            or(
              isNull(telegramBots.pollLeaseExpiresAt),
              lt(telegramBots.pollLeaseExpiresAt, sql`now()`),
              eq(telegramBots.pollLeaseOwner, ownerId),
            ),
          ),
        )
        .returning({ token: telegramBots.tokenCiphertext, username: telegramBots.username });
      return row;
    });
  }

  async function pollChannel(tenantId: string, channelId: string): Promise<void> {
    let backoffMs = 1_000;
    // Telegram remembers which updates we confirmed, so the offset lives only here, and only
    // to confirm the batch we just saved. After an empty poll, a restart or a lost lease we
    // ask without one: update IDs can jump, even backwards (after a week with no updates
    // Telegram picks the next one at random), and a remembered offset would confirm such
    // updates away unseen.
    let offset: number | undefined;
    while (!signal.aborted) {
      const state = await lease(tenantId, channelId);
      if (!state?.token) {
        offset = undefined;
        const stillPolling = (await pollingChannels()).some((c) => c.channel_id === channelId);
        if (!stillPolling) return;
        await sleep(15_000, signal); // another process holds the lease
        continue;
      }
      const client = telegram.createTelegramClient({
        baseUrl: options.telegramBaseUrl,
        token: keyring.open(state.token, telegramTokenContext(channelId)),
      });
      try {
        const updates = await client.getUpdates(
          {
            offset,
            timeoutSeconds: longPollSeconds,
            allowedUpdates: telegram.TELEGRAM_ALLOWED_UPDATES,
          },
          signal,
        );
        for (const update of updates) {
          const result = await recordTelegramUpdate(db, { tenantId, channelId, update });
          if (result.status !== 'malformed' && result.needsProcessing) {
            await options
              .enqueueEvent({ tenantId, eventId: result.eventId })
              .catch((err: unknown) => {
                logger.warn({ err, event_id: result.eventId }, 'event saved but not queued');
              });
          }
        }
        const ids = updates
          .map((update) => telegram.telegramUpdateId(update))
          .filter((id) => id !== undefined);
        // Asking for the next one confirms this batch; an empty answer means nothing is left.
        offset = ids.length > 0 ? Math.max(...ids) + 1 : undefined;
        backoffMs = 1_000;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof telegram.TelegramApiError && err.errorCode === 409) {
          logger.error(
            { channel_id: channelId, bot: `@${state.username}` },
            'this bot has a webhook or another poller (another environment?); use your own dev bot',
          );
          await sleep(60_000, signal);
          continue;
        }
        if (err instanceof telegram.TelegramApiError && [401, 404].includes(err.errorCode)) {
          logger.error(
            { channel_id: channelId, bot: `@${state.username}` },
            'Telegram rejected the bot token; channel paused',
          );
          await withTenant(db, tenantId, (tx) =>
            tx.update(channels).set({ status: 'paused' }).where(eq(channels.id, channelId)),
          );
          return;
        }
        logger.warn({ err, channel_id: channelId }, 'telegram poll failed, retrying');
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  async function releaseLeases(): Promise<void> {
    for (const { tenant_id, channel_id } of await pollingChannels().catch(() => [])) {
      await withTenant(db, tenant_id, (tx) =>
        tx
          .update(telegramBots)
          .set({ pollLeaseOwner: null, pollLeaseExpiresAt: null })
          .where(
            and(eq(telegramBots.channelId, channel_id), eq(telegramBots.pollLeaseOwner, ownerId)),
          ),
      ).catch(() => undefined);
    }
  }

  const discovery = (async () => {
    while (!signal.aborted) {
      try {
        for (const { tenant_id, channel_id } of await pollingChannels()) {
          if (loops.has(channel_id)) continue;
          logger.info({ channel_id }, 'polling telegram bot');
          const loop = pollChannel(tenant_id, channel_id)
            .catch((err: unknown) => logger.error({ err, channel_id }, 'telegram poller stopped'))
            .finally(() => loops.delete(channel_id));
          loops.set(channel_id, loop);
        }
      } catch (err) {
        logger.warn({ err }, 'could not list bots to poll');
      }
      await sleep(discoveryIntervalMs, signal);
    }
  })();

  return {
    async stop() {
      controller.abort();
      await discovery;
      await Promise.all(loops.values());
      // Hand over at once instead of waiting for the lease to expire.
      await releaseLeases();
    },
  };
}
