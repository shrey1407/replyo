import { z } from 'zod';
import type { ChatRef, InboundEvent, InboundMedia, MessageKind, Sender } from '../events.js';

/**
 * Telegram updates → Replyo events. Only the fields we use are read; unknown fields and
 * update types are ignored, so new Bot API versions can't break parsing (EC-N36).
 */

const user = z.object({
  id: z.number().int(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
  language_code: z.string().optional(),
});

const chat = z.object({
  id: z.number().int(),
  type: z.enum(['private', 'group', 'supergroup', 'channel']),
});

const message = z.object({
  message_id: z.number().int(),
  message_thread_id: z.number().int().optional(),
  from: user.optional(),
  chat,
  date: z.number().int(),
  edit_date: z.number().int().optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z
    .array(z.object({ type: z.string(), offset: z.number().int(), length: z.number().int() }))
    .optional(),
  forward_origin: z.unknown().optional(),
  media_group_id: z.string().optional(),
  photo: z.unknown().optional(),
  document: z.unknown().optional(),
  voice: z.unknown().optional(),
  audio: z.unknown().optional(),
  video: z.unknown().optional(),
  video_note: z.unknown().optional(),
  animation: z.unknown().optional(),
  sticker: z.object({ emoji: z.string().optional() }).optional(),
  location: z.unknown().optional(),
  venue: z.unknown().optional(),
  contact: z.object({ phone_number: z.string(), user_id: z.number().int().optional() }).optional(),
});

/** A file Telegram keeps for us: its file_id is how the bot fetches it (Bot API getFile). */
const file = z.object({
  file_id: z.string().min(1).max(256),
  file_name: z.string().max(255).optional(),
  mime_type: z.string().max(100).optional(),
  file_size: z.number().int().nonnegative().optional(),
});
const photoSizes = z.array(file).min(1);

/** The file a message carries, by reference (D-105). Photos: the largest size Telegram made. */
function mediaOf(m: TelegramMessage): InboundMedia | undefined {
  const sizeOf = (f: z.infer<typeof file>) =>
    f.file_size !== undefined ? { size: f.file_size } : {};
  const photo = photoSizes.safeParse(m.photo);
  if (photo.success) {
    const largest = photo.data.at(-1)!;
    return { ref: largest.file_id, mimeType: 'image/jpeg', ...sizeOf(largest) };
  }
  for (const value of [m.document, m.voice, m.audio, m.video, m.video_note, m.animation]) {
    const parsed = file.safeParse(value);
    if (!parsed.success) continue;
    const f = parsed.data;
    return {
      ref: f.file_id,
      ...(f.mime_type ? { mimeType: f.mime_type } : {}),
      ...(f.file_name ? { fileName: f.file_name } : {}),
      ...sizeOf(f),
    };
  }
  return undefined;
}

const update = z.object({
  update_id: z.number().int(),
  message: message.optional(),
  edited_message: message.optional(),
  callback_query: z
    .object({
      id: z.string(),
      from: user,
      message: z.object({ chat }).optional(),
      data: z.string().optional(),
    })
    .optional(),
  my_chat_member: z
    .object({
      chat,
      from: user,
      old_chat_member: z.object({ status: z.string() }),
      new_chat_member: z.object({ status: z.string() }),
    })
    .optional(),
});

type TelegramUser = z.infer<typeof user>;
type TelegramChat = z.infer<typeof chat>;
type TelegramMessage = z.infer<typeof message>;

/** The update types Replyo asks Telegram for (ARCHITECTURE §18.3): nothing else arrives. */
export const TELEGRAM_ALLOWED_UPDATES = [
  'message',
  'edited_message',
  'callback_query',
  'my_chat_member',
] as const;

/** Dedupe key for the raw inbox: update IDs are unique per bot (D-005). */
export function telegramUpdateId(payload: unknown): number | undefined {
  const id = (payload as { update_id?: unknown } | null)?.update_id;
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : undefined;
}

const toSender = (u: TelegramUser): Sender => ({
  externalId: String(u.id),
  displayName: [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || undefined,
  username: u.username,
  languageCode: u.language_code,
  isBot: u.is_bot,
});

const toChat = (c: TelegramChat): ChatRef => ({
  externalId: String(c.id),
  kind: c.type === 'private' ? 'private' : c.type === 'channel' ? 'channel' : 'group',
});

function kindOf(m: TelegramMessage): MessageKind {
  if (m.text !== undefined) return 'text';
  if (m.photo !== undefined) return 'image';
  if (m.voice !== undefined || m.audio !== undefined) return 'voice';
  if (m.video !== undefined || m.video_note !== undefined || m.animation !== undefined) {
    return 'video';
  }
  if (m.document !== undefined) return 'document';
  if (m.sticker !== undefined) return 'sticker';
  if (m.location !== undefined || m.venue !== undefined) return 'location';
  if (m.contact !== undefined) return 'contact';
  return 'unsupported';
}

function commandOf(m: TelegramMessage): { name: string; payload?: string } | undefined {
  const first = m.entities?.[0];
  if (!m.text || first?.type !== 'bot_command' || first.offset !== 0) return undefined;
  // "/start@ShopBot diwali_ad" → name "start", payload "diwali_ad"
  const name = m.text.slice(1, first.length).split('@')[0]!.toLowerCase();
  const payload = m.text.slice(first.length).trim();
  return payload ? { name, payload } : { name };
}

const providerId = (m: TelegramMessage) => `${m.chat.id}:${m.message_id}`;

export function parseTelegramUpdate(payload: unknown): InboundEvent[] {
  const parsed = update.safeParse(payload);
  if (!parsed.success) return [{ type: 'ignored', reason: 'malformed update' }];
  const u = parsed.data;

  if (u.message) {
    const m = u.message;
    if (!m.from) return [{ type: 'ignored', reason: 'message without a sender' }];
    return [
      {
        type: 'message',
        chat: toChat(m.chat),
        threadId: m.message_thread_id,
        sender: toSender(m.from),
        providerMessageId: providerId(m),
        sentAt: new Date(m.date * 1000),
        sequence: m.message_id,
        kind: kindOf(m),
        text: m.text ?? m.caption ?? m.sticker?.emoji,
        command: commandOf(m),
        forwarded: m.forward_origin !== undefined,
        mediaGroupId: m.media_group_id,
        media: mediaOf(m),
        contact: m.contact && {
          phone: m.contact.phone_number,
          isSendersOwn: m.contact.user_id === m.from.id,
        },
      },
    ];
  }

  if (u.edited_message) {
    const m = u.edited_message;
    if (!m.from) return [{ type: 'ignored', reason: 'edit without a sender' }];
    return [
      {
        type: 'message_edited',
        chat: toChat(m.chat),
        sender: toSender(m.from),
        providerMessageId: providerId(m),
        text: m.text ?? m.caption,
        editedAt: new Date((m.edit_date ?? m.date) * 1000),
      },
    ];
  }

  if (u.callback_query) {
    const q = u.callback_query;
    return [
      {
        type: 'button_tap',
        callbackId: q.id,
        chat: q.message && toChat(q.message.chat),
        sender: toSender(q.from),
        data: q.data,
      },
    ];
  }

  if (u.my_chat_member) {
    const { chat: c, from, old_chat_member: before, new_chat_member: after } = u.my_chat_member;
    const ref = toChat(c);
    const actor = toSender(from);
    if (ref.kind === 'private') {
      if (after.status === 'kicked')
        return [{ type: 'membership', chat: ref, actor, change: 'blocked' }];
      if (after.status === 'member' && before.status === 'kicked') {
        return [{ type: 'membership', chat: ref, actor, change: 'unblocked' }];
      }
      return [{ type: 'ignored', reason: 'membership change without effect' }];
    }
    const joined = ['member', 'administrator'].includes(after.status);
    const wasOut = ['left', 'kicked'].includes(before.status);
    if (joined && wasOut)
      return [{ type: 'membership', chat: ref, actor, change: 'added_to_group' }];
    if (!joined) return [{ type: 'membership', chat: ref, actor, change: 'removed_from_group' }];
    return [{ type: 'ignored', reason: 'membership change without effect' }];
  }

  return [{ type: 'ignored', reason: 'update type not handled' }];
}
