import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEV_AUTH_SECRET,
  DEV_IDENTITY_HASH_PEPPER,
  loadDashboardConfig,
  loadMailConfig,
} from '../src/index.js';

const local = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  APP_BASE_URL: 'http://localhost:3000',
  DASHBOARD_ORIGINS: 'http://localhost:5173',
  DASHBOARD_URL: 'http://localhost:5173',
  AUTH_SECRET: DEV_AUTH_SECRET,
  SMTP_URL: 'smtp://127.0.0.1:1025',
  IDENTITY_HASH_PEPPER: DEV_IDENTITY_HASH_PEPPER,
  PRIVACY_POLICY_URL: 'http://localhost:5173/privacy',
  ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 3).toString('base64')}`,
};

const production = {
  ...local,
  NODE_ENV: 'production',
  APP_ENV: 'production',
  APP_BASE_URL: 'https://api.replyo.example',
  DASHBOARD_ORIGINS: 'https://app.replyo.example',
  DASHBOARD_URL: 'https://app.replyo.example',
  // Sign-up's bot check (Phase 6): production refuses Cloudflare's public test keys.
  TURNSTILE_SITE_KEY: ['0x4AAAAAAA', 'B'.repeat(12)].join(''),
  TURNSTILE_SECRET_KEY: ['0x4AAAAAAA', 'C'.repeat(24)].join(''),
  AUTH_SECRET: 'a-real-secret-0123456789-0123456789-xyz',
  SMTP_URL: 'smtps://smtp.mail.internal:465',
  EMAIL_FROM: 'Replyo <no-reply@mail.replyo.in>',
  // The CDN and the load balancer.
  TRUSTED_PROXY_HOPS: '2',
  IDENTITY_HASH_PEPPER: 'a-real-pepper-0123456789-0123456789-xyz',
  PRIVACY_POLICY_URL: 'https://app.replyo.example/privacy',
  ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 9).toString('base64')}`,
  // The in-app assistant (D-117): production refuses the mock AI, as the worker does.
  LLM_PROVIDER: 'openai',
  LLM_API_KEY: ['sk', 'prod', 'k'.repeat(24)].join('-'),
};

const problems = (load: () => unknown) => {
  try {
    load();
  } catch (err) {
    if (err instanceof ConfigError) return err.problems.join('\n');
    throw err;
  }
  return '';
};

describe('dashboard settings', () => {
  it('works locally with the public development values, with sensible defaults', () => {
    const config = loadDashboardConfig(local);
    expect(config.EMAIL_FROM).toBe('Replyo <no-reply@replyo.local>');
    expect(config.DASHBOARD_REDIS_PREFIX).toBe('replyo');
    expect(config.TELEGRAM_TRANSPORT).toBe('webhook');
  });

  it('signs up without an email to confirm unless asked to (D-116)', () => {
    expect(loadDashboardConfig(local).CONFIRM_SIGN_UP_EMAIL).toBe(false);
    expect(
      loadDashboardConfig({ ...local, CONFIRM_SIGN_UP_EMAIL: 'true' }).CONFIRM_SIGN_UP_EMAIL,
    ).toBe(true);
    expect(problems(() => loadDashboardConfig({ ...local, CONFIRM_SIGN_UP_EMAIL: 'yes' }))).toMatch(
      /CONFIRM_SIGN_UP_EMAIL must be true or false/,
    );
  });

  it('gives the in-app assistant the same AI: the mock locally, a real one in production (D-117)', () => {
    expect(loadDashboardConfig(local).LLM_PROVIDER).toBe('mock');
    const { LLM_PROVIDER: _provider, LLM_API_KEY: _key, ...keyless } = production;
    expect(problems(() => loadDashboardConfig(keyless))).toMatch(
      /LLM_PROVIDER mock is for development and tests/,
    );
  });

  it('points the "check your email" pages at the local mailbox, but only off production', () => {
    expect(loadDashboardConfig(local).DEV_MAILBOX_URL).toBeUndefined();
    const withMailbox = { DEV_MAILBOX_URL: 'http://localhost:8025' };
    expect(loadDashboardConfig({ ...local, ...withMailbox }).DEV_MAILBOX_URL).toBe(
      'http://localhost:8025',
    );
    expect(problems(() => loadDashboardConfig({ ...production, ...withMailbox }))).toMatch(
      /DEV_MAILBOX_URL is for local development only/,
    );
  });

  it('refuses the development secret and http links in production', () => {
    expect(problems(() => loadDashboardConfig(production))).toBe('');
    expect(
      problems(() => loadDashboardConfig({ ...production, AUTH_SECRET: DEV_AUTH_SECRET })),
    ).toMatch(/AUTH_SECRET is the public development value/);
    expect(
      problems(() =>
        loadDashboardConfig({ ...production, DASHBOARD_URL: 'http://app.replyo.example' }),
      ),
    ).toMatch(/DASHBOARD_URL must be https/);
  });

  it('needs the sender and the proxies in front chosen on purpose in production', () => {
    const { EMAIL_FROM: _from, TRUSTED_PROXY_HOPS: _hops, ...unset } = production;
    const text = problems(() => loadDashboardConfig(unset));
    expect(text).toMatch(/^TRUSTED_PROXY_HOPS is required in production/);
    expect(problems(() => loadDashboardConfig({ ...unset, TRUSTED_PROXY_HOPS: '0' }))).toMatch(
      /^EMAIL_FROM must be set in production, to an address on your own domain/,
    );
    expect(
      problems(() =>
        loadDashboardConfig({ ...production, EMAIL_FROM: 'Replyo <no-reply@replyo.test>' }),
      ),
    ).toMatch(/EMAIL_FROM must be set in production/);
    // Locally the dashboard still counts no proxies unless told.
    expect(loadDashboardConfig(local).TRUSTED_PROXY_HOPS).toBe(0);
  });

  it('names every problem without echoing a value', () => {
    const text = problems(() =>
      loadDashboardConfig({
        ...local,
        AUTH_SECRET: 'short',
        SMTP_URL: 'http://mail',
        DASHBOARD_REDIS_PREFIX: 'BAD PREFIX',
      }),
    );
    expect(text).toMatch(/AUTH_SECRET must be at least 32 characters/);
    expect(text).toMatch(/SMTP_URL must be a valid smtp:\/\//);
    expect(text).toMatch(/DASHBOARD_REDIS_PREFIX/);
    expect(text).not.toContain('short');
  });

  it('gives the command line only what email needs', () => {
    const mail = loadMailConfig({
      NODE_ENV: 'development',
      APP_ENV: 'local',
      SMTP_URL: 'smtp://mailpit:1025',
      DASHBOARD_URL: 'http://localhost:5173',
    });
    expect(mail.DASHBOARD_URL).toBe('http://localhost:5173');
  });
});
