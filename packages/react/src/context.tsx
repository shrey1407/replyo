'use client';

import { createReplyoClient, type ReplyoClient, type StorageLike } from '@replyo/client';
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { stringsFor, type Strings } from './strings.js';
import { lightTheme, type Theme } from './theme.js';

/**
 * ReplyoProvider: one chat client for the components under it (D-052). Like RainbowKit's
 * provider, it renders nothing itself. On a server (Next.js) nothing chat-related happens: the
 * client starts in an effect, in the browser only (EC-R06). Each provider has its own client,
 * so two bots on one page never share state (EC-R07).
 */

export interface ReplyoProviderProps {
  /** Where the chat API lives, e.g. https://api.your-replyo.example. */
  apiUrl: string;
  /** The bot's publishable key (`pk_…`). */
  publishableKey?: string;
  /** Replyo's own pages: the bot's handle instead of a key. */
  bot?: string;
  /** A logged-in user's identity token, signed by your server. Change it when the user changes. */
  identityToken?: string | null;
  /** Called when a token is needed or has expired: return a fresh one from your server, or null. */
  getIdentityToken?: () => Promise<string | null | undefined> | string | null | undefined;
  /** "en" or "hi" (also "hi-IN"…): the kit's language, and a hint for the bot. */
  locale?: string;
  /** Override any text the kit shows. */
  strings?: Partial<Strings>;
  /** lightTheme(), darkTheme() or autoTheme(). */
  theme?: Theme;
  /** A CSP nonce for the kit's <style> elements, if your site requires one. */
  nonce?: string;
  /** Where the anonymous visitor's ID is kept (default: localStorage). */
  storage?: StorageLike | null;
  /** Bring your own client (tests, or sharing one with non-React code). */
  client?: ReplyoClient;
  children?: ReactNode;
}

export interface ReplyoContextValue {
  client: ReplyoClient;
  strings: Strings;
  theme: Theme;
  nonce?: string;
}

const ReplyoContext = createContext<ReplyoContextValue | null>(null);

export function ReplyoProvider(props: ReplyoProviderProps) {
  const { apiUrl, publishableKey, bot, storage } = props;
  // The latest callback, without recreating the client when the function changes.
  const getToken = useRef(props.getIdentityToken);
  getToken.current = props.getIdentityToken;
  const initialToken = useRef(props.identityToken);

  const client = useMemo(
    () =>
      props.client ??
      createReplyoClient({
        apiUrl,
        publishableKey,
        bot,
        locale: props.locale,
        storage,
        identityToken: initialToken.current,
        getIdentityToken: props.getIdentityToken ? () => getToken.current?.() ?? null : undefined,
      }),
    // A new client only for another API, key or bot; everything else is passed along.
    [props.client, apiUrl, publishableKey, bot],
  );

  useEffect(() => {
    void client.start();
    return () => client.stop();
  }, [client]);

  const { identityToken } = props;
  useEffect(() => {
    if (identityToken === undefined) return;
    void client.identify(identityToken);
  }, [client, identityToken]);

  const value = useMemo<ReplyoContextValue>(
    () => ({
      client,
      strings: stringsFor(props.locale, props.strings),
      theme: props.theme ?? lightTheme(),
      nonce: props.nonce,
    }),
    [client, props.locale, props.strings, props.theme, props.nonce],
  );
  return <ReplyoContext.Provider value={value}>{props.children}</ReplyoContext.Provider>;
}

export function useReplyoContext(): ReplyoContextValue {
  const value = useContext(ReplyoContext);
  if (!value) {
    throw new Error('Replyo: wrap your app (or this part of it) in <ReplyoProvider>.');
  }
  return value;
}
