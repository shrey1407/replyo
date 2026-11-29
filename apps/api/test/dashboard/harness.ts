/**
 * A running dashboard API for integration tests: the real router, Better Auth on the test
 * database, Redis under a random prefix, the fake Telegram and WhatsApp, and a mailer that
 * keeps what it would have sent. Clients are tiny browsers: a cookie jar, the dashboard's
 * Origin, and the CSRF token from /api/me.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { loadDashboardConfig } from '@replyo/config';
import {
  addMember,
  createAccount,
  createMemoryMailer,
  type Role,
  type SafeFetcher,
} from '@replyo/core';
import { createDb, createPool, schema, withTenant } from '@replyo/db';
import type { LlmProvider } from '@replyo/llm';
import { createLogger } from '@replyo/observability';
import { createQueues } from '@replyo/queue';
import { Redis } from 'ioredis';
import { startFakeTelegram, type FakeTelegramServer } from '../../../../test/fake-telegram.js';
import { TEST_REDIS_URL, testUrls } from '../../../../test/support.js';
import { createApp } from '../../src/app.js';
import { createDashboard } from '../../src/dashboard/index.js';

export const ORIGIN = 'http://localhost:3200';
export const RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';

export interface Reply<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

/**
 * Test clients' addresses, handed out in turn rather than at random: two clients in one test
 * file never share one (254 of them, far more than a file makes), so a per-address limit, like
 * sign-up's bot check, never counts another test's requests.
 */
let clientsMade = 0;
const nextClientIp = () => `198.51.100.${1 + (clientsMade++ % 254)}`;

/**
 * A browser: keeps cookies, sends the dashboard's Origin, and the CSRF token once it has one.
 * Each one has its own address, as if behind the dashboard's proxy, so per-IP limits treat
 * test clients like different people.
 */
export class Client {
  readonly cookies = new Map<string, string>();
  csrf: string | undefined;
  readonly ip = nextClientIp();

  constructor(
    private readonly baseUrl: string,
    readonly origin: string = ORIGIN,
  ) {}

  cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async send<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const isRaw = Buffer.isBuffer(body);
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        origin: this.origin,
        'x-forwarded-for': this.ip,
        ...(this.cookies.size ? { cookie: this.cookieHeader() } : {}),
        ...(this.csrf ? { 'x-csrf-token': this.csrf } : {}),
        ...(body !== undefined && !isRaw ? { 'content-type': 'application/json' } : {}),
        ...(isRaw ? { 'content-type': 'application/octet-stream' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : isRaw ? new Uint8Array(body) : JSON.stringify(body),
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(';');
      const [name, ...rest] = pair!.split('=');
      const value = rest.join('=');
      const expired = attributes.some(
        (a) => /^\s*max-age=0\s*$/i.test(a) || /^\s*expires=thu, 01 jan 1970/i.test(a),
      );
      if (expired || value === '') this.cookies.delete(name!.trim());
      else this.cookies.set(name!.trim(), value);
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  get = <T = Record<string, unknown>>(path: string) => this.send<T>('GET', path);
  post = <T = Record<string, unknown>>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => this.send<T>('POST', path, body ?? {}, headers);
  patch = <T = Record<string, unknown>>(path: string, body?: unknown) =>
    this.send<T>('PATCH', path, body ?? {});
  put = <T = Record<string, unknown>>(path: string, body?: unknown) =>
    this.send<T>('PUT', path, body ?? {});
  delete = <T = Record<string, unknown>>(path: string) => this.send<T>('DELETE', path);

  /** Signs in and picks up the CSRF token. */
  async signIn(email: string, password: string): Promise<Reply> {
    const reply = await this.post('/api/session/sign-in', { email, password });
    if (reply.status === 200) this.csrf = reply.body.csrfToken as string;
    return reply;
  }
}

export interface TestMember {
  userId: string;
  email: string;
  password: string;
  client: Client;
}

export type DashboardHarness = Awaited<ReturnType<typeof startDashboard>>;

export async function startDashboard(
  options: {
    fetcher?: SafeFetcher;
    verifyBotCheck?: (token: string) => Promise<boolean>;
    /**
     * How often open sockets re-check their session. A minute by default, so a test that
     * expects a socket closed at once can't pass on a re-check instead; the re-check's own
     * test asks for a short one.
     */
    socketRecheckMs?: number;
    /**
     * Sign-up confirms the address by email (on here, so the confirmation flow stays tested;
     * the product's default is off, D-116, tested with false).
     */
    confirmEmail?: boolean;
    /** The in-app assistant's AI (D-117): the plain mock unless a test scripts one. */
    llm?: LlmProvider;
  } = {},
) {
  const telegram: FakeTelegramServer = await startFakeTelegram();
  const pool = createPool(testUrls.app, {
    applicationName: 'test-dashboard',
    max: 6,
    onError: () => {},
  });
  const db = createDb(pool);
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: false });
  const prefix = `test-dash-${randomBytes(4).toString('hex')}`;
  const queues = createQueues(redis, prefix);
  const mailer = createMemoryMailer();
  const logLines: string[] = [];
  const logger = createLogger({
    service: 'api-test',
    level: 'debug',
    destination: { write: (line: string) => void logLines.push(line) },
  });
  const config = loadDashboardConfig({
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PORT: '3201',
    APP_BASE_URL: 'http://127.0.0.1:3201',
    DASHBOARD_ORIGINS: ORIGIN,
    DASHBOARD_URL: ORIGIN,
    DASHBOARD_REDIS_PREFIX: prefix,
    AUTH_SECRET: 'test-dashboard-secret-0123456789-abcdefgh',
    SMTP_URL: 'smtp://127.0.0.1:1025',
    IDENTITY_HASH_PEPPER: 'test-pepper-0123456789-0123456789-abc',
    PRIVACY_POLICY_URL: `${ORIGIN}/privacy`,
    TELEGRAM_API_BASE_URL: telegram.baseUrl,
    TELEGRAM_TRANSPORT: 'polling',
    META_GRAPH_BASE_URL: telegram.graphBaseUrl,
    ENCRYPTION_KEYS: `1:${randomBytes(32).toString('base64')}`,
    // Test clients say who they are through X-Forwarded-For, as nginx would (Client.ip).
    TRUSTED_PROXY_HOPS: '1',
    // Billing (Phase 6): the fake Razorpay, with its own test-mode key.
    RAZORPAY_KEY_ID: telegram.razorpay.keyId,
    RAZORPAY_KEY_SECRET: telegram.razorpay.keySecret,
    RAZORPAY_WEBHOOK_SECRET: RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_API_BASE_URL: `${telegram.root}/razorpay`,
    CONFIRM_SIGN_UP_EMAIL: options.confirmEmail === false ? 'false' : 'true',
  });
  const dashboard = createDashboard({
    pool,
    db,
    redis,
    queues,
    logger,
    config,
    mailer,
    socketRecheckMs: options.socketRecheckMs ?? 60_000,
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
    // Sign-up's bot check: "pass" passes (Cloudflare's test keys would pass everything).
    verifyBotCheck: options.verifyBotCheck ?? ((token) => Promise.resolve(token === 'pass')),
  });
  const app = createApp({ logger, readinessChecks: [], routers: [dashboard.router] });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  dashboard.attach(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The fake's signed webhooks come back here, as Razorpay's would.
  telegram.razorpay.webhook = {
    url: `${baseUrl}/webhooks/razorpay`,
    secret: RAZORPAY_WEBHOOK_SECRET,
  };

  const unique = () => randomBytes(5).toString('hex');

  async function newUser(name = 'Test Person') {
    const email = `user-${unique()}@example.com`;
    const password = `pass-${unique()}-word`;
    const user = await dashboard.auth.createUser({ email, name, password });
    return { userId: user.id, email, password };
  }

  return {
    telegram,
    pool,
    db,
    redis,
    queues,
    mailer,
    logLines,
    dashboard,
    config,
    baseUrl,
    unique,
    newUser,
    client: (origin?: string) => new Client(baseUrl, origin),

    async newAccount(name = 'Test Account'): Promise<string> {
      return (await createAccount(db, { name })).id;
    },

    /** Puts an account on Replyo's own "demo" plan (D-111): room for tests that make a lot. */
    async comp(tenantId: string): Promise<void> {
      await withTenant(db, tenantId, (tx) =>
        tx.update(schema.tenants).set({ planId: 'demo', billingState: 'comp' }),
      );
    },

    /** A signed-in member of an account. */
    async member(tenantId: string, role: Role, name = `${role} person`): Promise<TestMember> {
      const user = await newUser(name);
      await withTenant(db, tenantId, (tx) => addMember(tx, tenantId, user.userId, role));
      const client = new Client(baseUrl);
      const reply = await client.signIn(user.email, user.password);
      if (reply.status !== 200) throw new Error(`sign-in failed: ${JSON.stringify(reply.body)}`);
      if (!(reply.body.account as { id?: string } | null)?.id) {
        await client.post('/api/me/account', { accountId: tenantId });
      }
      return { ...user, client };
    },

    async close() {
      await dashboard.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await queues.close();
      redis.disconnect();
      await pool.end();
      await telegram.close();
    },
  };
}
