import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEV_ENCRYPTION_KEY,
  DEV_IDENTITY_HASH_PEPPER,
  loadApiConfig,
  loadMigrateConfig,
  loadWorkerConfig,
  TURNSTILE_TEST_SECRET_KEY,
  TURNSTILE_TEST_SITE_KEY,
} from '../src/index.js';

// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const fakeTelegramToken = (botId: string) => `${botId}:${'AA'}${'x'.repeat(33)}`;

const realKey = () => `1:${Buffer.alloc(32, 7).toString('base64')}`;

const localApi = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://replyo_app:dev-password@localhost:5432/replyo',
  REDIS_URL: 'redis://localhost:6379',
  APP_BASE_URL: 'http://localhost:3000',
  DASHBOARD_ORIGINS: 'http://localhost:5173',
  ENCRYPTION_KEYS: `1:${DEV_ENCRYPTION_KEY}`,
  IDENTITY_HASH_PEPPER: DEV_IDENTITY_HASH_PEPPER,
  PRIVACY_POLICY_URL: 'http://localhost:5173/privacy',
};

const productionApi = {
  NODE_ENV: 'production',
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://replyo_app:prod-password@db.internal:5432/replyo?sslmode=verify-full',
  REDIS_URL: 'rediss://cache.internal:6379',
  APP_BASE_URL: 'https://api.replyo.example',
  DASHBOARD_ORIGINS: 'https://app.replyo.example',
  ENCRYPTION_KEYS: realKey(),
  IDENTITY_HASH_PEPPER: 'a-real-pepper-from-secrets-manager-0123456789',
  PRIVACY_POLICY_URL: 'https://replyo.example/privacy',
  // Built at runtime, like the other key-shaped values here.
  TURNSTILE_SITE_KEY: ['0x4AAAAAAA', 'B'.repeat(12)].join(''),
  TURNSTILE_SECRET_KEY: ['0x4AAAAAAA', 'C'.repeat(24)].join(''),
};

const localWorker = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  DATABASE_URL: localApi.DATABASE_URL,
  REDIS_URL: localApi.REDIS_URL,
  ENCRYPTION_KEYS: `1:${DEV_ENCRYPTION_KEY}`,
  IDENTITY_HASH_PEPPER: DEV_IDENTITY_HASH_PEPPER,
  PRIVACY_POLICY_URL: 'http://localhost:5173/privacy',
};

const productionWorker = {
  ...productionApi,
  ENCRYPTION_KEYS: realKey(),
  IDENTITY_HASH_PEPPER: 'a-real-pepper-from-secrets-manager-0123456789',
  PRIVACY_POLICY_URL: 'https://replyo.example/privacy',
  LLM_PROVIDER: 'openai',
  // Built at runtime so secret scanners never see a key-shaped literal in the repo.
  LLM_API_KEY: ['sk', 'prod', 'k'.repeat(24)].join('-'),
};

const localMigrate = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  DATABASE_MIGRATOR_URL: 'postgres://replyo_migrator:dev-password@localhost:5432/replyo',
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

  it('accepts a correct production worker configuration', () => {
    expect(() => loadWorkerConfig(productionWorker)).not.toThrow();
  });

  it('refuses Telegram polling and the public dev key and pepper in production', () => {
    const problems = problemsOf(() =>
      loadWorkerConfig({
        ...productionWorker,
        TELEGRAM_TRANSPORT: 'polling',
        ENCRYPTION_KEYS: `${realKey()},2:${DEV_ENCRYPTION_KEY}`,
        IDENTITY_HASH_PEPPER: DEV_IDENTITY_HASH_PEPPER,
        PRIVACY_POLICY_URL: 'http://replyo.example/privacy',
      }),
    );
    expect(variablesIn(problems).sort()).toEqual([
      'ENCRYPTION_KEYS',
      'IDENTITY_HASH_PEPPER',
      'PRIVACY_POLICY_URL',
      'TELEGRAM_TRANSPORT',
    ]);
  });

  it('refuses the mock AI and a plain-http AI endpoint in production', () => {
    const problems = problemsOf(() =>
      loadWorkerConfig({
        ...productionWorker,
        LLM_PROVIDER: 'mock',
        LLM_BASE_URL: 'http://llm.internal/v1',
      }),
    );
    expect(variablesIn(problems).sort()).toEqual(['LLM_BASE_URL', 'LLM_PROVIDER']);
  });

  it('needs an API key when the AI provider is OpenAI, anywhere', () => {
    const problems = problemsOf(() =>
      loadWorkerConfig({ ...localWorker, LLM_PROVIDER: 'openai', LLM_API_KEY: '' }),
    );
    expect(variablesIn(problems)).toEqual(['LLM_API_KEY']);
    expect(loadWorkerConfig(localWorker).LLM_PROVIDER).toBe('mock'); // the keyless default
  });

  it('refuses dev bot tokens in production', () => {
    const problems = problemsOf(() =>
      loadMigrateConfig({
        NODE_ENV: 'production',
        APP_ENV: 'production',
        DATABASE_MIGRATOR_URL: 'postgres://m:p@db.internal:5432/replyo?sslmode=verify-full',
        DEV_TELEGRAM_BOT_TOKENS: fakeTelegramToken('123456789'),
      }),
    );
    expect(variablesIn(problems)).toEqual(['DEV_TELEGRAM_BOT_TOKENS']);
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
  it('defaults to webhook transport', () => {
    const config = loadWorkerConfig(localWorker);
    expect(config.TELEGRAM_TRANSPORT).toBe('webhook');
    expect(config.TELEGRAM_API_BASE_URL).toBe('https://api.telegram.org');
  });

  it('parses a list of dev bot tokens for the seed', () => {
    const a = fakeTelegramToken('123456789');
    const b = fakeTelegramToken('987654321');
    const config = loadMigrateConfig({ ...localMigrate, DEV_TELEGRAM_BOT_TOKENS: ` ${a} , ${b} ` });
    expect(config.DEV_TELEGRAM_BOT_TOKENS).toEqual([a, b]);
  });

  it('rejects a malformed token without printing it', () => {
    const err = (() => {
      try {
        loadMigrateConfig({ ...localMigrate, DEV_TELEGRAM_BOT_TOKENS: 'notatoken-SECRETPART' });
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected failure');
    })();
    expect(err.message).toContain('DEV_TELEGRAM_BOT_TOKENS');
    expect(err.message).not.toContain('SECRETPART');
  });
});

describe('secrets settings', () => {
  it('requires the encryption keys, pepper and privacy link for the worker', () => {
    const { ENCRYPTION_KEYS, IDENTITY_HASH_PEPPER, PRIVACY_POLICY_URL, ...rest } = localWorker;
    void ENCRYPTION_KEYS;
    void IDENTITY_HASH_PEPPER;
    void PRIVACY_POLICY_URL;
    expect(variablesIn(problemsOf(() => loadWorkerConfig(rest))).sort()).toEqual([
      'ENCRYPTION_KEYS',
      'IDENTITY_HASH_PEPPER',
      'PRIVACY_POLICY_URL',
    ]);
  });

  it('accepts only 32-byte keys, and never prints them', () => {
    const short = `1:${Buffer.alloc(16, 1).toString('base64')}`;
    const err = (() => {
      try {
        loadWorkerConfig({ ...localWorker, ENCRYPTION_KEYS: short });
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected failure');
    })();
    expect(err.message).toContain('ENCRYPTION_KEYS');
    expect(err.message).not.toContain(short);
  });
});

describe('web chat settings', () => {
  it("defaults to Cloudflare's test keys and no proxy on a laptop", () => {
    const config = loadApiConfig(localApi);
    expect(config.TURNSTILE_SITE_KEY).toBe(TURNSTILE_TEST_SITE_KEY);
    expect(config.TURNSTILE_SECRET_KEY).toBe(TURNSTILE_TEST_SECRET_KEY);
    expect(config.TRUST_PROXY_HOPS).toBe(0);
  });

  it("refuses Cloudflare's public test keys in production", () => {
    const { TURNSTILE_SITE_KEY: _site, TURNSTILE_SECRET_KEY: _secret, ...rest } = productionApi;
    const error = (() => {
      try {
        loadApiConfig(rest);
      } catch (err) {
        return err as ConfigError;
      }
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect(variablesIn([...error!.problems])).toEqual(
      expect.arrayContaining(['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY']),
    );
  });

  it('needs the privacy link and the pepper for the api too', () => {
    const { PRIVACY_POLICY_URL: _url, IDENTITY_HASH_PEPPER: _pepper, ...rest } = localApi;
    expect(() => loadApiConfig(rest)).toThrow(
      /PRIVACY_POLICY_URL[\s\S]*IDENTITY_HASH_PEPPER|IDENTITY_HASH_PEPPER[\s\S]*PRIVACY_POLICY_URL/,
    );
  });
});
