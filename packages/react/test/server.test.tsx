// @vitest-environment node
/**
 * Rendered on a server (Next.js, EC-R06): the kit renders its markup, touches no browser API,
 * and makes no request — the chat starts in the browser.
 */
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatBubble, ChatPanel, ReplyoProvider } from '../src/index.js';

describe('server rendering', () => {
  it('renders without window, storage or network', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(typeof window).toBe('undefined');
    const html = renderToString(
      <ReplyoProvider apiUrl="https://api.replyo.test" publishableKey={`pk_${'k'.repeat(32)}`}>
        <ChatPanel />
        <ChatBubble />
      </ReplyoProvider>,
    );
    expect(html).toContain('replyo-root');
    expect(html).toContain('aria-label="Open chat"');
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
