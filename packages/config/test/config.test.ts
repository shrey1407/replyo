import { describe, expect, it } from 'vitest';
import { ConfigError, loadApiConfig, loadMigrateConfig, loadWorkerConfig } from '../src/index.js';

// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const fakeTelegramToken = (botId: string) => `${botId}:${'AA'}${'x'.repeat(33)}`;

const localApi = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://replyo_app:dev-password@localhost:5432/replyo',
  REDIS_URL: 'redis://localhost:6379',
  APP_BASE_URL: 'http://localhost:3000',
  DASHBOARD_ORIGINS: 'http://localhost:5173',
};

const productionApi = {
  NODE_ENV: 'production',
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://replyo_app:prod-password@db.internal:5432/replyo?sslmode=verify-full',
  REDIS_URL: 'rediss://cache.internal:6379',
  APP_BASE_URL: 'https://api.replyo.example',
  DASHBOARD_ORIGINS: 'https://app.replyo.example',
};

const localWorker = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  DATABASE_URL: localApi.DATABASE_URL,
  REDIS_URL: localApi.REDIS_URL,
};

function problemsOf(load: () => unknown): string[] {
  try {
    load();
  } catch (err) {
    if (err instanceof ConfigError) return [...err.problems];
    throw err;
  }
  throw new Error('expected a ConfigError');
}

const variablesIn = (problems: string[]) => problems.map((problem) => problem.split(' ')[0]);

describe('config loading', () => {
  it('loads a valid local configuration and applies defaults', () => {
    const config = loadApiConfig(localApi);
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.DATABASE_POOL_MAX).toBe(10);
    expect(config.DASHBOARD_ORIGINS).toEqual(['http://localhost:5173']);
    expect(config.SENTRY_DSN).toBeUndefined();
  });

  it('reports every missing variable at once, by name', () => {
    expect(variablesIn(problemsOf(() => loadApiConfig({})))).toEqual(
      expect.arrayContaining(['NODE_ENV', 'APP_ENV', 'DATABASE_URL', 'REDIS_URL', 'APP_BASE_URL']),
    );
  });

  it('never echoes a rejected value, because config values are often secrets', () => {
    const err = (() => {
      try {
        loadApiConfig({
          ...localApi,
          DATABASE_URL: 'mysql://app:SuperSecret123@db/replyo',
          REDIS_URL: 'not a url HUNTER2',
        });
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected failure');
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain('DATABASE_URL');
    expect(err.message).not.toContain('SuperSecret123');
    expect(err.message).not.toContain('HUNTER2');
  });

  it('treats an empty optional variable as unset', () => {
    expect(loadApiConfig({ ...localApi, SENTRY_DSN: '' }).SENTRY_DSN).toBeUndefined();
  });

  it('accepts only origins (no paths) in DASHBOARD_ORIGINS', () => {
    expect(
      variablesIn(
        problemsOf(() =>
          loadApiConfig({ ...localApi, DASHBOARD_ORIGINS: 'http://localhost:5173/app' }),
        ),
      ),
    ).toEqual(['DASHBOARD_ORIGINS']);
  });
});

describe('production safety rules', () => {
  it('accepts a correct production configuration', () => {
    expect(() => loadApiConfig(productionApi)).not.toThrow();
  });

  it.each([
    ['APP_BASE_URL', { APP_BASE_URL: 'http://api.replyo.example' }],
    ['DATABASE_URL', { DATABASE_URL: 'postgres://replyo_app:p@db.internal:5432/replyo' }],
    ['REDIS_URL', { REDIS_URL: 'redis://cache.internal:6379' }],
    ['DASHBOARD_ORIGINS', { DASHBOARD_ORIGINS: 'http://app.replyo.example' }],
    ['APP_ENV', { APP_ENV: 'local' }],
  ])('rejects an unsafe %s', (variable, override) => {
    expect(variablesIn(problemsOf(() => loadApiConfig({ ...productionApi, ...override })))).toEqual(
      [variable],
    );
  });

  it('requires NODE_ENV=production for staging and production deployments', () => {
    expect(
      variablesIn(problemsOf(() => loadApiConfig({ ...localApi, APP_ENV: 'staging' }))),
    ).toEqual(['NODE_ENV']);
  });

  it('refuses Telegram polling and dev bot tokens in production', () => {
    const problems = problemsOf(() =>
      loadWorkerConfig({
        ...productionApi,
        TELEGRAM_TRANSPORT: 'polling',
        DEV_TELEGRAM_BOT_TOKENS: fakeTelegramToken('123456789'),
      }),
    );
    expect(variablesIn(problems).sort()).toEqual(['DEV_TELEGRAM_BOT_TOKENS', 'TELEGRAM_TRANSPORT']);
  });

  it('checks TLS on every database URL the migrate tool uses', () => {
    const problems = problemsOf(() =>
      loadMigrateConfig({
        NODE_ENV: 'production',
        APP_ENV: 'staging',
        DATABASE_URL: productionApi.DATABASE_URL,
        DATABASE_OPS_URL: 'postgres://replyo_ops:p@db.internal:5432/replyo',
        DATABASE_MIGRATOR_URL:
          'postgres://replyo_migrator:p@db.internal:5432/replyo?sslmode=disable',
      }),
    );
    expect(variablesIn(problems).sort()).toEqual(['DATABASE_MIGRATOR_URL', 'DATABASE_OPS_URL']);
  });
});

describe('Telegram settings', () => {
  it('defaults to webhook transport and parses a list of dev bot tokens', () => {
    const a = fakeTelegramToken('123456789');
    const b = fakeTelegramToken('987654321');
    const config = loadWorkerConfig({ ...localWorker, DEV_TELEGRAM_BOT_TOKENS: ` ${a} , ${b} ` });
    expect(config.TELEGRAM_TRANSPORT).toBe('webhook');
    expect(config.DEV_TELEGRAM_BOT_TOKENS).toEqual([a, b]);
    expect(config.TELEGRAM_API_BASE_URL).toBe('https://api.telegram.org');
  });

  it('rejects a malformed token without printing it', () => {
    const err = (() => {
      try {
        loadWorkerConfig({ ...localWorker, DEV_TELEGRAM_BOT_TOKENS: 'notatoken-SECRETPART' });
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected failure');
    })();
    expect(err.message).toContain('DEV_TELEGRAM_BOT_TOKENS');
    expect(err.message).not.toContain('SECRETPART');
  });
});
