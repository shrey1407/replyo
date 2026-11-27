// @vitest-environment jsdom
/**
 * The bubble iframe's side of the talk with the page (T-37): it listens from the very start,
 * tells the page it's ready, and lets the chat start only once it knows who is chatting — so a
 * logged-in visitor's chat never begins as an anonymous one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectToHost } from '../src/host.js';

const SHOP = 'https://shop.example';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** This test page plays the chat's iframe; another window plays the shop's page around it. */
function insideShopPage() {
  const outer = document.createElement('iframe');
  document.body.append(outer);
  const shop = outer.contentWindow!;
  const told = vi.spyOn(shop, 'postMessage').mockImplementation(() => undefined);
  vi.spyOn(window, 'parent', 'get').mockReturnValue(shop);
  const say = (data: unknown, origin = SHOP, source: Window = shop) =>
    window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
  return { told, say };
}

const settled = async (promise: Promise<void>) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
};

describe('the frame and its page', () => {
  it('says it is ready and waits for who is chatting, even when the answer comes at once', async () => {
    const { told, say } = insideShopPage();
    const host = connectToHost(SHOP);
    expect(told).toHaveBeenCalledWith({ type: 'replyo:ready' }, SHOP);
    expect(await settled(host.ready)).toBe(false); // no chat yet: nobody has said who it is

    // The loader's answer arrives before anything has rendered: it is not lost.
    say({ type: 'replyo:identify', token: 'token-for-asha' });
    expect(await settled(host.ready)).toBe(true);
    expect(host.identity()).toBe('token-for-asha');
  });

  it('starts as nobody (null) when the page says no one is logged in', async () => {
    const { say } = insideShopPage();
    const host = connectToHost(SHOP);
    say({ type: 'replyo:identify', token: null });
    await host.ready;
    expect(host.identity()).toBeNull();
  });

  it('passes on later changes, and listens only to its own page', async () => {
    const { say } = insideShopPage();
    const host = connectToHost(SHOP);
    say({ type: 'replyo:identify', token: 'token-for-asha' });
    await host.ready;
    const changed = vi.fn();
    host.subscribe(changed);

    say({ type: 'replyo:identify', token: 'forged' }, 'https://evil.example');
    say({ type: 'replyo:identify', token: 'forged' }, SHOP, window);
    say({ type: 'replyo:something-else', token: 'forged' });
    expect(changed).not.toHaveBeenCalled();
    expect(host.identity()).toBe('token-for-asha');

    say({ type: 'replyo:identify', token: null }); // logged out
    expect(changed).toHaveBeenCalledTimes(1);
    expect(host.identity()).toBeNull();
    say({ type: 'replyo:identify', token: { not: 'a string' } });
    expect(host.identity()).toBeNull();
  });

  it("starts anyway after a moment when the page's loader doesn't answer (an older one)", async () => {
    vi.useFakeTimers();
    insideShopPage();
    const host = connectToHost(SHOP);
    await vi.advanceTimersByTimeAsync(999);
    let started = false;
    void host.ready.then(() => (started = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
    expect(host.identity()).toBeUndefined();
  });

  it('starts at once, telling no one, when opened on its own', async () => {
    const told = vi.spyOn(window, 'postMessage');
    const host = connectToHost(SHOP);
    await host.ready;
    expect(told).not.toHaveBeenCalled();
  });
});
