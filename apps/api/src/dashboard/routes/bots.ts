import {
  assertChannelAllowed,
  BotAppearance,
  botPrivacyUrl,
  connectTelegramBot,
  connectWhatsAppNumber,
  assertRoomFor,
  cachedPlans,
  createBot,
  deleteBot,
  disconnectChannel,
  getLiveBot,
  handleIsLocked,
  listBotChannels,
  listBotSummaries,
  onboardingSteps,
  recordAudit,
  TEMPLATE_PRESETS,
  updateBot,
  updateBotAppearance,
  type Bot,
} from '@replyo/core';
import { z } from 'zod';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError } from '../http.js';
import { idParam, readBody } from '../input.js';

/** A bot as the builder sees it. Secrets never: no identity secret, no tokens. */
export function botView(bot: Bot, privacyBaseUrl: string) {
  return {
    id: bot.id,
    name: bot.name,
    handle: bot.handle,
    template: bot.template,
    description: bot.description,
    instructions: bot.instructions,
    tone: bot.tone,
    language: bot.language,
    greeting: bot.greeting,
    fallbackContact: bot.fallbackContact,
    grounded: bot.grounded,
    skills: bot.skills,
    healthTopics: bot.healthTopics,
    appearance: bot.appearance,
    dailyBudgetMicroUsd: bot.dailyBudgetMicroUsd,
    status: bot.status,
    privacyUrl: botPrivacyUrl(privacyBaseUrl, bot.handle),
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

export function botRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db, config } = ctx;
  const view = (bot: Bot) => botView(bot, config.PRIVACY_POLICY_URL);
  /** One bot, as its settings page needs it: also whether its handle is fixed now (D-119). */
  const settingsView = async (tenantId: string, bot: Bot) => ({
    ...view(bot),
    handleLocked: await handleIsLocked(db, tenantId, bot.id),
  });
  const channelDeps = {
    db,
    keyring: ctx.keyring,
    telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
    logger: ctx.logger,
  };

  return [
    {
      // The getting-started checklist (Phase 6): read from what the account really has.
      method: 'get',
      path: '/api/onboarding',
      access: 'bots:read',
      async handler(_req, res) {
        res.json(await onboardingSteps(db, member(res).tenantId));
      },
    },
    {
      method: 'get',
      path: '/api/bots',
      access: 'bots:read',
      async handler(_req, res) {
        const summaries = await listBotSummaries(db, member(res).tenantId);
        res.json({
          bots: summaries.map((s) => ({
            ...view(s.bot),
            sources: s.sources,
            channels: s.channels,
          })),
          templates: TEMPLATE_PRESETS,
        });
      },
    },
    {
      method: 'post',
      path: '/api/bots',
      access: 'bots:write',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        // The core checks the fields strictly (CreateBotInput); a new bot starts as a draft.
        const plans = await cachedPlans(db);
        // Room on the plan, checked in the same transaction as the insert (D-111).
        const bot = await createBot(
          db,
          tenantId,
          { status: 'draft', ...(req.body as object) } as never,
          (tx) => assertRoomFor(tx, plans, 'bot'),
        );
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'bot.created',
          targetType: 'bot',
          targetId: bot.id,
          details: { template: bot.template },
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId: bot.id });
        res.status(201).json(view(bot));
      },
    },
    {
      method: 'get',
      path: '/api/bots/:botId',
      access: 'bots:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
        res.json(await settingsView(tenantId, bot));
      },
    },
    {
      method: 'patch',
      path: '/api/bots/:botId',
      access: 'bots:write',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const botId = idParam(req, 'botId', 'That bot');
        await getLiveBot(db, tenantId, botId); // an unknown or deleted bot is a 404 first
        const { appearance, ...settings } = (req.body ?? {}) as Record<string, unknown>;
        if (appearance !== undefined && !BotAppearance.safeParse(appearance).success) {
          // Checked first, so a refused change writes nothing at all.
          await updateBotAppearance(db, tenantId, botId, appearance);
        }
        // A fixed handle (D-119) is refused inside updateBot, before anything is written.
        let bot: Bot | undefined;
        if (Object.keys(settings).length > 0) bot = await updateBot(db, tenantId, botId, settings);
        if (appearance !== undefined) {
          bot = await updateBotAppearance(db, tenantId, botId, appearance);
        }
        if (!bot) throw new HttpError(400, 'invalid_input', 'Nothing to change.');
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'bot.updated',
          targetType: 'bot',
          targetId: botId,
          details: { fields: [...Object.keys(settings), ...(appearance ? ['appearance'] : [])] },
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId });
        res.json(await settingsView(tenantId, bot));
      },
    },
    {
      method: 'delete',
      path: '/api/bots/:botId',
      access: 'bots:delete',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const botId = idParam(req, 'botId', 'That bot');
        const result = await deleteBot(channelDeps, tenantId, botId);
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'bot.deleted',
          targetType: 'bot',
          targetId: botId,
          details: { channelsDisconnected: result.disconnected },
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId });
        res.json({ ok: true });
      },
    },
    {
      method: 'get',
      path: '/api/bots/:botId/channels',
      access: 'bots:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
        res.json({ channels: await listBotChannels(db, tenantId, bot.id) });
      },
    },
    {
      // The guided BotFather flow ends here (D-032). The token is used once to connect, then
      // kept only envelope-encrypted (D-044); it is never logged, returned or shown again.
      method: 'post',
      path: '/api/bots/:botId/channels/telegram',
      access: 'channels:manage',
      body: 'json',
      limit: { bucket: 'connect', by: 'user', rule: { max: 20, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
        const { token } = readBody(req, z.object({ token: z.string().trim().max(200) }).strict());
        const connected = await connectTelegramBot({
          db,
          keyring: ctx.keyring,
          telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
          tenantId,
          botId: bot.id,
          token,
          transport: config.TELEGRAM_TRANSPORT,
          webhookBaseUrl: config.APP_BASE_URL,
          privacyUrl: config.PRIVACY_POLICY_URL,
        });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'channel.connected',
          targetType: 'channel',
          targetId: connected.channelId,
          details: { type: 'telegram', username: connected.username },
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId: bot.id });
        res.status(201).json({
          channelId: connected.channelId,
          username: connected.username,
          transport: connected.transport,
          link: `https://t.me/${connected.username}`,
        });
      },
    },
    {
      // Bring-your-own WhatsApp (D-029): never for start-from-scratch bots (D-050, EC-Q05).
      method: 'post',
      path: '/api/bots/:botId/channels/whatsapp',
      access: 'channels:manage',
      body: 'json',
      limit: { bucket: 'connect', by: 'user', rule: { max: 20, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
        assertChannelAllowed(bot, 'whatsapp');
        const input = readBody(
          req,
          z
            .object({
              phoneNumberId: z.string().trim().max(30),
              wabaId: z.string().trim().max(30),
              accessToken: z.string().trim().max(1_000),
              appSecret: z.string().trim().max(200),
            })
            .strict(),
        );
        const connected = await connectWhatsAppNumber({
          db,
          keyring: ctx.keyring,
          graphBaseUrl: config.META_GRAPH_BASE_URL,
          apiVersion: config.META_GRAPH_API_VERSION,
          tenantId,
          botId: bot.id,
          ...input,
        });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'channel.connected',
          targetType: 'channel',
          targetId: connected.channelId,
          details: { type: 'whatsapp' },
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId: bot.id });
        res.status(201).json({
          channelId: connected.channelId,
          displayPhone: connected.displayPhone,
          verifiedName: connected.verifiedName,
          // Shown once, to paste into Meta's webhook settings; only its hash is kept.
          webhookUrl: `${config.APP_BASE_URL.replace(/\/+$/, '')}${connected.webhookPath}`,
          verifyToken: connected.verifyToken,
        });
      },
    },
    {
      method: 'delete',
      path: '/api/bots/:botId/channels/:channelId',
      access: 'channels:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const botId = idParam(req, 'botId', 'That bot');
        const channelId = idParam(req, 'channelId', 'That channel');
        await getLiveBot(db, tenantId, botId);
        if (!(await disconnectChannel(channelDeps, tenantId, botId, channelId))) {
          throw new HttpError(404, 'not_found', 'That channel was not found.');
        }
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'channel.disconnected',
          targetType: 'channel',
          targetId: channelId,
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId });
        res.json({ ok: true });
      },
    },
  ];
}
