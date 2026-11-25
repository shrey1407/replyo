/**
 * Channel adapters (D-031, ARCHITECTURE §18).
 *
 * This package is the only code that knows about WhatsApp or Telegram. The rest of
 * Replyo works with the normalised types below. Phase 0 defines the contract; the
 * WhatsApp and Telegram adapters that implement it arrive in Phase 1.
 */

export const CHANNEL_TYPES = ['whatsapp', 'telegram', 'web'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** What a channel can and can't do — the core asks these questions instead of checking the type. */
export interface ChannelCaps {
  /** Hours after the customer's last message during which free-form replies are allowed; null = no window. */
  readonly replyWindowHours: number | null;
  /** The provider reports delivered/read receipts. */
  readonly deliveryReceipts: boolean;
  /** The provider charges per message, so cost tracking applies. */
  readonly chargesPerMessage: boolean;
  /** The business may start a conversation (WhatsApp templates); otherwise only the customer can. */
  readonly businessCanStartChat: boolean;
  /**
   * Where a verified phone number comes from: the sender ID itself, a contact the customer
   * shares, or (web) an identity token signed by the owner's server.
   */
  readonly verifiedPhoneSource: 'sender_id' | 'shared_contact' | 'signed_token';
  /** Longest text message the provider accepts, in characters. */
  readonly maxTextLength: number;
}

export const CHANNEL_CAPS: Readonly<Record<ChannelType, ChannelCaps>> = {
  whatsapp: {
    replyWindowHours: 24,
    deliveryReceipts: true,
    chargesPerMessage: true,
    businessCanStartChat: true,
    verifiedPhoneSource: 'sender_id',
    maxTextLength: 4096,
  },
  telegram: {
    replyWindowHours: null,
    deliveryReceipts: false,
    chargesPerMessage: false,
    businessCanStartChat: false,
    verifiedPhoneSource: 'shared_contact',
    maxTextLength: 4096,
  },
  web: {
    replyWindowHours: null,
    deliveryReceipts: false,
    chargesPerMessage: false,
    businessCanStartChat: false,
    verifiedPhoneSource: 'signed_token',
    maxTextLength: 4096,
  },
};

/** A webhook request exactly as received: raw bytes plus the headers adapters may need. */
export interface RawWebhook {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Buffer;
}

/** The webhook is genuine and we know which business and channel it belongs to. */
export interface RoutedWebhook {
  readonly ok: true;
  readonly tenantId: string;
  readonly channelId: string;
}

/** The webhook is rejected; the reason is for logs only, never for the response. */
export interface RejectedWebhook {
  readonly ok: false;
  readonly status: 401 | 404;
  readonly reason: string;
}

export type {
  ChatRef,
  InboundEvent,
  InboundMedia,
  InboundMessage,
  MessageKind,
  Sender,
} from './events.js';
import type { InboundEvent } from './events.js';

/** Errors are classified once, by the adapter, so the send worker knows what to do (ARCHITECTURE §4.5). */
export type SendErrorClass =
  | { readonly action: 'retry' }
  | { readonly action: 'retry_after'; readonly seconds: number }
  | { readonly action: 'give_up'; readonly reason: string }
  | { readonly action: 'pause_channel'; readonly reason: string };

/** The contract every channel adapter implements, and every adapter must pass the same contract tests. */
export interface ChannelAdapter {
  readonly type: ChannelType;
  readonly caps: ChannelCaps;
  /** api side: is this webhook genuine, and whose is it? */
  authenticate(request: RawWebhook): Promise<RoutedWebhook | RejectedWebhook>;
  /** worker side: a stored raw payload → Replyo's events. */
  parse(payload: unknown): InboundEvent[];
  /** Turns our reply into the provider's format, split to fit `caps.maxTextLength`. */
  render(markdown: string): string[];
  /** Maps any provider error to a retry decision. */
  classifyError(error: unknown): SendErrorClass;
}

export * as telegram from './telegram/index.js';
export * as whatsapp from './whatsapp/index.js';
export * as web from './web/index.js';
