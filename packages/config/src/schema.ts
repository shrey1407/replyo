import { z } from 'zod';

export const NODE_ENVS = ['development', 'test', 'production'] as const;
export const APP_ENVS = ['local', 'test', 'staging', 'production'] as const;
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/** Telegram bot token shape: `<bot id>:<secret part>`. */
export const TELEGRAM_TOKEN_PATTERN = /^\d{5,16}:[A-Za-z0-9_-]{30,64}$/;

// Error messages never include the value that failed: config values are often secrets.

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

const required = () =>
  z
    .string({ error: (issue) => (issue.input === undefined ? 'is required' : 'must be text') })
    .trim()
    .min(1, 'is required');

const urlWith = (protocols: readonly string[], description: string) =>
  required().refine((value) => {
    const url = parseUrl(value);
    return url !== undefined && protocols.includes(url.protocol);
  }, `must be a valid ${description} URL`);

const postgresUrl = () => urlWith(['postgres:', 'postgresql:'], 'postgres://');
const redisUrl = () => urlWith(['redis:', 'rediss:'], 'redis:// or rediss://');
const httpUrl = () => urlWith(['http:', 'https:'], 'http(s)://');

/** Treats an empty string like a missing variable, so `FOO=` in .env means "not set". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const port = (fallback: number) =>
  z.coerce.number().int().min(1, 'must be a port number').max(65535).default(fallback);

const commaList = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

const origins = commaList.refine(
  (list) =>
    list.every((item) => {
      const url = parseUrl(item);
      return url !== undefined && /^https?:$/.test(url.protocol) && url.origin === item;
    }),
  'must be a comma-separated list of origins like https://app.example.com (no paths)',
);

const telegramTokens = commaList.refine(
  (list) => list.every((token) => TELEGRAM_TOKEN_PATTERN.test(token)),
  'must be a comma-separated list of Telegram bot tokens (<bot id>:<secret part>)',
);

// ---- Sections. Each process combines only the sections it uses. ----

export const baseSection = z.object({
  NODE_ENV: z.enum(NODE_ENVS),
  APP_ENV: z.enum(APP_ENVS),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  SENTRY_DSN: optional(httpUrl()),
});

export const databaseSection = z.object({
  DATABASE_URL: postgresUrl(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
});

export const migratorSection = z.object({
  DATABASE_MIGRATOR_URL: postgresUrl(),
  /** Superuser/master connection, used only by `bootstrap` (roles, database, extensions). */
  DATABASE_ADMIN_URL: optional(postgresUrl()),
});

export const redisSection = z.object({
  REDIS_URL: redisUrl(),
});

export const httpSection = z.object({
  PORT: port(3000),
  APP_BASE_URL: httpUrl(),
  DASHBOARD_ORIGINS: origins,
});

export const telegramSection = z.object({
  TELEGRAM_API_BASE_URL: httpUrl().default('https://api.telegram.org'),
  TELEGRAM_TRANSPORT: z.enum(['webhook', 'polling']).default('webhook'),
  /** Local development only: one bot per demo business (D-034). */
  DEV_TELEGRAM_BOT_TOKENS: telegramTokens,
});

export const workerSection = z.object({
  WORKER_HEALTH_PORT: port(3001),
});

/** Only `bootstrap` (role passwords) and `seed` need these; plain `migrate` runs without them. */
export const migrateRoleUrlsSection = z.object({
  DATABASE_URL: optional(postgresUrl()),
  DATABASE_OPS_URL: optional(postgresUrl()),
});

export const mockChannelsSection = z.object({
  MOCK_CHANNELS_PORT: port(4010),
});

// ---- Rules that span variables, enforced for every process. ----

type EnvRecord = Record<string, unknown>;

const TLS_SSLMODES = new Set(['require', 'verify-ca', 'verify-full']);

/** Adds the production safety rules (SECURITY.md §5) to a combined schema. */
export function withEnvironmentRules<T extends z.ZodObject>(schema: T) {
  return schema.superRefine((env: EnvRecord, ctx) => {
    const fail = (key: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message });

    const production = env.NODE_ENV === 'production';
    const deployed = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    if (deployed && !production) {
      fail('NODE_ENV', 'must be "production" when APP_ENV is staging or production');
    }
    if (production && !deployed) {
      fail('APP_ENV', 'must be "staging" or "production" when NODE_ENV is production');
    }
    if (!production) return;

    for (const key of ['DATABASE_URL', 'DATABASE_OPS_URL', 'DATABASE_MIGRATOR_URL']) {
      const value = env[key];
      if (typeof value !== 'string') continue;
      const sslmode = parseUrl(value)?.searchParams.get('sslmode');
      if (!sslmode || !TLS_SSLMODES.has(sslmode)) {
        fail(key, 'must use TLS in production (add sslmode=verify-full)');
      }
    }
    if (typeof env.REDIS_URL === 'string' && !env.REDIS_URL.startsWith('rediss://')) {
      fail('REDIS_URL', 'must use TLS in production (rediss://)');
    }
    if (typeof env.APP_BASE_URL === 'string' && !env.APP_BASE_URL.startsWith('https://')) {
      fail('APP_BASE_URL', 'must be https in production');
    }
    if (
      Array.isArray(env.DASHBOARD_ORIGINS) &&
      env.DASHBOARD_ORIGINS.some((origin) => !String(origin).startsWith('https://'))
    ) {
      fail('DASHBOARD_ORIGINS', 'must all be https in production');
    }
    if (env.TELEGRAM_TRANSPORT === 'polling') {
      fail('TELEGRAM_TRANSPORT', 'polling is for local development only; use webhook');
    }
    if (Array.isArray(env.DEV_TELEGRAM_BOT_TOKENS) && env.DEV_TELEGRAM_BOT_TOKENS.length > 0) {
      fail('DEV_TELEGRAM_BOT_TOKENS', 'must not be set in production');
    }
  });
}
