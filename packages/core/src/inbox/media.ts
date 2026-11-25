import { telegram, whatsapp, type InboundMedia } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import { telegramTokenContext } from '../telegram/connect.js';
import { whatsAppTokenContext } from '../whatsapp/connect.js';

const { channels, messages, telegramBots, whatsappAccounts } = schema;

/**
 * Customers' photos and documents in the inbox (D-105). Replyo keeps only the app's reference
 * (Telegram's file_id, WhatsApp's media ID); the file is fetched with the channel's own token
 * when someone on the team opens it, and nothing is stored. Only a few image types are ever
 * shown in the page; everything else is a download, so no file can run as a page.
 */

/** Bots can fetch files up to 20 MB from Telegram; the inbox takes the same from WhatsApp. */
export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/** Shown in the page as pictures: types a browser can only ever draw. Never SVG (it can script). */
const PICTURE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export type MediaErrorCode = 'not_found' | 'too_big' | 'unavailable';

export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

export interface MediaFile {
  body: Buffer;
  /** For a picture, its image type; anything else is sent as application/octet-stream. */
  contentType: string;
  /** A picture the page may show; otherwise a download. */
  picture: boolean;
  /** A safe file name for the download. */
  fileName: string;
}

export interface MediaDependencies {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  whatsapp?: { graphBaseUrl: string; apiVersion: string };
}

/** What the dashboard may know about a message's file, without its reference. */
export function mediaInfo(payload: Record<string, unknown>) {
  const media = payload.media as InboundMedia | undefined;
  if (!media || typeof media.ref !== 'string') return null;
  const mimeType = typeof media.mimeType === 'string' ? media.mimeType.toLowerCase() : undefined;
  return {
    picture: mimeType !== undefined && PICTURE_TYPES.has(mimeType),
    ...(typeof media.fileName === 'string' ? { fileName: media.fileName.slice(0, 255) } : {}),
    ...(typeof media.size === 'number' ? { size: media.size } : {}),
  };
}

/** Letters, digits and a few marks only: a name can't break the header or the file system. */
export function safeFileName(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._ -]+/gu, '_')
    .replace(/^[.\s_]+/, '')
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

export async function fetchMessageMedia(
  deps: MediaDependencies,
  tenantId: string,
  messageId: string,
): Promise<MediaFile> {
  const [row] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({
        message: messages,
        channelType: channels.type,
        telegramToken: telegramBots.tokenCiphertext,
        whatsappToken: whatsappAccounts.tokenCiphertext,
        phoneNumberId: whatsappAccounts.phoneNumberId,
      })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
      .leftJoin(whatsappAccounts, eq(whatsappAccounts.channelId, channels.id))
      .where(and(eq(messages.id, messageId), eq(messages.direction, 'inbound'))),
  );
  const media = row?.message.payload.media as InboundMedia | undefined;
  if (!row || !media || typeof media.ref !== 'string') {
    throw new MediaError('not_found', 'That message has no file.');
  }
  if (typeof media.size === 'number' && media.size > MEDIA_MAX_BYTES) {
    throw new MediaError('too_big', 'That file is over 20 MB: open it in the app instead.');
  }
  const fallback = row.message.kind === 'image' ? 'photo.jpg' : `${row.message.kind}-file`;
  const fileName = safeFileName(media.fileName, fallback);

  let body: Buffer;
  let mimeType = media.mimeType;
  try {
    if (row.channelType === 'telegram' && row.telegramToken) {
      const api = telegram.createTelegramClient({
        baseUrl: deps.telegramBaseUrl,
        token: deps.keyring.open(row.telegramToken, telegramTokenContext(row.message.channelId)),
      });
      const file = await api.getFile(media.ref);
      if (file.fileSize !== undefined && file.fileSize > MEDIA_MAX_BYTES) {
        throw new MediaError('too_big', 'That file is over 20 MB: open it in the app instead.');
      }
      body = await api.downloadFile(file.filePath, MEDIA_MAX_BYTES);
    } else if (
      row.channelType === 'whatsapp' &&
      row.whatsappToken &&
      row.phoneNumberId &&
      deps.whatsapp
    ) {
      const api = whatsapp.createWhatsAppClient({
        baseUrl: deps.whatsapp.graphBaseUrl,
        apiVersion: deps.whatsapp.apiVersion,
        phoneNumberId: row.phoneNumberId,
        accessToken: deps.keyring.open(
          row.whatsappToken,
          whatsAppTokenContext(row.message.channelId),
        ),
      });
      const file = await api.downloadMedia(media.ref, MEDIA_MAX_BYTES);
      body = file.body;
      mimeType ??= file.mimeType;
    } else {
      throw new MediaError('unavailable', "This chat's channel is no longer connected.");
    }
  } catch (err) {
    if (err instanceof MediaError) throw err;
    const status =
      (err as { httpStatus?: unknown; status?: unknown }).httpStatus ??
      (err as { status?: unknown }).status;
    if (status === 413) {
      throw new MediaError('too_big', 'That file is over 20 MB: open it in the app instead.');
    }
    // Expired or deleted on the app's side, or the app couldn't be reached.
    throw new MediaError('unavailable', "The app no longer has this file, or couldn't be reached.");
  }

  const type = mimeType?.toLowerCase();
  const picture = type !== undefined && PICTURE_TYPES.has(type) && looksLikeImage(body, type);
  return {
    body,
    contentType: picture ? type : 'application/octet-stream',
    picture,
    fileName,
  };
}

/** The bytes start like the image type claims (a file named .jpg that is really HTML is not one). */
function looksLikeImage(body: Buffer, type: string): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => body[i] === b);
  switch (type) {
    case 'image/jpeg':
      return starts(0xff, 0xd8, 0xff);
    case 'image/png':
      return starts(0x89, 0x50, 0x4e, 0x47);
    case 'image/gif':
      return starts(0x47, 0x49, 0x46, 0x38);
    case 'image/webp':
      return starts(0x52, 0x49, 0x46, 0x46) && body.subarray(8, 12).toString('latin1') === 'WEBP';
    default:
      return false;
  }
}
