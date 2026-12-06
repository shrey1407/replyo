import type { Server as HttpServer } from 'node:http';
import { createAuthService, type AuthService } from '@replyo/auth';
import { loadDashboardConfig, loadOrExit, type DashboardConfig } from '@replyo/config';
import {
  createOpenAiProvider,
  MockLlmProvider,
  withCircuitBreaker,
  type LlmProvider,
} from '@replyo/llm';
import {
  createRazorpayClient,
  createSafeFetcher,
  createSmtpMailer,
  handleBookingPaymentWebhook,
  handleRazorpayEvent,
  settlePaymentWork,
  verifyRazorpaySignature,
  dashboardLinks,
  existingAccountMessage,
  FILE_LIMITS,
  passwordResetEmail,
  verifyEmailMessage,
  type MailMessage,
  type Mailer,
  type RazorpayClient,
  type SafeFetcher,
} from '@replyo/core';
import { createLocalKeyring, parseKeyring } from '@replyo/crypto';
import { schema, type Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import { createPrivacyQueue, enqueueIngest, enqueueSend, type Queues } from '@replyo/queue';
import express, { Router, type RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { clientIp, createAccess, signedIn } from './access.js';
import { createConfirm } from './confirm.js';
import type { DashboardContext, RouteSpec } from './context.js';
import { dashboardErrors } from './http.js';
import { createLive } from './live.js';
import { createMe } from './me.js';
import { createRateLimiter, type Attempt } from './rate-limit.js';
import { accountLifecycleRoutes } from './routes/account-lifecycle.js';
import { billingRoutes } from './routes/billing.js';
import { insightsRoutes } from './routes/insights.js';
import { botRoutes } from './routes/bots.js';
import { contentRoutes } from './routes/content.js';
import { conversationRoutes } from './routes/conversations.js';
import { privacyRoutes } from './routes/privacy.js';
import { sessionRoutes, type EmailKind, type SignInLimiter } from './routes/session.js';
import { teamRoutes } from './routes/team.js';
import { twoStepRoutes } from './routes/two-step.js';
import { createTurnstileVerifier } from '../chat/turnstile.js';
import { inboxRoutes } from './routes/inbox.js';
import { inboxHelperRoutes } from './routes/inbox-helpers.js';
import { assistantRoutes } from './routes/assistant.js';
import { bookingRoutes } from './routes/bookings.js';
import { bookingTemplateRoutes } from './routes/booking-templates.js';
import { webRoutes } from './routes/web.js';

/**
 * The dashboard's API (Phase 4), mounted under /api, and its live updates (Socket.IO). Track C
 * of docs/TRACKS.md: the api's entry point only mounts it.
 */

export interface DashboardDependencies {
  pool: pg.Pool;
  db: Db;
  /** The api's Redis connection: rate limits, queues, Socket.IO's adapter. */
  redis: Redis;
  queues: Pick<Queues, 'prefix' | 'ingest' | 'events' | 'ai' | 'outbound'>;
  logger: Logger;
  /** Defaults to the environment (loadDashboardConfig). */
  config?: DashboardConfig;
  /** Defaults to SMTP. Tests pass one that keeps the messages. */
  mailer?: Mailer;
  /** How often open sockets re-check their session. */
  socketRecheckMs?: number;
  /** Defaults to the SSRF-safe fetcher. Tests let a local page through. */
  fetcher?: SafeFetcher;
  /** Sign-up's bot check (Cloudflare Turnstile). Tests pass their own. */
  verifyBotCheck?: (token: string) => Promise<boolean>;
  /** Razorpay (D-110): defaults to the configured keys, or none. Tests pass the fake's. */
  razorpay?: RazorpayClient | null;
  /** The in-app assistant's AI (D-117): defaults to the configured one. Tests pass a mock. */
  llm?: LlmProvider;
}

export interface Dashboard {
  router: Router;
  /** Every route with who may call it: the role × route test walks this list. */
  routes: readonly RouteSpec[];
  auth: AuthService;
  attach(server: HttpServer): void;
  close(): Promise<void>;
}

const PER_USER = { max: 600, windowSeconds: 60 };
/** Sign-ups from one address in an hour before the bot check switches on (D-106). */
const SIGN_UPS_BEFORE_CHECK = 3;
/** Emails of one kind anyone can make us send to one address, in an hour (T-77). */
const EMAILS_PER_ADDRESS = { max: 3, windowSeconds: 3_600 };

export function createDashboard(deps: DashboardDependencies): Dashboard {
  const config = deps.config ?? loadOrExit(() => loadDashboardConfig());
  const { pool, db, redis, logger } = deps;
  const mailer =
    deps.mailer ?? createSmtpMailer({ smtpUrl: config.SMTP_URL, from: config.EMAIL_FROM });
  const links = dashboardLinks(config.DASHBOARD_URL);
  const allowedOrigins = new Set([
    ...config.DASHBOARD_ORIGINS,
    new URL(config.DASHBOARD_URL).origin,
  ]);

  const limiter = createRateLimiter(redis, {
    prefix: config.DASHBOARD_REDIS_PREFIX,
    secret: config.AUTH_SECRET,
  });
  const quietly =
    <T>(fallback: T, work: () => Promise<T>) =>
    async () => {
      try {
        return await work();
      } catch (err) {
        logger.warn({ err }, 'rate limit store unavailable');
        return fallback;
      }
    };
  /** A few emails of each kind an hour per address, so no form can flood an inbox. */
  const allowEmailTo = (kind: EmailKind, email: string) =>
    quietly(true, async () => (await limiter.hit(`email-${kind}`, email, EMAILS_PER_ADDRESS)).ok)();
  /**
   * Open sign-up's emails (D-106), which anyone can trigger for any address. Not awaited:
   * answering at once, whether or not the address has an account (or had enough email this
   * hour, when nothing is sent), gives nothing away through timing.
   */
  const sendLimited = (kind: EmailKind, message: MailMessage) => {
    void (async () => {
      if (await allowEmailTo(kind, message.to)) await mailer.send(message);
      else logger.info({ kind }, 'email not sent: enough to this address this hour');
    })().catch((err: unknown) => logger.warn({ err, kind }, 'email failed'));
  };

  const auth = createAuthService({
    pool,
    secret: config.AUTH_SECRET,
    baseUrl: config.DASHBOARD_URL,
    trustedOrigins: [...allowedOrigins],
    secureCookies: config.NODE_ENV === 'production',
    // Off by default (D-116): signing up signs you in; no confirmation email.
    confirmEmail: config.CONFIRM_SIGN_UP_EMAIL,
    // Not awaited: answering at once, whether or not the address has an account, gives
    // nothing away through timing.
    sendPasswordReset: ({ user, token }) => {
      void mailer
        .send(
          passwordResetEmail({
            to: user.email,
            name: user.name,
            link: links.passwordReset(token),
          }),
        )
        .catch((err: unknown) => logger.warn({ err }, 'password reset email failed'));
      return Promise.resolve();
    },
    // Every session already ended; their live connections end too.
    onPasswordReset: (user) => live.events.disconnect({ user: user.id }),
    // Open sign-up (Phase 6): sign-up, signing in unconfirmed and "send it again" all end here.
    sendVerificationEmail: ({ user, token }) => {
      sendLimited(
        'verify-email',
        verifyEmailMessage({ to: user.email, name: user.name, link: links.verifyEmail(token) }),
      );
      return Promise.resolve();
    },
    sendExistingAccountNotice: ({ user }) => {
      sendLimited(
        'existing-account',
        existingAccountMessage({ to: user.email, name: user.name, signInLink: links.signIn() }),
      );
      return Promise.resolve();
    },
    logger,
  });

  const access = createAccess({
    db,
    pool,
    auth,
    limiter,
    allowedOrigins,
    secret: config.AUTH_SECRET,
    logger,
  });
  // Erasure jobs the dashboard asks for (the worker runs them, D-075).
  const privacyQueue = createPrivacyQueue(redis, deps.queues.prefix);
  const live = createLive({
    auth,
    db,
    redis,
    prefix: config.DASHBOARD_REDIS_PREFIX,
    queues: { ...deps.queues, privacy: privacyQueue },
    allowedOrigins,
    logger,
    ...(deps.socketRecheckMs ? { recheckMs: deps.socketRecheckMs } : {}),
  });

  // Who is guessing a password (EC-I08): an address from one IP at sign-in, or the signed-in
  // person. Email addresses and IPs hold no spaces, so no two guessers share a name.
  const fromIp = (email: string, ip: string) => `sign-in ${email} ${ip}`;
  const fromSession = (email: string) => `signed-in ${email}`;
  // With Redis down, sign-in still works: the passwords are checked, just not counted.
  const unlimited: Attempt = { allowed: true, attempt: 0 };
  const signInLimiter: SignInLimiter = {
    beginSignIn: (email, ip, botCheckPassed) =>
      quietly(unlimited, () => limiter.beginAttempt(fromIp(email, ip), email, !botCheckPassed))(),
    failedSignIn: (email, ip, attempt) =>
      quietly(undefined, () => limiter.failedAttempt(fromIp(email, ip), email, attempt))(),
    succeededSignIn: (email, ip) =>
      quietly(undefined, () => limiter.succeededAttempt(fromIp(email, ip), email))(),
    begin: (email) =>
      quietly(unlimited, () => limiter.beginAttempt(fromSession(email), email, false))(),
    failed: (email, attempt) =>
      quietly(undefined, () => limiter.failedAttempt(fromSession(email), email, attempt))(),
    succeeded: (email) =>
      quietly(undefined, () => limiter.succeededAttempt(fromSession(email), email))(),
    passwordReset: (email, ip) =>
      quietly(undefined, () =>
        limiter.forgetAttempts(email, [fromIp(email, ip), fromSession(email)]),
      )(),
    allowEmailTo,
    signUpNeedsCheck: (ip) =>
      quietly(
        false,
        async () =>
          !(
            await limiter.hit('sign-up-check', ip, {
              max: SIGN_UPS_BEFORE_CHECK,
              windowSeconds: 3_600,
            })
          ).ok,
      )(),
    allowResendVerification: (email) =>
      quietly(
        true,
        async () =>
          (await limiter.hit('verify-resend', email, { max: 3, windowSeconds: 3_600 })).ok,
      )(),
    allowResetEmail: (email) =>
      quietly(
        true,
        async () => (await limiter.hit('reset-email', email, { max: 3, windowSeconds: 3_600 })).ok,
      )(),
  };

  // Billing (D-110): Razorpay in test mode when its keys are set; otherwise trials only.
  const razorpay =
    deps.razorpay !== undefined
      ? deps.razorpay
      : config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET
        ? createRazorpayClient({
            baseUrl: config.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com',
            keyId: config.RAZORPAY_KEY_ID,
            keySecret: config.RAZORPAY_KEY_SECRET,
          })
        : null;
  const billing = { db, pool, razorpay };
  const ctx: DashboardContext = {
    db,
    pool,
    auth,
    access,
    config,
    mailer,
    keyring: createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS)),
    async queueRead(source) {
      try {
        await enqueueIngest(deps.queues, {
          tenantId: source.tenantId,
          sourceId: source.id,
          revision: source.revision,
        });
        return true;
      } catch (err) {
        // Saved is what matters: the reconciler queues it within about two minutes.
        logger.warn({ err, source_id: source.id }, 'source saved but not queued');
        return false;
      }
    },
    async queueSend(tenantId, messageId) {
      try {
        await enqueueSend(deps.queues, { tenantId, messageId });
        return true;
      } catch (err) {
        // Saved as queued: the reconciler sends it within about two minutes.
        logger.warn({ err, message_id: messageId }, 'reply saved but not queued');
        return false;
      }
    },
    live: live.events,
    fetcher: deps.fetcher ?? createSafeFetcher(),
    botCheck: {
      siteKey: config.TURNSTILE_SITE_KEY,
      verify:
        deps.verifyBotCheck ?? createTurnstileVerifier({ secretKey: config.TURNSTILE_SECRET_KEY }),
    },
    confirm: createConfirm({
      auth,
      signIn: signInLimiter,
      codeLimit: (userId) =>
        quietly({ ok: true, retryAfter: 0 }, () =>
          limiter.hit('confirm-code', userId, { max: 10, windowSeconds: 3_600 }),
        )(),
    }),
    billing,
    llm:
      deps.llm ??
      (config.LLM_PROVIDER === 'openai'
        ? withCircuitBreaker(
            createOpenAiProvider({ apiKey: config.LLM_API_KEY!, baseUrl: config.LLM_BASE_URL }),
          )
        : new MockLlmProvider()),
    // The inbox's AI drafts answer as the bots do in the worker: the same models and limits.
    ai: {
      model: config.LLM_MODEL_ANSWER,
      understandModel: config.LLM_MODEL_UNDERSTAND,
      reasoningEffort: config.LLM_REASONING_EFFORT,
      maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
      timeoutMs: config.LLM_TIMEOUT_MS,
    },
    embedding: {
      model: config.EMBEDDING_MODEL,
      dimensions: schema.EMBEDDING_DIMENSIONS,
      timeoutMs: config.LLM_TIMEOUT_MS,
    },
    logger,
  };

  const routes: RouteSpec[] = [
    ...sessionRoutes(ctx, signInLimiter),
    ...twoStepRoutes(ctx, signInLimiter, createMe(ctx)),
    ...accountLifecycleRoutes(ctx),
    ...billingRoutes(ctx),
    ...insightsRoutes(ctx),
    ...teamRoutes(ctx, signInLimiter),
    ...botRoutes(ctx),
    ...contentRoutes(ctx),
    ...conversationRoutes(ctx),
    ...privacyRoutes(ctx, privacyQueue),
    ...webRoutes(ctx),
    ...inboxRoutes(ctx),
    ...inboxHelperRoutes(ctx),
    ...assistantRoutes(ctx),
    ...bookingRoutes(ctx),
    ...bookingTemplateRoutes(ctx),
  ];

  const parsers: Record<NonNullable<RouteSpec['body']>, RequestHandler> = {
    json: express.json({ limit: '100kb' }),
    'large-json': express.json({ limit: '2mb' }),
    file: express.raw({ type: () => true, limit: FILE_LIMITS.maxBytes }),
  };
  const byUser = access.limit('api', (_req, res) => signedIn(res).user.id, PER_USER);

  const router = Router();
  // Every answer is one person's own (backup codes, customers' chats): never kept by the
  // browser's cache or a proxy on the way (T-108).
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Razorpay's webhooks (D-110): no session, no Origin — the signature over the raw body is
  // the only proof, checked before the body is parsed. Then Razorpay's own API is asked what
  // the subscription is now; a repeated delivery (same event ID) is skipped.
  router.post(
    '/webhooks/razorpay',
    express.raw({ type: () => true, limit: '256kb' }),
    async (req, res) => {
      const secret = config.RAZORPAY_WEBHOOK_SECRET;
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const eventId = req.get('x-razorpay-event-id') ?? '';
      if (
        !secret ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(eventId) ||
        !verifyRazorpaySignature(raw, req.get('x-razorpay-signature'), secret)
      ) {
        res.status(401).end();
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        res.status(400).end();
        return;
      }
      try {
        const result = await handleRazorpayEvent(billing, { eventId, body });
        logger.info({ event_id: eventId, result }, 'razorpay webhook');
        res.json({ ok: true });
      } catch (err) {
        // Razorpay retries anything but a 2xx for a day: nothing is lost.
        logger.warn({ err, event_id: eventId }, 'razorpay webhook failed');
        res.status(503).end();
      }
    },
  );
  // A business's own Razorpay, for bookings' advances (docs/BOOKINGS.md §12, §14). The address
  // names the payment account (its public ID, never the account), whose own webhook secret
  // checks the signature over the raw body. Then the link it names is fetched from Razorpay
  // before anything is believed; a repeated event is skipped.
  const bookingPayments = {
    keyring: ctx.keyring,
    razorpayBaseUrl: config.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com',
  };
  router.post(
    '/webhooks/razorpay/bookings/:publicId',
    express.raw({ type: () => true, limit: '256kb' }),
    async (req, res) => {
      const publicId = String(req.params.publicId);
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const eventId = req.get('x-razorpay-event-id') ?? '';
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(publicId) || !/^[A-Za-z0-9_-]{1,100}$/.test(eventId)) {
        res.status(401).end();
        return;
      }
      try {
        const done = await handleBookingPaymentWebhook(
          { db, pool, services: bookingPayments },
          { publicId, rawBody: raw, signature: req.get('x-razorpay-signature'), eventId },
        );
        // An unknown address and a bad signature look the same from outside.
        if (done.result === 'unknown_account' || done.result === 'bad_signature') {
          res.status(401).end();
          return;
        }
        if (done.result === 'malformed') {
          res.status(400).end();
          return;
        }
        for (const messageId of done.sends) await ctx.queueSend(done.tenantId!, messageId);
        if (done.changed && done.botId) {
          ctx.live.toAccount(done.tenantId!, 'booking.updated', { botId: done.botId });
        }
        logger.info({ event_id: eventId, result: done.result }, 'booking payment webhook');
        res.json({ ok: true });
        // Refunds owed (a late or double payment): tried now; the worker keeps at it.
        if (done.work.length > 0) {
          void settlePaymentWork(db, done.tenantId!, done.work, bookingPayments).catch(
            (err: unknown) => logger.warn({ err }, 'booking refund will be retried'),
          );
        }
      } catch (err) {
        // Razorpay retries anything but a 2xx for a day: nothing is lost.
        logger.warn({ err, event_id: eventId }, 'booking payment webhook failed');
        res.status(503).end();
      }
    },
  );
  for (const spec of routes) {
    const chain: RequestHandler[] = [access.sameOrigin];
    if (spec.limit?.by === 'ip') {
      chain.push(
        access.limit(
          spec.limit.bucket,
          (req) => clientIp(req, config.TRUSTED_PROXY_HOPS),
          spec.limit.rule,
        ),
      );
    }
    if (spec.access !== 'public') {
      chain.push(access.requireSession, byUser);
      if (spec.access !== 'session') chain.push(access.requireMember(spec.access));
      if (spec.limit?.by === 'user') {
        chain.push(
          access.limit(spec.limit.bucket, (_req, res) => signedIn(res).user.id, spec.limit.rule),
        );
      }
    }
    // Bodies are read only after the checks above: a stranger's upload is never parsed.
    if (spec.body) chain.push(parsers[spec.body]);
    chain.push((req, res) => spec.handler(req, res));
    router[spec.method](spec.path, ...chain);
  }
  router.use(dashboardErrors);

  return {
    router,
    routes,
    auth,
    attach: (server) => live.attach(server),
    close: async () => {
      await live.close();
      await privacyQueue.close();
      await mailer.close();
    },
  };
}
