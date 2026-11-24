import { whatsapp } from '@replyo/channels';
import { randomToken, sha256, type Keyring } from '@replyo/crypto';
import { isUniqueViolation, schema, withTenant, type Db } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { assertChannelAllowed, BotError } from '../bots.js';

const { bots, channels, conversations, whatsappAccounts } = schema;

export type WhatsAppConnectErrorCode =
  | 'invalid_input'
  | 'invalid_credentials'
  | 'already_connected'
  | 'meta_unreachable'
  | 'bot_type_not_allowed'
  | 'unknown_bot';

/** A connect problem the owner can act on. Messages are safe to show: no secrets in them. */
export class WhatsAppConnectError extends Error {
  constructor(
    readonly code: WhatsAppConnectErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppConnectError';
  }
}

export interface ConnectWhatsAppOptions {
  db: Db;
  keyring: Keyring;
  graphBaseUrl: string;
  apiVersion: string;
  tenantId: string;
  /** The Replyo bot that answers on this number (D-051). Never a start-from-scratch bot. */
  botId: string;
  phoneNumberId: string;
  wabaId: string;
  accessToken: string;
  /** The Meta app's secret: proves each webhook came from that app (HMAC, D-029). */
  appSecret: string;
  /** For Meta's webhook handshake. Made up for the owner when not given. */
  verifyToken?: string;
}

export interface ConnectedWhatsApp {
  channelId: string;
  displayPhone: string;
  verifiedName: string;
  /** Where the business's Meta app must send webhooks: the api's base URL + this path. */
  webhookPath: string;
  /** Shown to the owner once, to paste into Meta's webhook settings; only its hash is kept. */
  verifyToken: string;
}

/** Encryption contexts: each secret is bound to its own row (D-044). */
export const whatsAppTokenContext = (channelId: string) => `whatsapp_accounts.token:${channelId}`;
export const whatsAppAppSecretContext = (channelId: string) =>
  `whatsapp_accounts.app_secret:${channelId}`;

const PHONE_NUMBER_ID = /^\d{5,20}$/;
const APP_SECRET = /^[A-Za-z0-9]{16,128}$/;

/**
 * Connects a business's WhatsApp number, bring-your-own style (D-029): their Meta app, their
 * access token and app secret. The credentials are checked against Meta first; the number is
 * saved paused and switched on only once everything is in place. One live WhatsApp number per
 * business: connecting another retires the old one.
 */
export async function connectWhatsAppNumber(
  options: ConnectWhatsAppOptions,
): Promise<ConnectedWhatsApp> {
  const { db, keyring, tenantId, botId, phoneNumberId } = options;
  if (!PHONE_NUMBER_ID.test(phoneNumberId) || !PHONE_NUMBER_ID.test(options.wabaId)) {
    throw new WhatsAppConnectError(
      'invalid_input',
      'The phone number ID and WhatsApp Business Account ID are numbers from Meta.',
    );
  }
  if (!APP_SECRET.test(options.appSecret) || options.accessToken.trim().length < 20) {
    throw new WhatsAppConnectError(
      'invalid_input',
      "That doesn't look like an access token and app secret from Meta.",
    );
  }

  const client = whatsapp.createWhatsAppClient({
    baseUrl: options.graphBaseUrl,
    apiVersion: options.apiVersion,
    phoneNumberId,
    accessToken: options.accessToken,
  });
  let info: whatsapp.PhoneNumberInfo;
  try {
    info = await client.getPhoneNumber();
  } catch (err) {
    if (err instanceof whatsapp.WhatsAppApiError) {
      throw new WhatsAppConnectError(
        'invalid_credentials',
        'Meta rejected these credentials. Check the phone number ID and the access token.',
      );
    }
    throw new WhatsAppConnectError('meta_unreachable', 'Could not reach Meta. Try again shortly.');
  }

  const verifyToken = options.verifyToken ?? randomToken(24);
  const webhookKey = randomToken(16);
  let channelId: string;
  try {
    channelId = await withTenant(db, tenantId, async (tx) => {
      // Locked, so deleting the bot (dashboard/bots.ts) and connecting it can't interleave.
      const [bot] = await tx.select().from(bots).where(eq(bots.id, botId)).for('update');
      if (!bot || bot.deletedAt) throw new WhatsAppConnectError('unknown_bot', 'No such bot.');
      try {
        assertChannelAllowed(bot, 'whatsapp');
      } catch (err) {
        if (err instanceof BotError)
          throw new WhatsAppConnectError('bot_type_not_allowed', err.message);
        throw err;
      }

      const [existing] = await tx
        .select({ channelId: whatsappAccounts.channelId, botId: channels.botId })
        .from(whatsappAccounts)
        .innerJoin(channels, eq(channels.id, whatsappAccounts.channelId))
        .where(eq(whatsappAccounts.phoneNumberId, phoneNumberId));
      const id = existing?.channelId ?? uuidv7();

      // One live WhatsApp number per Replyo bot: connecting one retires any other.
      const retired = await tx
        .update(channels)
        .set({ status: 'disconnected', webhookKey: null })
        .where(
          and(
            eq(channels.botId, botId),
            eq(channels.type, 'whatsapp'),
            ne(channels.status, 'disconnected'),
            ne(channels.id, id),
          ),
        )
        .returning({ id: channels.id });
      if (retired.length > 0) {
        await tx
          .update(whatsappAccounts)
          .set({ tokenCiphertext: null, appSecretCiphertext: null, verifyTokenHash: null })
          .where(
            inArray(
              whatsappAccounts.channelId,
              retired.map((r) => r.id),
            ),
          );
      }

      const secrets = {
        tokenCiphertext: keyring.seal(options.accessToken, whatsAppTokenContext(id)),
        appSecretCiphertext: keyring.seal(options.appSecret, whatsAppAppSecretContext(id)),
        verifyTokenHash: sha256(verifyToken),
        keyVersion: keyring.currentVersion,
        displayPhone: info.displayPhoneNumber,
        wabaId: options.wabaId,
      };
      if (existing) {
        await tx
          .update(channels)
          .set({ botId, status: 'paused', displayName: info.displayPhoneNumber, webhookKey })
          .where(eq(channels.id, id));
        if (existing.botId !== botId) {
          await tx.update(conversations).set({ botId }).where(eq(conversations.channelId, id));
        }
        await tx.update(whatsappAccounts).set(secrets).where(eq(whatsappAccounts.channelId, id));
      } else {
        await tx.insert(channels).values({
          id,
          tenantId,
          botId,
          type: 'whatsapp',
          status: 'paused',
          displayName: info.displayPhoneNumber,
          webhookKey,
        });
        await tx
          .insert(whatsappAccounts)
          .values({ ...secrets, tenantId, channelId: id, phoneNumberId });
      }
      await tx
        .update(channels)
        .set({ status: 'active', connectedAt: new Date() })
        .where(eq(channels.id, id));
      return id;
    });
  } catch (err) {
    if (isUniqueViolation(err, 'whatsapp_accounts_phone_number_id_key')) {
      // Deliberately doesn't say which business has it (EC-I13).
      throw new WhatsAppConnectError(
        'already_connected',
        'This WhatsApp number is already connected to another Replyo business.',
      );
    }
    throw err;
  }

  return {
    channelId,
    displayPhone: info.displayPhoneNumber,
    verifiedName: info.verifiedName,
    webhookPath: `/webhooks/whatsapp/t/${webhookKey}`,
    verifyToken,
  };
}
