import type { ReplyoError } from './errors.js';

/** Who wrote a message: the person chatting, the bot (AI or Replyo), or a person from the team. */
export type Author = 'visitor' | 'bot' | 'agent';

/** A piece of the bot's content an answer was based on. */
export interface Source {
  title: string;
  url?: string;
  page?: number;
}

/** Extra details on a message. Fields this version doesn't know are passed through untouched. */
export interface MessagePayload {
  sources?: Source[];
  /** The AI's own answer: the visitor may rate it with `rate()`. */
  rateable?: boolean;
  /** The visitor's 👍 ("up") or 👎 ("down"), if they gave one. */
  rating?: 'up' | 'down';
  readonly [field: string]: unknown;
}

/**
 * pending: waiting for a connection · sending: on its way · sent: saved by Replyo ·
 * failed: refused (see the chat's error), can be retried.
 */
export type MessageStatus = 'pending' | 'sending' | 'sent' | 'failed';

export interface ChatMessage {
  /** Replyo's ID, or `local:<clientMessageId>` until Replyo has saved it. */
  id: string;
  author: Author;
  /** Always plain text: render it as text, never as HTML. */
  text: string;
  /** ISO 8601. */
  createdAt: string;
  /** The visitor's own messages: the ID this client gave them (a retry reuses it). */
  clientMessageId?: string;
  status: MessageStatus;
  payload: MessagePayload;
}

/** A session the app's own server started (the `getSession` option). */
export interface ServerSession {
  token: string;
  /** ISO 8601. */
  expiresAt: string;
  bot: BotInfo;
}

export interface BotInfo {
  name: string;
  handle: string;
  greeting: string | null;
  language: 'auto' | 'en' | 'hi';
  /** A person from the team can take over. */
  handoff: boolean;
  /** Linked from the notice shown before the first message. */
  privacyUrl: string;
  appearance: Readonly<Record<string, unknown>>;
}

/**
 * idle: not started · connecting / reconnecting · live: replies arrive as they happen ·
 * polling: this environment can't stream, so the history is checked every few seconds ·
 * offline: the device has no connection.
 */
export type ConnectionState =
  'idle' | 'connecting' | 'live' | 'reconnecting' | 'polling' | 'offline';

export interface ChatState {
  /**
   * idle → starting → ready; error when the chat can't start (see `error`); unavailable when
   * the bot is paused, a draft, or its account is closing (`bot_unavailable`): not an error the
   * person can fix, so say the chat isn't available right now.
   */
  status: 'idle' | 'starting' | 'ready' | 'error' | 'unavailable';
  connection: ConnectionState;
  /** Oldest first. */
  messages: readonly ChatMessage[];
  /** The bot is writing a reply. */
  isTyping: boolean;
  bot: BotInfo | null;
  /** user: signed in through your server's identity token · visitor: anonymous. */
  identity: 'visitor' | 'user' | null;
  /** Older messages can be loaded. */
  hasMore: boolean;
  loadingOlder: boolean;
  error: ReplyoError | null;
  /** The bot is under attack: show Cloudflare Turnstile with this site key, then call solveBotCheck. */
  botCheck: { siteKey: string } | null;
}

/** Where the client keeps the anonymous visitor's ID and session (localStorage by default). */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
