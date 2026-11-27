import { randomToken, type Keyring } from '@replyo/crypto';
import {
  accountAnswers,
  botPrivacyUrl,
  isTestContact,
  resolveBotHandle,
  webChat,
} from '@replyo/core';
import { schema, withTenant, type Db } from '@replyo/db';
import type { LiveReader, LiveSubscriber } from '@replyo/live';
import type { Logger } from '@replyo/observability';
import { isUuid, sleep } from '@replyo/shared';
import { and, eq, ne } from 'drizzle-orm';
import express, { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { streamEvents, type LiveStreams } from './events.js';
import { bearer, chatCors, clientIp, fail, originOf, tooMany } from './http.js';
import {
  DAY,
  DEFAULT_CHAT_LIMITS,
  limitKeys,
  MINUTE,
  type ChatLimits,
  type RateLimiter,
} from './limits.js';
import type { TurnstileVerifier } from './turnstile.js';

const { bots, channels, contacts, conversations, tenants } = schema;

/** What a paused or draft bot, or a suspended or closing account's, answers (EC-Q07, D-108). */
const UNAVAILABLE = "This chat isn't available right now.";

/**
 * The public chat API, v1 (ARCHITECTURE §18.10, D-052, D-060 – D-066).
 *
 *   POST /v1/sessions               publishable key (or a handle, from Replyo's own pages)
 *   POST /v1/messages               session
 *   GET  /v1/messages?before=       session
 *   GET  /v1/events                 session (Server-Sent Events)
 *   POST /v1/bots/:bot/messages     secret key (server to server)
 *   GET  /v1/bots/:bot/messages     secret key
 *
 * A message is checked, saved to the raw inbox, then queued — like a webhook (D-003) — and the
 * worker answers it with the same AI turn as every channel. The api never calls the AI.
 */

export interface ChatSettings {
  /**
   * Replyo's own pages (the shareable link and the bubble's iframe) live on this origin: they
   * may start chats by bot handle, and use any publishable key.
   */
  publicOrigin: string;
  /** Linked from the AI and privacy notice the kit shows above its input. */
  privacyUrl: string;
  turnstileSiteKey: string;
  /** Keyed hashes of visitors' IP addresses (IDENTITY_HASH_PEPPER). */
  pepper: string;
  /** Proxies in front of the api (TRUST_PROXY_HOPS): how to find the visitor's IP. */
  trustProxyHops?: number;
  /** Redis key prefix for limits; tests use their own. */
  limitPrefix?: string;
  limits?: Partial<ChatLimits>;
  sessionTtlMs?: number;
  heartbeatMs?: number;
  maxStreamMs?: number;
  /** How long a server-to-server call with `wait` holds on for the reply (EC-R11). */
  waitTimeoutMs?: number;
}

export interface ChatRouterDependencies {
  pool: pg.Pool;
  db: Db;
  keyring: Keyring;
  limiter: RateLimiter;
  live: { reader: LiveReader; subscriber: LiveSubscriber };
  streams: LiveStreams;
  enqueueEvent: (job: { tenantId: string; eventId: string }) => Promise<unknown>;
  verifyTurnstile: TurnstileVerifier;
  logger: Logger;
  settings: ChatSettings;
}

const LOCALE = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,3}$/i;
const text = z.string().max(webChat.WEB_MAX_TEXT + 1_000);

const SessionBody = z
  .object({
    /** Replyo's own pages chat by handle instead of a key. */
    bot: z.string().max(64).optional(),
    visitorId: z.string().regex(webChat.VISITOR_ID_PATTERN).optional(),
    identityToken: z.string().max(4_096).optional(),
    locale: z.string().regex(LOCALE).optional(),
    turnstileToken: z.string().max(2_048).optional(),
  })
  .strict();

const MessageBody = z
  .object({ text, clientMessageId: z.string().regex(webChat.CLIENT_MESSAGE_ID) })
  .strict();

const ServerMessageBody = z
  .object({
    user: z
      .object({
        id: z.union([z.string(), z.number()]),
        name: z.string().max(200).optional(),
        email: z.string().max(320).optional(),
        phone: z.string().max(32).optional(),
      })
      .strict(),
    text,
    clientMessageId: z.string().regex(webChat.CLIENT_MESSAGE_ID).optional(),
    wait: z.boolean().optional(),
  })
  .strict();

/** A visitor's 👍/👎 on an AI answer; null takes it back (D-112). */
const FeedbackBody = z.object({ rating: z.enum(['up', 'down']).nullable() }).strict();

const HistoryQuery = z.object({
  before: z.string().refine(isUuid, 'must be a message ID').optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export function chatRouter(deps: ChatRouterDependencies): Router {
  const { pool, db, keyring, limiter, settings } = deps;
  const limits = { ...DEFAULT_CHAT_LIMITS, ...settings.limits };
  const keys = limitKeys(settings.limitPrefix ?? 'replyo', settings.pepper);
  const router = Router();
  const json = express.json({ limit: '16kb' });
  const ipOf = (req: Request) => clientIp(req, settings.trustProxyHops ?? 0);

  router.use('/v1', chatCors);

  // A secret key in a browser (T-42): refused before anything else, and flagged for the owner.
  router.use('/v1', async (req, res, next) => {
    const token = bearer(req);
    if (token?.startsWith('sk_') && originOf(req) !== undefined) {
      const key = await webChat.resolveApiKey(pool, token);
      if (key) {
        await webChat.markApiKeyLeaked(db, key.tenantId, key.keyId);
        (res.locals.log ?? deps.logger).warn(
          { tenant_id: key.tenantId, key_id: key.keyId },
          'secret API key sent from a browser',
        );
      }
      fail(
        res,
        403,
        'secret_key_in_browser',
        'Secret keys are for servers only. Use a publishable key (pk_…) in browsers, and rotate this secret key.',
      );
      return;
    }
    next();
  });

  const invalid = (res: Response, error: z.ZodError) =>
    fail(res, 400, 'invalid_request', error.issues[0]?.message ?? 'Invalid request.', {
      field: error.issues[0]?.path.join('.') || undefined,
    });

  /** The session a request carries, or a response saying why not. */
  async function authSession(req: Request, res: Response) {
    const token = bearer(req);
    if (!token?.startsWith('ses_')) {
      fail(res, 401, 'unauthorized', 'Start a session first: POST /v1/sessions.');
      return undefined;
    }
    const session = await webChat.resolveWebSession(pool, token);
    if (!session) {
      fail(res, 401, 'session_expired', 'This session has ended. Start a new one.');
      return undefined;
    }
    // A session belongs to where it started: another site's page can't use it (browsers always
    // send Origin across origins; a same-origin GET sends none).
    const origin = originOf(req);
    if (origin !== undefined && origin !== session.origin) {
      fail(res, 403, 'origin_not_allowed', 'This session belongs to another site.');
      return undefined;
    }
    return session;
  }

  // ---- POST /v1/sessions: start or resume a chat -------------------------------------------
  router.post('/v1/sessions', json, async (req, res) => {
    const body = SessionBody.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const origin = originOf(req);
    const ip = ipOf(req);

    let target: { tenantId: string; botId: string; apiKeyId?: string; requireLive?: boolean };
    let handle: string;
    const token = bearer(req);
    if (token) {
      const key = await webChat.resolveApiKey(pool, token);
      if (!key) return fail(res, 401, 'unauthorized', 'Unknown or revoked key.');
      if (key.kind !== 'publishable') {
        return fail(res, 400, 'wrong_key_type', 'Chats start with a publishable key (pk_…).');
      }
      // The bot's allowed origins (EC-R02). Apps and servers send no Origin: limits and the
      // budget hold them back instead.
      if (
        origin !== undefined &&
        origin !== settings.publicOrigin &&
        !webChat.originAllowed(origin, key.allowedOrigins)
      ) {
        return fail(
          res,
          403,
          'origin_not_allowed',
          "This site isn't on the bot's list of allowed websites.",
        );
      }
      // A key's bot reads as paused while its account is suspended or closing (D-108, EC-I110).
      if (key.botStatus !== 'live') return fail(res, 403, 'bot_unavailable', UNAVAILABLE);
      target = { tenantId: key.tenantId, botId: key.botId, apiKeyId: key.keyId, requireLive: true };
      handle = key.handle;
    } else if (body.data.bot) {
      // The shareable link page: Replyo's own origin, live bots only.
      if (origin !== settings.publicOrigin) {
        return fail(res, 401, 'unauthorized', 'Start a chat with a publishable key (pk_…).');
      }
      const bot = await resolveBotHandle(pool, body.data.bot);
      if (!bot) return fail(res, 404, 'not_found', 'No such bot.');
      if (bot.status !== 'live') return fail(res, 403, 'bot_unavailable', UNAVAILABLE);
      target = { tenantId: bot.tenantId, botId: bot.botId, requireLive: true };
      handle = body.data.bot;
    } else {
      return fail(res, 401, 'unauthorized', 'Start a chat with a publishable key (pk_…).');
    }

    const limited = await limiter.hit([
      {
        name: 'sessions_per_ip',
        key: keys.ip(ip, 'sessions'),
        max: limits.sessionsPerIpPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'sessions_per_bot',
        key: keys.bot(target.tenantId, target.botId, 'sessions'),
        max: limits.sessionsPerBotPerMinute,
        windowMs: MINUTE,
      },
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);

    // The bot check (D-065): a bot getting more new chats than usual is under attack, and for a
    // while every new chat must pass Cloudflare Turnstile first.
    const checkKey = keys.botCheck(target.tenantId, target.botId);
    const recent = await limiter.count(keys.bot(target.tenantId, target.botId, 'attack'), MINUTE);
    if (recent > limits.botCheckSessionsPerMinute) {
      await limiter.flag(checkKey, limits.botCheckMinutes * MINUTE);
    }
    if (await limiter.flagged(checkKey)) {
      const passed =
        body.data.turnstileToken !== undefined &&
        (await deps.verifyTurnstile(body.data.turnstileToken));
      if (!passed) {
        return fail(
          res,
          403,
          body.data.turnstileToken ? 'bot_check_failed' : 'bot_check_required',
          'Please confirm you are a person.',
          { siteKey: settings.turnstileSiteKey },
        );
      }
    }

    // Who this is (D-062): a signed user, or an anonymous visitor. A bad token never fails the
    // chat — the person chats anonymously, and the kit asks the app for a fresh token (EC-P04).
    let identity: webChat.WebIdentity | undefined;
    let identityProblem: webChat.IdentityTokenProblem | undefined;
    if (body.data.identityToken) {
      const secrets = await withTenant(db, target.tenantId, (tx) =>
        webChat.liveIdentitySecrets(tx, keyring, target.botId),
      );
      const verified = webChat.verifyIdentityToken(body.data.identityToken, secrets, {
        audience: [target.botId, handle],
      });
      if (verified.ok) identity = { kind: 'user', user: verified.user };
      else identityProblem = verified.reason;
    }
    const visitorId = body.data.visitorId ?? randomToken(24);
    identity ??= { kind: 'visitor', visitorId };

    let started: webChat.StartedWebSession;
    try {
      started = await webChat.startWebSession(db, {
        ...target,
        identity,
        origin,
        languageCode: body.data.locale?.toLowerCase(),
        ttlMs: settings.sessionTtlMs,
      });
    } catch (err) {
      if (err instanceof webChat.WebChatError) {
        if (err.code === 'web_chat_off') return fail(res, 403, 'web_chat_off', err.message);
        // Paused (or its account was) since the key was read.
        if (err.code === 'bot_not_live') return fail(res, 403, 'bot_unavailable', UNAVAILABLE);
        return fail(res, 404, 'not_found', 'No such bot.');
      }
      throw err;
    }
    if (target.apiKeyId) {
      void webChat
        .touchApiKey(db, target.tenantId, target.apiKeyId)
        .catch((err: unknown) => (res.locals.log ?? deps.logger).warn({ err }, 'touch key failed'));
    }

    res.status(201).json({
      token: started.token,
      expiresAt: started.expiresAt.toISOString(),
      identity:
        identity.kind === 'user'
          ? { kind: 'user' }
          : {
              kind: 'visitor',
              visitorId,
              ...(identityProblem ? { rejected: identityProblem } : {}),
            },
      // The bot's own privacy page, as on Telegram and WhatsApp (EC-J14).
      bot: { ...started.bot, privacyUrl: botPrivacyUrl(settings.privacyUrl, started.bot.handle) },
    });
  });

  // ---- POST /v1/messages: a visitor's message --------------------------------------------
  router.post('/v1/messages', json, async (req, res) => {
    const session = await authSession(req, res);
    if (!session) return;
    const body = MessageBody.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const messageText = body.data.text.trim();
    if (!messageText) return fail(res, 400, 'invalid_request', 'The message is empty.');
    if (messageText.length > webChat.WEB_MAX_TEXT) {
      return fail(
        res,
        400,
        'invalid_request',
        `Messages can be up to ${webChat.WEB_MAX_TEXT} characters.`,
      );
    }

    const { tenantId } = session;
    const ip = ipOf(req);
    const limited = await limiter.hit([
      {
        name: 'messages_per_visitor',
        key: keys.contact(tenantId, session.contactId, 'messages'),
        max: limits.messagesPerVisitorPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'messages_per_visitor_per_day',
        key: keys.contact(tenantId, session.contactId, 'messages:day'),
        max: limits.messagesPerVisitorPerDay,
        windowMs: DAY,
      },
      {
        name: 'messages_per_ip',
        key: keys.ip(ip, 'messages'),
        max: limits.messagesPerIpPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'messages_per_bot',
        key: keys.bot(tenantId, session.botId, 'messages'),
        max: limits.messagesPerBotPerMinute,
        windowMs: MINUTE,
      },
      ...(session.apiKeyId
        ? [
            {
              name: 'messages_per_key',
              key: keys.key(tenantId, session.apiKeyId, 'messages'),
              max: limits.messagesPerKeyPerMinute,
              windowMs: MINUTE,
            },
          ]
        : []),
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);

    const [row] = await withTenant(db, tenantId, (tx) =>
      tx
        .select({
          externalId: contacts.externalId,
          displayName: contacts.displayName,
          languageCode: contacts.languageCode,
          channelStatus: channels.status,
          botStatus: bots.status,
          account: { status: tenants.status, closesAt: tenants.closesAt },
        })
        .from(contacts)
        .innerJoin(channels, eq(channels.id, contacts.channelId))
        .innerJoin(bots, eq(bots.id, channels.botId))
        .innerJoin(tenants, eq(tenants.id, contacts.tenantId))
        .where(eq(contacts.id, session.contactId)),
    );
    if (!row) return fail(res, 401, 'session_expired', 'This session has ended. Start a new one.');
    // The builder's test chat works before the bot is live and while the web chat is off
    // (Phase 4); nothing works while the account is suspended or closing — as in the AI turn.
    const testChat = isTestContact(row.externalId);
    if (!accountAnswers(row.account) || (row.botStatus !== 'live' && !testChat)) {
      return fail(res, 403, 'bot_unavailable', UNAVAILABLE);
    }
    if (row.channelStatus !== 'active' && !testChat) {
      return fail(res, 403, 'web_chat_off', 'The web chat is switched off for this bot.');
    }

    const recorded = await webChat.recordWebMessage(db, {
      tenantId,
      channelId: session.channelId,
      sender: row,
      clientMessageId: body.data.clientMessageId,
      text: messageText,
    });
    if (recorded.status === 'malformed') {
      return fail(res, 400, 'invalid_request', 'The message could not be read.');
    }
    await queue(res, tenantId, recorded);
    res.status(202).json({ clientMessageId: body.data.clientMessageId, status: 'accepted' });
  });

  /** Saved is what matters: the reconciler queues it if Redis is down (D-003, EC-A08). */
  async function queue(
    res: Response,
    tenantId: string,
    recorded: { eventId: string; needsProcessing: boolean },
  ) {
    if (!recorded.needsProcessing) return;
    try {
      await deps.enqueueEvent({ tenantId, eventId: recorded.eventId });
    } catch (err) {
      (res.locals.log ?? deps.logger).warn(
        { err, event_id: recorded.eventId },
        'event saved but not queued',
      );
    }
  }

  // ---- GET /v1/messages: history, newest first --------------------------------------------
  router.get('/v1/messages', async (req, res) => {
    const session = await authSession(req, res);
    if (!session) return;
    const query = HistoryQuery.safeParse(req.query);
    if (!query.success) return invalid(res, query.error);
    // The stream position first, then the history: anything newer arrives as a live event
    // (the client drops duplicates by message ID), so nothing falls in between.
    let lastEventId: string | undefined;
    try {
      lastEventId = await deps.live.reader.lastId({
        tenantId: session.tenantId,
        conversationId: session.conversationId,
      });
    } catch (err) {
      (res.locals.log ?? deps.logger).warn({ err }, 'live events unavailable');
    }
    const history = await webChat.webHistory(db, session.tenantId, session.conversationId, {
      before: query.data.before,
      limit: query.data.limit,
    });
    res.json({ ...history, lastEventId: lastEventId ?? '0-0' });
  });

  // ---- POST /v1/messages/:id/feedback: 👍/👎 on an AI answer (Phase 6, D-112) -------------
  router.post('/v1/messages/:messageId/feedback', json, async (req, res) => {
    const session = await authSession(req, res);
    if (!session) return;
    const messageId = String(req.params.messageId);
    const body = FeedbackBody.safeParse(req.body ?? {});
    if (!isUuid(messageId) || !body.success) {
      return fail(
        res,
        400,
        'invalid_request',
        'Rate an answer "up", "down", or null to take it back.',
      );
    }
    const limited = await limiter.hit([
      {
        name: 'ratings_per_visitor',
        key: keys.contact(session.tenantId, session.contactId, 'ratings'),
        max: 30,
        windowMs: MINUTE,
      },
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);
    const rated = await webChat.rateWebAnswer(db, session.tenantId, {
      conversationId: session.conversationId,
      messageId,
      rating: body.data.rating,
    });
    if (!rated) return fail(res, 404, 'not_found', 'There is no such answer in this chat.');
    res.json({ messageId, rating: body.data.rating });
  });

  // ---- GET /v1/events: live events (SSE) --------------------------------------------------
  router.get('/v1/events', async (req, res) => {
    const session = await authSession(req, res);
    if (!session) return;
    const ip = ipOf(req);
    const limited = await limiter.hit([
      {
        name: 'connects_per_session',
        key: keys.session(session.tenantId, session.sessionId, 'connects'),
        max: limits.eventConnectsPerSessionPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'connects_per_ip',
        key: keys.ip(ip, 'connects'),
        max: limits.eventConnectsPerIpPerMinute,
        windowMs: MINUTE,
      },
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);
    const token = bearer(req)!;
    await streamEvents(req, res, session, {
      db,
      reader: deps.live.reader,
      subscriber: deps.live.subscriber,
      streams: deps.streams,
      logger: deps.logger,
      heartbeatMs: settings.heartbeatMs ?? 15_000,
      maxStreamMs: settings.maxStreamMs ?? 30 * MINUTE,
      owners: [
        {
          key: keys.session(session.tenantId, session.sessionId, 'streams'),
          max: limits.eventStreamsPerSession,
        },
        { key: keys.ip(ip, 'streams'), max: limits.eventStreamsPerIp },
      ],
      stillValid: async () => (await webChat.resolveWebSession(pool, token)) !== undefined,
    });
  });

  // ---- Server to server, with a secret key ------------------------------------------------
  /** The secret key's bot, if the path names it (by ID or handle). */
  async function authServer(req: Request, res: Response) {
    const token = bearer(req);
    const key = token ? await webChat.resolveApiKey(pool, token) : undefined;
    if (!key) {
      fail(res, 401, 'unauthorized', 'Use a secret key (sk_…) in the Authorization header.');
      return undefined;
    }
    if (key.kind !== 'secret') {
      fail(res, 403, 'wrong_key_type', 'Server-to-server calls need a secret key (sk_…).');
      return undefined;
    }
    const bot = String(req.params.bot);
    if (bot !== key.botId && bot !== key.handle) {
      fail(res, 404, 'not_found', 'No such bot for this key.');
      return undefined;
    }
    // Paused, a draft, or its account suspended or closing (the key's bot reads as paused).
    if (key.botStatus !== 'live') {
      fail(res, 403, 'bot_unavailable', UNAVAILABLE);
      return undefined;
    }
    return key;
  }

  router.post('/v1/bots/:bot/messages', json, async (req, res) => {
    const key = await authServer(req, res);
    if (!key) return;
    const body = ServerMessageBody.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const user = webChat.webUserFrom(body.data.user);
    if (!user) return fail(res, 400, 'invalid_request', 'user: an id, and a valid email or phone.');
    const messageText = body.data.text.trim();
    if (!messageText || messageText.length > webChat.WEB_MAX_TEXT) {
      return fail(res, 400, 'invalid_request', `text: 1 to ${webChat.WEB_MAX_TEXT} characters.`);
    }
    // The bot's limit is the web chat's own: a bot's messages count there however they come.
    const limited = await limiter.hit([
      {
        name: 'server_messages_per_key',
        key: keys.key(key.tenantId, key.keyId, 'server-messages'),
        max: limits.serverMessagesPerKeyPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'messages_per_bot',
        key: keys.bot(key.tenantId, key.botId, 'messages'),
        max: limits.messagesPerBotPerMinute,
        windowMs: MINUTE,
      },
      {
        name: 'server_messages_per_account',
        key: keys.account(key.tenantId, 'server-messages'),
        max: limits.serverMessagesPerAccountPerMinute,
        windowMs: MINUTE,
      },
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);

    let opened: Awaited<ReturnType<typeof webChat.openWebConversation>>;
    try {
      opened = await withTenant(db, key.tenantId, (tx) =>
        webChat.openWebConversation(tx, {
          tenantId: key.tenantId,
          botId: key.botId,
          identity: { kind: 'user', user },
        }),
      );
    } catch (err) {
      if (err instanceof webChat.WebChatError) return fail(res, 403, 'web_chat_off', err.message);
      throw err;
    }
    const clientMessageId = body.data.clientMessageId ?? randomToken(16);
    const recorded = await webChat.recordWebMessage(db, {
      tenantId: key.tenantId,
      channelId: opened.channelId,
      sender: opened.contact,
      clientMessageId,
      text: messageText,
    });
    if (recorded.status === 'malformed') {
      return fail(res, 400, 'invalid_request', 'The message could not be read.');
    }
    await queue(res, key.tenantId, recorded);
    void webChat.touchApiKey(db, key.tenantId, key.keyId).catch(() => undefined);

    if (body.data.wait) {
      // Hold on for the reply, up to 30 s (EC-R11); then answer 202 and let it be fetched. Not
      // for a caller that has gone, and not through a shutdown: those stop at once.
      const stop = new AbortController();
      const onClose = () => stop.abort();
      res.once('close', onClose);
      const forget = deps.streams.add(() => stop.abort());
      try {
        const deadline = Date.now() + (settings.waitTimeoutMs ?? 30_000);
        const sent = { senderId: opened.contact.externalId, clientMessageId };
        for (
          let delay = 200;
          forget && !res.destroyed && !stop.signal.aborted && Date.now() < deadline;
          delay = Math.min(delay * 1.5, 1_000)
        ) {
          const found = await webChat.webReplies(db, key.tenantId, opened.conversationId, sent);
          if (found.done) {
            return res.json({
              clientMessageId,
              status: 'answered',
              message: found.message,
              replies: found.replies,
            });
          }
          await sleep(Math.min(delay, Math.max(0, deadline - Date.now())), stop.signal);
        }
      } finally {
        forget?.();
        res.off('close', onClose);
      }
      // The caller left: nobody to answer.
      if (res.destroyed) return;
    }
    res.status(202).json({ clientMessageId, status: 'accepted' });
  });

  router.get('/v1/bots/:bot/messages', async (req, res) => {
    const key = await authServer(req, res);
    if (!key) return;
    const query = HistoryQuery.extend({ userId: z.string().min(1).max(128) }).safeParse(req.query);
    if (!query.success) return invalid(res, query.error);
    const limited = await limiter.hit([
      {
        name: 'server_reads_per_key',
        key: keys.key(key.tenantId, key.keyId, 'server-reads'),
        max: limits.serverReadsPerKeyPerMinute,
        windowMs: MINUTE,
      },
    ]);
    if (!limited.ok) return tooMany(res, limited.retryAfterMs);
    const [conversation] = await withTenant(db, key.tenantId, (tx) =>
      tx
        .select({ id: conversations.id })
        .from(conversations)
        .innerJoin(contacts, eq(contacts.id, conversations.contactId))
        .innerJoin(channels, eq(channels.id, conversations.channelId))
        .where(
          and(
            eq(channels.botId, key.botId),
            eq(channels.type, 'web'),
            ne(channels.status, 'disconnected'),
            eq(contacts.externalId, `user:${query.data.userId}`),
          ),
        ),
    );
    if (!conversation) return res.json({ messages: [], hasMore: false });
    res.json(
      await webChat.webHistory(db, key.tenantId, conversation.id, {
        before: query.data.before,
        limit: query.data.limit,
      }),
    );
  });

  return router;
}
