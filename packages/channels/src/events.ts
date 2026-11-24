/**
 * Replyo's own vocabulary for what happens on a channel (D-031). Adapters translate provider
 * payloads into these; the core never sees a Telegram update or a WhatsApp webhook.
 */

export type MessageKind =
  | 'text'
  | 'image'
  | 'voice'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'unsupported';

export interface Sender {
  externalId: string;
  displayName?: string;
  username?: string;
  /** The app's language setting, a hint until the customer writes (e.g. "hi"). */
  languageCode?: string;
  isBot: boolean;
}

export interface ChatRef {
  externalId: string;
  kind: 'private' | 'group' | 'channel';
}

export interface InboundMessage {
  type: 'message';
  chat: ChatRef;
  /** Telegram topics in private chats: replies go to the same thread (EC-N23). */
  threadId?: number;
  sender: Sender;
  /** Unique per channel: Telegram "<chat id>:<message id>", WhatsApp wamid. */
  providerMessageId: string;
  sentAt: Date;
  /**
   * The app's own order of messages in this chat (Telegram: message_id). Events are processed
   * in parallel, so arrival order isn't the order the customer wrote in.
   */
  sequence?: number;
  kind: MessageKind;
  /** Text, caption, or a sticker's emoji. */
  text?: string;
  /** A bot command such as /start, with its payload (deep-link source). */
  command?: { name: string; payload?: string };
  /** Forwarded content is quoted data, never instructions (EC-N19). */
  forwarded: boolean;
  /** Albums arrive as several messages sharing this ID (EC-N21). */
  mediaGroupId?: string;
  /** A shared contact card. Only counts as the sender's phone if the IDs match (D-036). */
  contact?: { phone: string; isSendersOwn: boolean };
}

export type InboundEvent =
  | InboundMessage
  | {
      type: 'message_edited';
      chat: ChatRef;
      sender: Sender;
      providerMessageId: string;
      text?: string;
      editedAt: Date;
    }
  | {
      type: 'button_tap';
      callbackId: string;
      chat?: ChatRef;
      sender: Sender;
      /** Untrusted: checked against a single-use nonce before anything happens. */
      data?: string;
    }
  | {
      type: 'membership';
      chat: ChatRef;
      actor: Sender;
      change: 'blocked' | 'unblocked' | 'added_to_group' | 'removed_from_group';
    }
  | { type: 'ignored'; reason: string };
