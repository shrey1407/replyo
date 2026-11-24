import { telegram, whatsapp, type web } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { telegramTokenContext } from '../telegram/connect.js';
import { whatsAppTokenContext } from '../whatsapp/connect.js';

const { channels, telegramBots, whatsappAccounts } = schema;

export interface TypingDependencies {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  whatsapp?: { graphBaseUrl: string; apiVersion: string };
  /** Web chats: "typing…" is a live event to the conversation's open connections. */
  live?: web.WebLivePublisher;
}

export interface TypingTarget {
  tenantId: string;
  channelId: string;
  chatId: string;
  threadId?: number;
  /** WhatsApp: the customer's latest message, which the indicator is attached to. */
  replyingTo?: string;
  /** Web: whose live connections hear it. */
  conversationId?: string;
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
          whatsappToken: whatsappAccounts.tokenCiphertext,
          phoneNumberId: whatsappAccounts.phoneNumberId,
        })
        .from(channels)
        .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
        .leftJoin(whatsappAccounts, eq(whatsappAccounts.channelId, channels.id))
        .where(eq(channels.id, target.channelId)),
    );
    if (
      channel?.type === 'whatsapp' &&
      channel.status === 'active' &&
      channel.whatsappToken &&
      channel.phoneNumberId &&
      deps.whatsapp &&
      target.replyingTo
    ) {
      // One call: blue ticks plus "typing…", shown for up to 25 s or until we reply.
      await whatsapp
        .createWhatsAppClient({
          baseUrl: deps.whatsapp.graphBaseUrl,
          apiVersion: deps.whatsapp.apiVersion,
          phoneNumberId: channel.phoneNumberId,
          accessToken: deps.keyring.open(
            channel.whatsappToken,
            whatsAppTokenContext(target.channelId),
          ),
          timeoutMs: 3_000,
        })
        .markRead({ messageId: target.replyingTo, typing: true })
        .catch(NOOP);
      return NOOP;
    }
    if (
      channel?.type === 'web' &&
      channel.status === 'active' &&
      deps.live &&
      target.conversationId
    ) {
      return webTyping(deps.live, {
        tenantId: target.tenantId,
        conversationId: target.conversationId,
      });
    }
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

/** On and off as two live events; the kit also hides it by itself after a while. */
async function webTyping(live: web.WebLivePublisher, target: web.WebLiveTarget) {
  try {
    await live.publish(target, { type: 'typing', typing: true });
  } catch {
    return NOOP;
  }
  return () => void live.publish(target, { type: 'typing', typing: false }).catch(NOOP);
}
