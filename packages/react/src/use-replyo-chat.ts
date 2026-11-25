'use client';

import type { ChatMessage, ChatState, ReplyoClient } from '@replyo/client';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useReplyoContext } from './context.js';

/**
 * The headless hook (like RainbowKit's ConnectButton.Custom): everything the kit's components
 * use, for your own design.
 *
 *   const { messages, send, isTyping, status, error } = useReplyoChat();
 */
export interface ReplyoChat extends ChatState {
  /** Sends a message; it shows at once, and is retried until saved (offline included). */
  send: (text: string) => ChatMessage;
  /** Sends a failed message again. */
  retry: (clientMessageId: string) => void;
  loadOlder: () => Promise<void>;
  /** After the person passed the Turnstile check shown for `botCheck`. */
  solveBotCheck: (token: string) => Promise<void>;
  /** 👍/👎 on an AI answer; null takes it back. */
  rate: (messageId: string, rating: 'up' | 'down' | null) => Promise<void>;
  client: ReplyoClient;
}

export function useReplyoChat(): ReplyoChat {
  const { client } = useReplyoContext();
  const subscribe = useCallback((onChange: () => void) => client.subscribe(onChange), [client]);
  // On the server, and while hydrating, this is the client's idle state: nothing has started.
  const state = useSyncExternalStore(subscribe, client.getState, client.getState);
  return useMemo(
    () => ({
      ...state,
      send: (text: string) => client.send(text),
      retry: (clientMessageId: string) => client.retry(clientMessageId),
      loadOlder: () => client.loadOlder(),
      solveBotCheck: (token: string) => client.solveBotCheck(token),
      rate: (messageId: string, rating: 'up' | 'down' | null) => client.rate(messageId, rating),
      client,
    }),
    [state, client],
  );
}
