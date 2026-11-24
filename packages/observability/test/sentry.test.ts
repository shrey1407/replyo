import { describe, expect, it } from 'vitest';
import { initSentry, scrubBreadcrumb, scrubEvent } from '../src/index.js';

const secretPart = `AA${'z'.repeat(33)}`;
const telegramToken = `555555555:${secretPart}`;

describe('scrubEvent', () => {
  it('removes personal data and secrets from an error report', () => {
    const scrubbed = scrubEvent({
      user: { id: 'u1', email: 'owner@example.com', ip_address: '1.2.3.4' },
      server_name: 'ip-10-0-1-23',
      message: 'retry for +91 98765 43210',
      request: {
        method: 'POST',
        url: 'https://api.replyo.example/webhooks/telegram/Zx9_kq-LmN0pQrStUvWxYz?debug=1',
        headers: { 'x-telegram-bot-api-secret-token': 'abc', cookie: 'sid=1' },
        cookies: { sid: '1' },
        data: '{"message":{"text":"hi"}}',
        query_string: 'debug=1',
      },
      exception: {
        values: [
          {
            type: 'Error',
            value: `GET https://api.telegram.org/bot${telegramToken}/getMe failed`,
            stacktrace: { frames: [{ function: 'send', vars: { token: telegramToken } }] },
          },
        ],
      },
      breadcrumbs: [
        { category: 'http', data: { url: `https://api.telegram.org/bot${telegramToken}/x` } },
      ],
      extra: { phone: '9876543210' },
    });

    expect(scrubbed.user).toBeUndefined();
    expect(scrubbed.server_name).toBeUndefined();
    expect(scrubbed.request).toEqual({
      method: 'POST',
      url: 'https://api.replyo.example/webhooks/telegram/[key]',
    });
    expect(scrubbed.exception?.values?.[0]?.stacktrace?.frames?.[0]).toEqual({ function: 'send' });
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain(secretPart);
    expect(serialized).not.toContain('98765');
    expect(serialized).not.toContain('9876543210');
    expect(serialized).not.toContain('sid=1');
  });
});

describe('scrubBreadcrumb', () => {
  it('masks URLs in HTTP breadcrumbs', () => {
    const crumb = scrubBreadcrumb({
      category: 'http',
      message: `POST https://api.telegram.org/bot${telegramToken}/sendMessage`,
      data: { url: `https://api.telegram.org/bot${telegramToken}/sendMessage`, status_code: 200 },
    });
    expect(JSON.stringify(crumb)).not.toContain(secretPart);
    expect(crumb.data?.status_code).toBe(200);
  });
});

describe('initSentry', () => {
  it('stays off when no DSN is configured', () => {
    expect(initSentry({ dsn: undefined, environment: 'test' })).toBe(false);
  });
});
