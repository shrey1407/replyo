'use client';

import { autoTheme, ChatBubble, ReplyoProvider } from '@replyo/react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

/**
 * The shop's chat: the bot's publishable key, and — for a logged-in customer — an identity token
 * from the shop's own server (/api/replyo-token), so their chat follows them to any device.
 */
export function ChatProvider({
  apiUrl,
  publishableKey,
  userId,
  children,
}: {
  apiUrl: string;
  publishableKey: string;
  userId: string | null;
  children: ReactNode;
}) {
  const getIdentityToken = useCallback(async () => {
    const response = await fetch('/api/replyo-token', { cache: 'no-store' });
    return response.status === 200 ? response.text() : null;
  }, []);

  // When someone logs in or out, the chat switches to them (a new user never sees the last one's chat).
  const [identityToken, setIdentityToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    if (!userId) setIdentityToken(null);
    else {
      // The shop's own server didn't answer: chat anonymously rather than not at all.
      void getIdentityToken()
        .catch(() => null)
        .then((token) => !cancelled && setIdentityToken(token));
    }
    return () => {
      cancelled = true;
    };
  }, [userId, getIdentityToken]);

  return (
    <ReplyoProvider
      apiUrl={apiUrl}
      publishableKey={publishableKey}
      getIdentityToken={getIdentityToken}
      identityToken={identityToken}
      theme={autoTheme({ accentColor: '#8a5a2b', radius: 'large' })}
    >
      {children}
      <ChatBubble />
    </ReplyoProvider>
  );
}
