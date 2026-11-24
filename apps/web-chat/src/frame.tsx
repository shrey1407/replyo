import { ChatPanel, lightTheme, ReplyoProvider, useReplyoChat } from '@replyo/react';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { readMessage, type ToFrame, type ToHost } from './protocol.js';

/**
 * The bubble's iframe page (GET /v1/frame?key=…&parent=…): the kit's <ChatPanel /> on Replyo's
 * own origin. The API only lets browsers show it inside the bot's allowed sites
 * (frame-ancestors), and it only listens to the page that opened it (T-37).
 */

const page = document.getElementById('replyo')!;
const params = new URLSearchParams(location.search);
const key = params.get('key') ?? '';
const parentOrigin = params.get('parent') ?? '';
const nonce = page.dataset.nonce;
const accent = page.dataset.accent;

const tellHost = (message: ToHost) => {
  if (window.parent !== window && parentOrigin) window.parent.postMessage(message, parentOrigin);
};

/** Tells the page about replies, so the launcher can count them while the chat is closed. */
function ReplyWatcher() {
  const { messages } = useReplyoChat();
  const replies = messages.filter((m) => m.author !== 'visitor').length;
  const seen = useRef(replies);
  useEffect(() => {
    if (replies > seen.current) tellHost({ type: 'replyo:reply' });
    seen.current = replies;
  }, [replies]);
  return null;
}

function Frame() {
  const [identityToken, setIdentityToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== parentOrigin || event.source !== window.parent) return;
      const message = readMessage<ToFrame>(event.data);
      if (message?.type === 'replyo:identify') setIdentityToken(message.token);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') tellHost({ type: 'replyo:close' });
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return (
    <ReplyoProvider
      apiUrl={location.origin}
      publishableKey={key}
      identityToken={identityToken}
      locale={navigator.language}
      nonce={nonce}
      theme={lightTheme(accent && /^#[0-9a-f]{3,8}$/i.test(accent) ? { accentColor: accent } : {})}
    >
      <ReplyWatcher />
      <ChatPanel autoFocus onClose={() => tellHost({ type: 'replyo:close' })} />
    </ReplyoProvider>
  );
}

// Written as React; build.mjs compiles it with Preact, which is much smaller.
createRoot(page).render(<Frame />);
