import { telegram } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { telegramTokenContext } from '../telegram/connect.js';

const { channels, telegramBots } = schema;

export interface TypingDependencies {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
}

export interface TypingTarget {
  tenantId: string;
  channelId: string;
  chatId: string;
  threadId?: number;
}

const NOOP = () => undefined;

/**
 * Shows "typing…" while the AI works (ARCHITECTURE §6) and returns a function that stops it.
 * Telegram's indicator lasts at most 5 s, so it repeats every 4 s (§4.6). Best effort: it
 * never fails or delays a turn.
 */
export async function startTyping(
  deps: TypingDependencies,
  target: TypingTarget,
): Promise<() => void> {
  let api: telegram.TelegramApi | undefined;
  try {
    const [channel] = await withTenant(deps.db, target.tenantId, (tx) =>
      tx
        .select({
          type: channels.type,
          status: channels.status,
          token: telegramBots.tokenCiphertext,
        })
        .from(channels)
        .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
        .where(eq(channels.id, target.channelId)),
    );
    if (channel?.type === 'telegram' && channel.status === 'active' && channel.token) {
      api = telegram.createTelegramClient({
        baseUrl: deps.telegramBaseUrl,
        token: deps.keyring.open(channel.token, telegramTokenContext(target.channelId)),
        timeoutMs: 3_000,
      });
    }
  } catch {
    return NOOP;
  }
  if (!api) return NOOP;
  const typing = api;
  const tick = () => void typing.sendChatAction(target.chatId, target.threadId).catch(NOOP);
  tick();
  const timer = setInterval(tick, 4_000);
  timer.unref();
  return () => clearInterval(timer);
}
