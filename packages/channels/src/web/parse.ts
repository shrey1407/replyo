import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { InboundEvent } from '../events.js';

/**
 * The web's "webhook" (ARCHITECTURE §18.10): the chat API checks a visitor's message, then saves
 * it as an event in this shape, exactly like a Telegram update, and the worker turns it into
 * Replyo's events here. Who sent it comes from the session the API checked, never from the
 * request body.
 */

/** Contact IDs on the web (contract 1 in docs/TRACKS.md): signed-in users and anonymous visitors. */
// `test:` is the builder's test chat (Phase 4): a dashboard user trying a bot.
export const WEB_SENDER_ID = /^(user|visitor|test):[^\s\p{Cc}]{1,128}$/u;
/** The client's own ID for a message: a retry with the same ID is the same message (D-005). */
export const CLIENT_MESSAGE_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** What a visitor may type in one message (the shared contract allows 4,096). */
export const WEB_MAX_INBOUND_TEXT = 4000;

const payloadSchema = z.object({
  v: z.literal(1),
  type: z.literal('message'),
  clientMessageId: z.string().regex(CLIENT_MESSAGE_ID),
  sender: z.object({
    externalId: z.string().regex(WEB_SENDER_ID),
    displayName: z.string().max(200).optional(),
    // Only a hint (Hindi or not): a long locale is cut, never a reason to drop the message.
    languageCode: z.preprocess(
      (code) => (typeof code === 'string' ? code.slice(0, 16) : undefined),
      z.string().optional(),
    ),
  }),
  text: z.string().min(1).max(WEB_MAX_INBOUND_TEXT),
  sentAt: z.iso.datetime(),
});

/** One web message as the chat API saves it in `webhook_events.payload`. */
export type WebInboundPayload = z.infer<typeof payloadSchema>;

/** Unique per sender: two visitors may well pick the same client message ID. */
export const webProviderMessageId = (senderId: string, clientMessageId: string) =>
  `${senderId}:${clientMessageId}`;

/**
 * The raw inbox's dedupe key (D-005), like Telegram's `tg:<channel>:<update_id>`. Hashed, so a
 * user ID chosen by the owner's app never ends up in the key.
 */
export function webDedupKey(channelId: string, senderId: string, clientMessageId: string): string {
  const digest = createHash('sha256')
    .update(webProviderMessageId(senderId, clientMessageId))
    .digest('hex');
  return `web:${channelId}:${digest}`;
}

/** A saved web event → Replyo's events. Anything malformed is ignored, never thrown. */
export function parseWebEvent(payload: unknown): InboundEvent[] {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return [{ type: 'ignored', reason: 'not a web message' }];
  const { clientMessageId, sender, text, sentAt } = parsed.data;
  return [
    {
      type: 'message',
      chat: { externalId: sender.externalId, kind: 'private' },
      sender: {
        externalId: sender.externalId,
        displayName: sender.displayName,
        languageCode: sender.languageCode,
        isBot: false,
      },
      providerMessageId: webProviderMessageId(sender.externalId, clientMessageId),
      sentAt: new Date(sentAt),
      kind: 'text',
      text,
      forwarded: false,
    },
  ];
}
