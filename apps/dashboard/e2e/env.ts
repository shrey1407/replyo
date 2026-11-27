/** Track C's own ports, database and Redis for running the stack (docs/TRACKS.md). */
import { TEST_DATABASE, testUrls } from '../../../test/support.js';

// Not the web chat's Playwright database (_e2e_web): each stack drops its own on start.
const database = `${TEST_DATABASE}_e2e_dash`;
const inE2e = (url: string) => url.replace(`/${TEST_DATABASE}`, `/${database}`);

export const E2E = {
  database,
  ports: { dashboard: 3200, api: 3201, channels: 3202, worker: 3203 },
  /** The fake Razorpay signs its webhooks with this; the api checks it. */
  razorpayWebhookSecret: 'e2e-razorpay-webhook-secret',
  urls: {
    admin: testUrls.admin,
    migrator: inE2e(testUrls.migrator),
    app: inE2e(testUrls.app),
    ops: inE2e(testUrls.ops),
  },
  /** Redis database 12: queues and rate limits apart from the main stack's (database 0). */
  redis: `redis://127.0.0.1:${process.env.REDIS_PORT ?? '56379'}/12`,
  mailpit: 'http://127.0.0.1:8025',
  dashboardUrl: 'http://127.0.0.1:3200',
};

/** The environment every process of the stack gets. Development values only. */
export function e2eEnv(): NodeJS.ProcessEnv {
  const channels = `http://127.0.0.1:${E2E.ports.channels}`;
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'development',
    APP_ENV: 'local',
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
    // api
    PORT: String(E2E.ports.api),
    APP_BASE_URL: `http://127.0.0.1:${E2E.ports.api}`,
    DASHBOARD_ORIGINS: `${E2E.dashboardUrl},http://localhost:${E2E.ports.dashboard}`,
    DASHBOARD_URL: E2E.dashboardUrl,
    DASHBOARD_REDIS_PREFIX: 'replyo-c',
    AUTH_SECRET: 'replyo-dev-only-auth-secret-do-not-use-in-production',
    SMTP_URL: 'smtp://127.0.0.1:1025',
    EMAIL_FROM: 'Replyo (track C) <no-reply@replyo.local>',
    // shared
    DATABASE_URL: E2E.urls.app,
    DATABASE_MIGRATOR_URL: E2E.urls.migrator,
    REDIS_URL: E2E.redis,
    ENCRYPTION_KEYS: '1:cmVwbHlvLWRldi1vbmx5LWtleS1kby1ub3QtdXNlISE=',
    IDENTITY_HASH_PEPPER: 'replyo-dev-only-pepper-do-not-use-in-production',
    PRIVACY_POLICY_URL: `${E2E.dashboardUrl}/privacy`,
    TELEGRAM_API_BASE_URL: `${channels}/telegram`,
    TELEGRAM_TRANSPORT: 'polling',
    META_GRAPH_BASE_URL: `${channels}/graph`,
    // Billing (Phase 6): the fake Razorpay in this stack, with its own test-mode key.
    RAZORPAY_KEY_ID: 'rzp_test_FakeKey00000001',
    RAZORPAY_KEY_SECRET: 'fake-key-secret-for-local-only',
    RAZORPAY_WEBHOOK_SECRET: E2E.razorpayWebhookSecret,
    RAZORPAY_API_BASE_URL: `${channels}/razorpay`,
    // worker
    WORKER_HEALTH_PORT: String(E2E.ports.worker),
    LLM_PROVIDER: 'mock',
    AI_REPLY_DEBOUNCE_MS: '500',
    // dashboard dev server
    DASHBOARD_PORT: String(E2E.ports.dashboard),
    API_PROXY_TARGET: `http://127.0.0.1:${E2E.ports.api}`,
  };
}
