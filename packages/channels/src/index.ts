/**
 * Channel adapters (D-031, ARCHITECTURE §18).
 *
 * This package is the only code that knows about WhatsApp or Telegram. The rest of
 * Replyo works with the normalised types below. Phase 0 defines the contract; the
 * WhatsApp and Telegram adapters that implement it arrive in Phase 1.
 */

export const CHANNEL_TYPES = ['whatsapp', 'telegram'] as const;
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
  /** Where a verified phone number comes from: the sender ID itself, or a contact the customer shares. */
  readonly verifiedPhoneSource: 'sender_id' | 'shared_contact';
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

export type MessageKind =
  | 'text'
  | 'image'
  | 'voice'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'button'
  | 'unsupported';

/** Provider events, translated into Replyo's own vocabulary. */
export type NormalizedEvent =
  | {
      readonly kind: 'message';
      readonly providerMessageId: string;
      readonly externalUserId: string;
      readonly messageKind: MessageKind;
      readonly sentAt: Date;
    }
  | { readonly kind: 'message_edited'; readonly providerMessageId: string; readonly editedAt: Date }
  | {
      readonly kind: 'status';
      readonly providerMessageId: string;
      readonly status: 'sent' | 'delivered' | 'read' | 'failed';
    }
  | {
      readonly kind: 'command';
      readonly externalUserId: string;
      readonly intent: 'start' | 'stop' | 'help' | 'human' | 'privacy' | 'delete_my_data';
    }
  | {
      readonly kind: 'subscription';
      readonly externalUserId: string;
      readonly state: 'blocked' | 'unblocked';
    }
  | { readonly kind: 'channel_alert'; readonly code: string };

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
  parse(payload: unknown): NormalizedEvent[];
  /** Turns our reply into the provider's format, split to fit `caps.maxTextLength`. */
  render(markdown: string): string[];
  /** Maps any provider error to a retry decision. */
  classifyError(error: unknown): SendErrorClass;
}
