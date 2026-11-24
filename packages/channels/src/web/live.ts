/**
 * Live events for web chats (ARCHITECTURE §18.10): what the worker tells a conversation's open
 * connections. IDs only — the text stays in PostgreSQL, and the API reads it from there before
 * it streams a message (nothing personal sits in Redis, ARCHITECTURE §3).
 */
export type WebLiveEvent =
  | { readonly type: 'message'; readonly messageId: string }
  | { readonly type: 'typing'; readonly typing: boolean };

export interface WebLiveTarget {
  readonly tenantId: string;
  readonly conversationId: string;
}

/** Implemented over Redis Streams by @replyo/live; the core only knows this interface. */
export interface WebLivePublisher {
  /** Appends the event to the conversation's stream; returns its ID (the SSE event ID). */
  publish(target: WebLiveTarget, event: WebLiveEvent): Promise<string>;
}
