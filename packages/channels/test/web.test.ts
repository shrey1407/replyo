/**
 * The web adapter (ARCHITECTURE §18.10): what the chat API saves, how the worker reads it, and
 * how our stored replies become the plain text the kit shows (T-35).
 */
import { describe, expect, it } from 'vitest';
import { web } from '../src/index.js';

const payload = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  type: 'message',
  clientMessageId: 'c-0001-abcd',
  sender: { externalId: 'visitor:Q2hhdGJvdHNfYXJlX2Z1bl8x', languageCode: 'hi' },
  text: 'Do you ship to Pune?',
  sentAt: '2026-11-24T10:00:00.000Z',
  ...overrides,
});

describe('parseWebEvent', () => {
  it('turns a saved web message into a private text message from that visitor', () => {
    const [event] = web.parseWebEvent(payload());
    expect(event).toEqual({
      type: 'message',
      chat: { externalId: 'visitor:Q2hhdGJvdHNfYXJlX2Z1bl8x', kind: 'private' },
      sender: {
        externalId: 'visitor:Q2hhdGJvdHNfYXJlX2Z1bl8x',
        displayName: undefined,
        languageCode: 'hi',
        isBot: false,
      },
      providerMessageId: 'visitor:Q2hhdGJvdHNfYXJlX2Z1bl8x:c-0001-abcd',
      sentAt: new Date('2026-11-24T10:00:00.000Z'),
      kind: 'text',
      text: 'Do you ship to Pune?',
      forwarded: false,
    });
  });

  it('ignores anything that is not a well-formed web message', () => {
    for (const bad of [
      payload({ v: 2 }),
      payload({ clientMessageId: 'short' }),
      payload({ clientMessageId: 'has spaces in it' }),
      payload({ sender: { externalId: 'someone' } }),
      payload({ sender: { externalId: 'admin:1' } }),
      payload({ text: '' }),
      payload({ text: 'x'.repeat(web.WEB_MAX_INBOUND_TEXT + 1) }),
      payload({ sentAt: 'yesterday' }),
      { update_id: 1, message: {} },
    ]) {
      expect(web.parseWebEvent(bad)).toEqual([{ type: 'ignored', reason: 'not a web message' }]);
    }
  });

  it('keeps a message whose locale is long (the chat API allows 30 characters): cut to 16', () => {
    const sender = {
      externalId: 'visitor:Q2hhdGJvdHNfYXJlX2Z1bl8x',
      languageCode: 'zh-hant-tw-x-private1',
    };
    const [event] = web.parseWebEvent(payload({ sender }));
    expect(event).toMatchObject({ type: 'message', sender: { languageCode: 'zh-hant-tw-x-pri' } });
    const [odd] = web.parseWebEvent(payload({ sender: { ...sender, languageCode: 7 } }));
    expect(odd).toMatchObject({ type: 'message', sender: { languageCode: undefined } });
  });

  it('keys duplicates per sender, and hashes what the owner chose (user IDs)', () => {
    const a = web.webDedupKey('ch-1', 'user:asha', 'c-0001-abcd');
    expect(a).toMatch(/^web:ch-1:[0-9a-f]{64}$/);
    expect(a).not.toContain('asha');
    expect(web.webDedupKey('ch-1', 'user:asha', 'c-0001-abcd')).toBe(a);
    expect(web.webDedupKey('ch-1', 'user:ravi', 'c-0001-abcd')).not.toBe(a);
  });
});

describe('webTextFromHtml', () => {
  it('drops our markup and keeps link addresses visible', () => {
    expect(
      web.webTextFromHtml(
        '<b>Hi!</b> Our <i>returns</i> page: <a href="https://shop.example/returns?a=1&amp;b=2">returns</a>',
      ),
    ).toBe('Hi! Our returns page: returns: https://shop.example/returns?a=1&b=2');
  });

  it("shows escaped text exactly as it was typed, so HTML in a reply can't run (T-35)", () => {
    const stored = 'Try &lt;script&gt;alert(1)&lt;/script&gt; &amp; more';
    expect(web.webTextFromHtml(stored)).toBe('Try <script>alert(1)</script> & more');
  });

  it('splits only what is longer than a message may be', () => {
    expect(web.renderWebText('<b>short</b>')).toEqual(['short']);
    expect(web.renderWebText('a'.repeat(9_000))).toHaveLength(3);
  });
});
