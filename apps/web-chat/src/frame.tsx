import { ChatPanel, lightTheme, ReplyoProvider, useReplyoChat } from '@replyo/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { connectToHost } from './host.js';

/**
 * The bubble's iframe page (GET /v1/frame?key=…&parent=…): the kit's <ChatPanel /> on Replyo's
 * own origin. The API only lets browsers show it inside the bot's allowed sites
 * (frame-ancestors), and it only listens to the page that opened it (T-37).
 */

const page = document.getElementById('replyo')!;
const params = new URLSearchParams(location.search);
const key = params.get('key') ?? '';
const nonce = page.dataset.nonce;
const accent = page.dataset.accent;
// Listening starts now, before anything renders (see host.ts).
const host = connectToHost(params.get('parent') ?? '');

/** Tells the page about replies, so the launcher can count them while the chat is closed. */
function ReplyWatcher() {
  const { messages } = useReplyoChat();
  const replies = messages.filter((m) => m.author !== 'visitor').length;
  const seen = useRef(replies);
  useEffect(() => {
    if (replies > seen.current) host.tell({ type: 'replyo:reply' });
    seen.current = replies;
  }, [replies]);
  return null;
}

function Frame() {
  // The page's latest identify(): a logout or another user switches the chat (EC-P12).
  const identityToken = useSyncExternalStore(host.subscribe, host.identity);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') host.tell({ type: 'replyo:close' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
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
      <ChatPanel autoFocus onClose={() => host.tell({ type: 'replyo:close' })} />
    </ReplyoProvider>
  );
}

// Once it's known who is chatting, so the chat starts as them (see host.ts). Written as React;
// build.mjs compiles it with Preact, which is much smaller.
void host.ready.then(() => createRoot(page).render(<Frame />));
