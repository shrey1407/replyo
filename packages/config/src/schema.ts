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

/**
 * How many proxies stand in front of the api, 0 to 5. No default here: production must say
 * (0 included), and elsewhere a missing value means 0 (DEV_DEFAULTS, below).
 */
const proxyHops = () =>
  z
    .string({
      error: 'is required in production: how many proxies stand in front of the api (0 if none)',
    })
    .pipe(z.coerce.number<string>().int().min(0, 'must be 0 to 5').max(5, 'must be 0 to 5'));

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
});

/**
 * WhatsApp Cloud API (Meta's Graph API). The version is pinned and upgraded deliberately
 * (EC-H08); locally the base URL points at the fake in mock-channels.
 */
export const metaSection = z.object({
  META_GRAPH_BASE_URL: httpUrl().default('https://graph.facebook.com'),
  META_GRAPH_API_VERSION: z
    .string()
    .regex(/^v\d{1,3}\.\d$/, 'must look like v27.0')
    .default('v27.0'),
});

/** Local development only: one bot per demo business (D-034). */
export const devBotsSection = z.object({
  DEV_TELEGRAM_BOT_TOKENS: telegramTokens,
});

/**
 * Public, well-known development values. Fine on a laptop; the production rules below
 * refuse to start with them.
 */
export const DEV_ENCRYPTION_KEY = Buffer.from('replyo-dev-only-key-do-not-use!!').toString(
  'base64',
);
export const DEV_IDENTITY_HASH_PEPPER = 'replyo-dev-only-pepper-do-not-use-in-production';

const KEYRING_ENTRY = /^\d{1,5}:[A-Za-z0-9+/]+={0,2}$/;
/** The key in one keyring entry, "<version>:<base64>", as bytes. */
const keyBytes = (entry: string) => Buffer.from(entry.slice(entry.indexOf(':') + 1), 'base64');
const DEV_KEY_BYTES = Buffer.from(DEV_ENCRYPTION_KEY, 'base64');
const encryptionKeys = required().refine(
  (value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .every((entry) => KEYRING_ENTRY.test(entry) && keyBytes(entry).length === 32),
  'must be "<version>:<base64 of 32 bytes>", comma-separated (e.g. 1:<key>)',
);

/** Master keys for token encryption (D-044). Locally from here; AWS KMS in production. */
export const cryptoSection = z.object({
  ENCRYPTION_KEYS: encryptionKeys,
});

/** Secret for keyed hashes of customer identities in opt-out and erasure records (D-018). */
export const identitySection = z.object({
  IDENTITY_HASH_PEPPER: required().min(32, 'must be at least 32 characters'),
});

/** Linked from the first-contact notice and /privacy (D-037). */
export const privacySection = z.object({
  PRIVACY_POLICY_URL: httpUrl(),
});

/**
 * The AI (D-011). `mock` answers without a key — the default locally, refused in production.
 * Any OpenAI-compatible API works through LLM_BASE_URL.
 */
export const llmSection = z.object({
  LLM_PROVIDER: z.enum(['openai', 'mock']).default('mock'),
  LLM_API_KEY: optional(required()),
  LLM_BASE_URL: httpUrl().default('https://api.openai.com/v1'),
  LLM_MODEL_ANSWER: required().default('gpt-5-mini'),
  /** The small, cheap model that rewrites each question for search (D-012). */
  LLM_MODEL_UNDERSTAND: required().default('gpt-5-nano'),
  /** For reasoning models only; leave empty for models that reject it. */
  LLM_REASONING_EFFORT: optional(z.enum(['none', 'minimal', 'low', 'medium', 'high'])),
  /** Includes a reasoning model's hidden reasoning tokens. */
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(200).max(32_000).default(2_000),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  /**
   * Turns a bot's content into vectors for meaning search. It must give 1,536 numbers (the
   * database column's size); text-embedding-3-small does, and -large can be asked to.
   */
  EMBEDDING_MODEL: required().default('text-embedding-3-small'),
  /** The pause that turns a burst of messages into one reply (D-007): 0–10 s. */
  AI_REPLY_DEBOUNCE_MS: z.coerce.number().int().min(0).max(10_000).default(2_500),
});

/**
 * The AI for one-off commands (`pnpm replyo ask`). Optional: plain `migrate` runs without it,
 * including in production, where the mock isn't allowed.
 */
export const migrateLlmSection = llmSection.extend({
  LLM_PROVIDER: optional(z.enum(['openai', 'mock'])),
});

export const workerSection = z.object({
  WORKER_HEALTH_PORT: port(3001),
  /**
   * The api's public base URL, as the api has it: Telegram webhooks point here, and the drift
   * check wants the whole URL to be ours. Unset, it compares only the path.
   */
  APP_BASE_URL: optional(httpUrl()),
  /**
   * Where people use the dashboard, as the api has it: owners' emails from the worker (pages of
   * a website gone) link to the bot there. Unset, they go without the link.
   */
  DASHBOARD_URL: optional(httpUrl()),
});

/** Only `bootstrap` (role passwords) and `seed` need these; plain `migrate` runs without them. */
export const migrateRoleUrlsSection = z.object({
  DATABASE_URL: optional(postgresUrl()),
  DATABASE_OPS_URL: optional(postgresUrl()),
});

/** Seeding, connecting bots and managing content need these; plain `migrate` doesn't. */
export const migrateExtrasSection = z.object({
  /** Queues the reading of content added from the command line; without it, the reconciler does. */
  REDIS_URL: optional(redisUrl()),
  ENCRYPTION_KEYS: optional(encryptionKeys),
  PRIVACY_POLICY_URL: optional(httpUrl()),
  APP_BASE_URL: optional(httpUrl()),
});

export const mockChannelsSection = z.object({
  MOCK_CHANNELS_PORT: port(4010),
});

/**
 * Cloudflare's public Turnstile test keys (always pass): fine on a laptop and in tests; the
 * production rules below refuse them.
 */
export const TURNSTILE_TEST_SITE_KEY = '1x00000000000000000000AA';
export const TURNSTILE_TEST_SECRET_KEY = '1x0000000000000000000000000000000AA';
const TURNSTILE_TEST_KEY = /^[123]x0{20,}[A-F]{2}$/;

/** The web chat (Phase 3, ARCHITECTURE §18.10): the bot check, and the proxies in front. */
export const webChatSection = z.object({
  /** The bot check that switches on under attack (Cloudflare Turnstile, D-065). */
  TURNSTILE_SITE_KEY: required().default(TURNSTILE_TEST_SITE_KEY),
  TURNSTILE_SECRET_KEY: required().default(TURNSTILE_TEST_SECRET_KEY),
  /**
   * How many proxies (load balancer, CDN) stand in front of the api: the visitor's IP is the
   * address that many hops back in X-Forwarded-For. Required in production; 0 elsewhere, where
   * nothing is in front.
   */
  TRUST_PROXY_HOPS: proxyHops(),
});

/**
 * Phase 5, skills. Shopify stores are reached at https://<shop>; locally and in tests they can
 * be the fake in mock-channels instead (http://mock-channels:4010/shopify). Refused in production.
 */
export const skillsSection = z.object({
  SHOPIFY_API_BASE_URL: optional(httpUrl()),
  /**
   * Owner emails (new leads, a handoff waiting 15 minutes): smtp://user:pass@host:587 or
   * smtps://…:465. Locally Mailpit catches them (smtp://mailpit:1025). Unset: no emails.
   */
  SMTP_URL: optional(urlWith(['smtp:', 'smtps:'], 'smtp:// or smtps://')),
  EMAIL_FROM: required().default('Replyo <alerts@replyo.local>'),
});

/** The command line imports order CSVs, keeping customers only as keyed hashes (D-083). */
export const migrateSkillsSection = skillsSection.extend({
  IDENTITY_HASH_PEPPER: optional(required().min(32, 'must be at least 32 characters')),
});

// ---- Rules that span variables, enforced for every process. ----

type EnvRecord = Record<string, unknown>;

const TLS_SSLMODES = new Set(['require', 'verify-ca', 'verify-full']);

/**
 * Settings whose laptop value would be a quiet mistake in production, so there they must be set
 * on purpose. Counting no proxies behind a load balancer, every visitor has the load balancer's
 * address, and they all share one rate-limit bucket. Elsewhere a missing one gets this value.
 */
const DEV_DEFAULTS: Readonly<Record<string, string>> = {
  TRUST_PROXY_HOPS: '0',
  TRUSTED_PROXY_HOPS: '0',
};

/** Fills in DEV_DEFAULTS outside production. `FOO=` counts as not set, as everywhere here. */
function withDevDefaults(input: unknown): unknown {
  if (typeof input !== 'object' || input === null) return input;
  const env: EnvRecord = { ...input };
  for (const [key, value] of Object.entries(DEV_DEFAULTS)) {
    if (env[key] === '') delete env[key];
    if (env[key] === undefined && env.NODE_ENV !== 'production') env[key] = value;
  }
  return env;
}

/**
 * Domains that never receive mail (RFC 2606, RFC 6761). The development senders use one, so a
 * deployment that forgets EMAIL_FROM is refused rather than mailing people from nowhere.
 */
const RESERVED_DOMAIN =
  /(^|\.)(local|localhost|test|example|invalid)$|(^|\.)example\.(com|net|org)$/i;
const senderDomain = (from: string) => /@([^\s<>@]+)>?$/.exec(from)?.[1];

/** Adds the production safety rules (SECURITY.md §5) to a combined schema. */
export function withEnvironmentRules<T extends z.ZodObject>(schema: T) {
  const checked = schema.superRefine((env: EnvRecord, ctx) => {
    const fail = (key: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message });

    const production = env.NODE_ENV === 'production';
    const deployed = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    if (env.LLM_PROVIDER === 'openai' && !env.LLM_API_KEY) {
      fail('LLM_API_KEY', 'is required when LLM_PROVIDER is openai');
    }
    if (deployed && !production) {
      fail('NODE_ENV', 'must be "production" when APP_ENV is staging or production');
    }
    if (production && !deployed) {
      fail('APP_ENV', 'must be "staging" or "production" when NODE_ENV is production');
    }
    // Billing is all or nothing: a key without its secret, or no webhook secret, is a mistake.
    const billing = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];
    const set = billing.filter((key) => env[key] !== undefined);
    if (set.length > 0 && set.length < billing.length) {
      for (const key of billing.filter((k) => !set.includes(k))) {
        fail(key, 'is needed too: set all three Razorpay values, or none');
      }
    }
    if (!production) return;

    for (const key of [
      'DATABASE_URL',
      'DATABASE_OPS_URL',
      'DATABASE_MIGRATOR_URL',
      'DATABASE_ADMIN_URL',
    ]) {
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
    // Emails link here, from the api and from the worker.
    if (typeof env.DASHBOARD_URL === 'string' && !env.DASHBOARD_URL.startsWith('https://')) {
      fail('DASHBOARD_URL', 'must be https in production');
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
    // Every Bot API address carries the bot's token.
    if (
      typeof env.TELEGRAM_API_BASE_URL === 'string' &&
      !env.TELEGRAM_API_BASE_URL.startsWith('https://')
    ) {
      fail('TELEGRAM_API_BASE_URL', 'must be https in production');
    }
    if (env.DEV_MAILBOX_URL !== undefined) {
      fail('DEV_MAILBOX_URL', 'is for local development only (Mailpit)');
    }
    if (Array.isArray(env.DEV_TELEGRAM_BOT_TOKENS) && env.DEV_TELEGRAM_BOT_TOKENS.length > 0) {
      fail('DEV_TELEGRAM_BOT_TOKENS', 'must not be set in production');
    }
    // Compared as bytes: the same key can be written with or without its "=" padding.
    if (
      typeof env.ENCRYPTION_KEYS === 'string' &&
      env.ENCRYPTION_KEYS.split(',').some((entry) => keyBytes(entry.trim()).equals(DEV_KEY_BYTES))
    ) {
      fail('ENCRYPTION_KEYS', 'contains the public development key');
    }
    if (env.IDENTITY_HASH_PEPPER === DEV_IDENTITY_HASH_PEPPER) {
      fail('IDENTITY_HASH_PEPPER', 'is the public development value');
    }
    if (
      typeof env.PRIVACY_POLICY_URL === 'string' &&
      !env.PRIVACY_POLICY_URL.startsWith('https://')
    ) {
      fail('PRIVACY_POLICY_URL', 'must be https in production');
    }
    if (env.LLM_PROVIDER === 'mock') {
      fail('LLM_PROVIDER', 'mock is for development and tests; use openai');
    }
    if (typeof env.LLM_BASE_URL === 'string' && !env.LLM_BASE_URL.startsWith('https://')) {
      fail('LLM_BASE_URL', 'must be https in production');
    }
    if (
      typeof env.META_GRAPH_BASE_URL === 'string' &&
      !env.META_GRAPH_BASE_URL.startsWith('https://')
    ) {
      fail('META_GRAPH_BASE_URL', 'must be https in production');
    }
    for (const key of ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY']) {
      const value = env[key];
      if (typeof value === 'string' && TURNSTILE_TEST_KEY.test(value)) {
        fail(key, "is one of Cloudflare's public test keys");
      }
    }
    if (env.SHOPIFY_API_BASE_URL !== undefined) {
      fail('SHOPIFY_API_BASE_URL', 'is for development and tests only (the fake Shopify)');
    }
    if (
      typeof env.RAZORPAY_API_BASE_URL === 'string' &&
      !env.RAZORPAY_API_BASE_URL.startsWith('https://')
    ) {
      fail('RAZORPAY_API_BASE_URL', 'must be https in production');
    }
    // Only where mail goes out: the worker sends none without SMTP_URL, plain `migrate` none.
    if (typeof env.EMAIL_FROM === 'string' && env.SMTP_URL !== undefined) {
      const domain = senderDomain(env.EMAIL_FROM);
      if (!domain || RESERVED_DOMAIN.test(domain)) {
        fail(
          'EMAIL_FROM',
          'must be set in production, to an address on your own domain (not .local, .test or example.com)',
        );
      }
    }
  });
  // DEV_DEFAULTS go in before anything is checked; in production nothing is filled in.
  return z.preprocess(withDevDefaults, checked);
}

// ---- Phase 4: the dashboard (sign-in, email, live updates) ----

/** Public development value for signing sessions; production refuses it (D-070). */
export const DEV_AUTH_SECRET = 'replyo-dev-only-auth-secret-do-not-use-in-production';

/** Signs the session cookie and each session's CSRF token (D-070, D-071). */
export const authSection = z.object({
  AUTH_SECRET: required().min(32, 'must be at least 32 characters'),
});

/** Email over SMTP — Mailpit locally: invitations and password resets. */
export const mailSection = z.object({
  SMTP_URL: urlWith(['smtp:', 'smtps:'], 'smtp:// or smtps://'),
  EMAIL_FROM: required()
    .regex(
      /^[^<>\r\n]{0,100}<?[^\s<>@]+@[^\s<>@]+>?$/,
      'must be an address like Replyo <no-reply@example.com>',
    )
    .default('Replyo <no-reply@replyo.local>'),
});

/** Where people use the dashboard. Links in emails point here. */
/**
 * Billing (Phase 6, D-110): Razorpay, in test mode only — Replyo is a demo and never takes real
 * money, so live keys are refused everywhere. Without keys, accounts get their free trial and
 * nothing more. Set them with scripts/set-razorpay-keys.sh (hidden input, never in chat).
 */
export const billingSection = z.object({
  RAZORPAY_KEY_ID: optional(
    z
      .string()
      .trim()
      .regex(
        /^rzp_test_[A-Za-z0-9]{6,40}$/,
        'must be a Razorpay test-mode key (rzp_test_…): Replyo never takes real money',
      ),
  ),
  RAZORPAY_KEY_SECRET: optional(required().min(10, 'is too short to be a key secret')),
  RAZORPAY_WEBHOOK_SECRET: optional(required().min(12, 'must be at least 12 characters')),
  /** Razorpay's API (unset: https://api.razorpay.com), or the fake in mock-channels. */
  RAZORPAY_API_BASE_URL: optional(httpUrl()),
});

export const dashboardSection = z.object({
  DASHBOARD_URL: httpUrl(),
  /**
   * Prefix for the dashboard's Redis keys (rate limits) and Socket.IO channels, so two
   * deployments sharing one Redis never see each other's.
   */
  DASHBOARD_REDIS_PREFIX: z
    .string()
    .regex(/^[a-z0-9_-]{1,32}$/, 'must be 1–32 lowercase letters, digits, - or _')
    .default('replyo'),
  /**
   * How many proxies in front of the api add to X-Forwarded-For (nginx in Docker: 1; the CDN and
   * load balancer in production). The client's address, for rate limits, is the one before
   * them. 0 trusts nobody and uses the connection's own address. Required in production; 0
   * elsewhere.
   */
  TRUSTED_PROXY_HOPS: proxyHops(),
  /**
   * On a laptop every email lands in Mailpit, not in anyone's inbox: the "check your email" pages
   * link to it so people know where to look (http://localhost:8025). Never set in production.
   */
  DEV_MAILBOX_URL: optional(httpUrl()),
  /**
   * Open sign-up confirms the address with an emailed link before the first sign-in (D-106).
   * Off by default (D-116): people sign up with an email and a password and are in at once.
   */
  CONFIRM_SIGN_UP_EMAIL: z
    .enum(['true', 'false'], { message: 'must be true or false' })
    .default('false')
    .transform((value) => value === 'true'),
});
