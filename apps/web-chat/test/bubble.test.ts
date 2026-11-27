// @vitest-environment jsdom
/**
 * The script-tag loader (bubble.js): the chat's iframe waits for it to say who is chatting, so
 * a logged-in visitor's chat starts as them (D-047, T-37); a paused bot draws nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const API = 'https://api.replyo.test';
const KEY = `pk_${'k'.repeat(32)}`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.replaceChildren();
  delete (window as { __replyoBubble?: boolean }).__replyoBubble;
  delete window.Replyo;
});

/** Loads the loader as `<script src=".../v1/bubble.js" data-key="pk_…">` would. */
async function loadBubble(config: { status: number; body: unknown }) {
  const script = document.createElement('script');
  script.src = `${API}/v1/bubble.js`;
  script.dataset.key = KEY;
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  const fetch = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(config.body), { status: config.status })),
  );
  vi.stubGlobal('fetch', fetch);
  await import('../src/bubble.js');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
}

const launcher = () =>
  vi.waitFor(() => {
    const button = document.querySelector('[data-replyo]')?.shadowRoot?.querySelector('button');
    if (!button) throw new Error('no launcher yet');
    return button;
  });

describe('the bubble loader', () => {
  it("answers the chat's ready with the latest identify(), null when there is none", async () => {
    await loadBubble({ status: 200, body: { accentColor: null } });
    (await launcher()).click();
    const frame = document.querySelector('[data-replyo]')!.shadowRoot!.querySelector('iframe')!;
    const chat = frame.contentWindow!;
    const told = vi.spyOn(chat, 'postMessage').mockImplementation(() => undefined);
    const ready = (source: Window = chat, origin = API) =>
      window.dispatchEvent(
        new MessageEvent('message', { data: { type: 'replyo:ready' }, origin, source }),
      );
    const identities = () =>
      told.mock.calls.filter(
        ([message]) => (message as { type: string }).type === 'replyo:identify',
      );

    ready();
    expect(identities()).toEqual([[{ type: 'replyo:identify', token: null }, API]]);

    window.Replyo!.identify('token-for-asha');
    told.mockClear();
    ready(); // a chat that (re)loads asks again, and gets the latest
    expect(identities()).toEqual([[{ type: 'replyo:identify', token: 'token-for-asha' }, API]]);

    // Only the chat's own iframe, from Replyo's origin, is answered.
    told.mockClear();
    ready(window);
    ready(chat, 'https://evil.example');
    expect(identities()).toEqual([]);
  });

  it('draws nothing for a paused bot, and says why in the console', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await loadBubble({
      status: 403,
      body: { error: 'bot_unavailable', message: "This chat isn't available right now." },
    });
    await vi.waitFor(() => expect(info).toHaveBeenCalled());
    expect(info.mock.calls[0]?.[0]).toMatch(/isn't available right now/);
    expect(document.querySelector('[data-replyo]')).toBeNull();
  });
});
