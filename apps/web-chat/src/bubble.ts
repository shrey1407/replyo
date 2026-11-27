import { readMessage, type ToFrame, type ToHost } from './protocol.js';

/**
 * The script-tag bubble's loader (ARCHITECTURE §18.10, D-047), kept tiny:
 *
 *   <script src="https://<replyo>/v1/bubble.js" data-key="pk_…" async></script>
 *
 * It asks Replyo whether this site may show the bot (the key's allowed origins); if not, it
 * draws nothing and the page carries on (EC-P01, EC-P08). Otherwise it draws a launcher in a
 * shadow root (the page's CSS can't reach it) and, on the first click, opens the chat in
 * an iframe from Replyo's origin, which browsers only show inside allowed sites
 * (frame-ancestors). The page and the chat talk through postMessage, checking origins (T-37).
 *
 *   window.Replyo.identify(token)   a logged-in user (a token your server signed), or null
 *   window.Replyo.open() / close()
 */

interface ReplyoApi {
  identify(token: string | null): void;
  open(): void;
  close(): void;
}

declare global {
  interface Window {
    Replyo?: ReplyoApi & { q?: [keyof ReplyoApi, unknown][] };
  }
}

const script = document.currentScript as HTMLScriptElement | null;
const key = script?.dataset.key ?? '';
const position = script?.dataset.position === 'bottom-left' ? 'left' : 'right';

function start(base: string) {
  let frame: HTMLIFrameElement | undefined;
  let open = false;
  let unread = 0;
  let token: string | null | undefined;

  const host = document.createElement('div');
  host.setAttribute('data-replyo', '');
  // Open, so tests and assistive tools can see the launcher; the chat itself is in the iframe.
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
:host{all:initial}
.launcher{position:fixed;bottom:20px;${position}:20px;z-index:2147483000;width:56px;height:56px;border:0;border-radius:999px;background:var(--accent,#4f46e5);color:#fff;cursor:pointer;box-shadow:0 12px 32px rgba(15,15,30,.25);display:grid;place-items:center;padding:0}
.launcher:focus-visible{outline:3px solid #fff;outline-offset:-6px}
.badge{position:absolute;top:-2px;right:-2px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:#b91c1c;color:#fff;font:600 12px/20px system-ui,sans-serif;text-align:center}
.badge[hidden]{display:none}
.frame{position:fixed;bottom:88px;${position}:20px;z-index:2147483000;width:380px;height:min(620px,calc(100vh - 120px));border:0;border-radius:16px;box-shadow:0 16px 48px rgba(15,15,30,.25);background:#fff;color-scheme:normal}
.frame[hidden]{display:none}
@media (max-width:480px){.frame{inset:0;width:100%;height:100%;border-radius:0}}`;
  const button = document.createElement('button');
  button.className = 'launcher';
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', 'Open chat');
  button.innerHTML =
    '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6A.5.5 0 0 1 5 19.2V16a1 1 0 0 1-1-1z"/></svg>';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.hidden = true;
  button.append(badge);
  root.append(style, button);

  const post = (message: ToFrame) => frame?.contentWindow?.postMessage(message, base);
  const setOpen = (next: boolean) => {
    open = next;
    if (next && !frame) {
      frame = document.createElement('iframe');
      frame.className = 'frame';
      frame.title = 'Chat';
      frame.src = `${base}/v1/frame?key=${encodeURIComponent(key)}&parent=${encodeURIComponent(location.origin)}`;
      frame.setAttribute('allow', 'clipboard-write');
      frame.addEventListener('load', () => {
        if (token !== undefined) post({ type: 'replyo:identify', token });
        post({ type: 'replyo:visible', open });
      });
      root.append(frame);
    }
    if (frame) frame.hidden = !next;
    post({ type: 'replyo:visible', open: next });
    button.setAttribute('aria-expanded', String(next));
    button.setAttribute('aria-label', next ? 'Close chat' : 'Open chat');
    if (next) {
      unread = 0;
      badge.hidden = true;
      frame?.focus();
    }
  };
  button.addEventListener('click', () => setOpen(!open));

  // Only the chat's own iframe may talk to us, and only in the agreed shapes (T-37).
  window.addEventListener('message', (event) => {
    if (event.origin !== base || !frame || event.source !== frame.contentWindow) return;
    const message = readMessage<ToHost>(event.data);
    if (message?.type === 'replyo:close') {
      setOpen(false);
      button.focus();
    } else if (message?.type === 'replyo:ready') {
      // The chat is listening and waits for this to start: who is chatting (null: nobody is
      // logged in), so a logged-in visitor's chat never begins as an anonymous one.
      post({ type: 'replyo:identify', token: token ?? null });
    } else if (message?.type === 'replyo:reply' && !open) {
      unread += 1;
      badge.textContent = String(unread);
      badge.hidden = false;
      badge.setAttribute('aria-label', unread === 1 ? '1 new message' : `${unread} new messages`);
    }
  });

  const api: ReplyoApi = {
    identify(next) {
      token = typeof next === 'string' && next.length < 4_096 ? next : null;
      post({ type: 'replyo:identify', token });
    },
    open: () => setOpen(true),
    close: () => setOpen(false),
  };
  // Calls made before the loader finished (window.Replyo.q) run now.
  const queued = window.Replyo?.q ?? [];
  window.Replyo = api;
  for (const [method, arg] of queued) {
    if (method === 'identify') api.identify(arg as string | null);
    else if (method === 'open' || method === 'close') api[method]();
  }
  (document.body ?? document.documentElement).append(host);
  return host;
}

async function boot() {
  // The snippet pasted twice: one bubble is enough (checked before anything waits).
  const flagged = window as Window & { __replyoBubble?: boolean };
  if (flagged.__replyoBubble) return;
  flagged.__replyoBubble = true;
  if (!script || !/^pk_[A-Za-z0-9_-]{32}$/.test(key)) {
    console.warn('Replyo: add data-key="pk_…" (a publishable key) to the bubble script tag.');
    return;
  }
  const base = new URL(script.src).origin;
  try {
    // Is this site on the bot's list? A refusal means: draw nothing (EC-P01).
    const response = await fetch(`${base}/v1/bubble/config?key=${encodeURIComponent(key)}`, {
      credentials: 'omit',
    });
    if (!response.ok) {
      // Not on the list, or the bot is paused (EC-I110): either way, nothing is drawn.
      const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
      console.info(
        error === 'bot_unavailable'
          ? "Replyo: this chat isn't available right now (the bot isn't live)."
          : `Replyo: the chat isn't shown on ${location.origin} (not an allowed origin for this key).`,
      );
      return;
    }
    const config = (await response.json()) as { accentColor?: unknown };
    const host = start(base);
    if (typeof config.accentColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(config.accentColor)) {
      host.style.setProperty('--accent', config.accentColor);
    }
  } catch {
    // Blocked or offline: the page carries on without the chat (EC-P08).
  }
}

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', () => void boot());
else void boot();
