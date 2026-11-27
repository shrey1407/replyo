import { readMessage, type ToFrame, type ToHost } from './protocol.js';

/**
 * The bubble iframe's side of the talk with the page that opened it (T-37): only that page (its
 * origin and its window) is listened to, and only in the agreed shapes.
 *
 * Who is chatting comes from the page's Replyo.identify(). It is listened for from the very
 * start, not in an effect (Preact runs those after the next frame), so nothing the page sends
 * while the chat loads is missed. And the chat starts only once it is known, so a logged-in
 * visitor's chat never begins as an anonymous one: the page is told we're listening (ready),
 * and its loader answers with its latest identify() (null: nobody is logged in). An older loader
 * (cached for a few minutes after an update) doesn't answer: `ready` resolves after `waitMs`
 * anyway, and a later identify() still switches the chat to the right person.
 */
export interface Host {
  /** Resolves when the chat can start: who is chatting is known, or we stopped waiting. */
  ready: Promise<void>;
  /** The page's latest identify() token (null: nobody); undefined until the page has said. */
  identity: () => string | null | undefined;
  /** Called after every identify() from the page (for useSyncExternalStore). */
  subscribe: (listener: () => void) => () => void;
  /** A message for the page (nothing when this isn't inside one). */
  tell: (message: ToHost) => void;
}

export function connectToHost(parentOrigin: string, waitMs = 1_000): Host {
  const embedded = window.parent !== window && parentOrigin !== '';
  let identity: string | null | undefined;
  const listeners = new Set<() => void>();
  let begin = () => {};
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });

  window.addEventListener('message', (event) => {
    if (event.origin !== parentOrigin || event.source !== window.parent) return;
    const message = readMessage<ToFrame>(event.data);
    if (message?.type !== 'replyo:identify') return;
    identity = typeof message.token === 'string' ? message.token : null;
    for (const listener of [...listeners]) listener();
    begin();
  });

  const tell = (message: ToHost) => {
    if (embedded) window.parent.postMessage(message, parentOrigin);
  };
  if (embedded) {
    tell({ type: 'replyo:ready' });
    setTimeout(begin, waitMs);
  } else begin();

  return {
    ready,
    identity: () => identity,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tell,
  };
}
