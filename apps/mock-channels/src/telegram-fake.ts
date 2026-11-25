import { randomBytes } from 'node:crypto';
import type { Logger } from '@replyo/observability';
import express, { Router, type Request, type Response } from 'express';

/**
 * A fake Telegram Bot API (D-034): same URLs, same response shapes, same quirks that matter
 * to us — long polling, the 409 conflict when a webhook is set, webhook delivery with the
 * secret header, HTML validation, flood control. Control endpoints let tests (and you) play
 * the customer and inject failures.
 */

type Update = Record<string, unknown> & { update_id: number };

export interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

interface InjectedFailure {
  method: string;
  errorCode: number;
  description: string;
  retryAfter?: number;
  remaining: number;
}

interface FakeBot {
  id: number;
  webhook?: { url: string; secretToken?: string };
  pending: Update[];
  nextUpdateId: number;
  nextMessageId: Map<string, number>;
  calls: RecordedCall[];
  failures: InjectedFailure[];
  waiters: Set<() => void>;
  lastWebhookError?: { date: number; message: string };
  /** Files customers "sent" (getFile and downloads): file_id → path and bytes. */
  files: Map<string, { path: string; body: Buffer }>;
}

const BOT_SEGMENT = /^bot(\d{5,16}):[A-Za-z0-9_-]{30,64}$/;

/**
 * Where a bot's update and message IDs start. Telegram never reuses them, so a restarted
 * fake mustn't either: Replyo dedupes on them. Ten per second since 2026, so they stay 32-bit
 * numbers, like Telegram's, for years.
 */
const idBase = () => Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 100);
const ALLOWED_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ins',
  's',
  'strike',
  'del',
  'a',
  'code',
  'pre',
  'blockquote',
  'tg-spoiler',
]);

/** Telegram rejects unknown or unbalanced tags with "can't parse entities". */
function validateHtml(text: string): string | undefined {
  const stack: string[] = [];
  const tag = /<(\/?)([a-zA-Z-]+)(?:\s[^<>]*)?>|</g;
  for (const match of text.matchAll(tag)) {
    const [whole, closing, name] = match;
    if (whole === '<' || !name || !ALLOWED_TAGS.has(name.toLowerCase())) {
      return `Unsupported start tag at byte offset ${match.index}`;
    }
    if (closing) {
      if (stack.pop() !== name.toLowerCase())
        return `Unmatched end tag at byte offset ${match.index}`;
    } else {
      stack.push(name.toLowerCase());
    }
  }
  return stack.length > 0
    ? `Can't find end tag corresponding to start tag "${stack.at(-1)}"`
    : undefined;
}

export class FakeTelegram {
  private readonly bots = new Map<number, FakeBot>();

  constructor(private readonly logger?: Logger) {}

  bot(id: number): FakeBot {
    let bot = this.bots.get(id);
    if (!bot) {
      bot = {
        id,
        pending: [],
        nextUpdateId: idBase(),
        nextMessageId: new Map(),
        calls: [],
        failures: [],
        waiters: new Set(),
        files: new Map(),
      };
      this.bots.set(id, bot);
    }
    return bot;
  }

  reset(): void {
    for (const bot of this.bots.values()) for (const wake of bot.waiters) wake();
    this.bots.clear();
  }

  /**
   * Plays the customer: adds an update, delivered by webhook or kept for getUpdates.
   * Passing an existing update_id re-delivers it, like Telegram's retries (EC-N01).
   * `copies` > 1 delivers the same update several times in one go, as when Telegram isn't
   * sure we got it, or a poller crashed before saving its offset.
   */
  injectUpdate(botId: number, partial: Record<string, unknown>, copies = 1): Update {
    const bot = this.bot(botId);
    const update: Update = {
      ...partial,
      update_id: typeof partial.update_id === 'number' ? partial.update_id : bot.nextUpdateId++,
    };
    for (let i = 0; i < copies; i += 1) bot.pending.push(update);
    if (bot.webhook) void this.deliver(bot);
    for (const wake of bot.waiters) wake();
    return update;
  }

  /** A file a customer sends: put it in an update's photo or document by its file_id. */
  addFile(botId: number, body: Buffer, name = 'file.bin'): { file_id: string; file_size: number } {
    const fileId = `fake-${randomBytes(12).toString('base64url')}`;
    const folder = name.endsWith('.jpg') ? 'photos' : 'documents';
    this.bot(botId).files.set(fileId, { path: `${folder}/${fileId}-${name}`, body });
    return { file_id: fileId, file_size: body.length };
  }

  /** A download by path, as https://api.telegram.org/file/bot<token>/<path> serves it. */
  fileAt(botId: number, path: string): Buffer | undefined {
    for (const file of this.bot(botId).files.values()) if (file.path === path) return file.body;
    return undefined;
  }

  injectFailure(botId: number, failure: Omit<InjectedFailure, 'remaining'> & { times?: number }) {
    this.bot(botId).failures.push({ ...failure, remaining: failure.times ?? 1 });
  }

  calls(botId: number, method?: string): RecordedCall[] {
    return this.bot(botId).calls.filter((call) => !method || call.method === method);
  }

  /** Pushes pending updates to the webhook, like Telegram does, retrying a few times. */
  private async deliver(bot: FakeBot): Promise<void> {
    const target = bot.webhook;
    if (!target) return;
    while (bot.pending.length > 0 && bot.webhook === target) {
      const update = bot.pending[0]!;
      let delivered = false;
      for (let attempt = 0; attempt < 3 && !delivered; attempt += 1) {
        try {
          const response = await fetch(target.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(target.secretToken
                ? { 'x-telegram-bot-api-secret-token': target.secretToken }
                : {}),
            },
            body: JSON.stringify(update),
            signal: AbortSignal.timeout(5_000),
          });
          delivered = response.ok;
          if (!delivered) {
            bot.lastWebhookError = {
              date: Math.floor(Date.now() / 1000),
              message: `Wrong response from the webhook: ${response.status}`,
            };
          }
        } catch {
          bot.lastWebhookError = {
            date: Math.floor(Date.now() / 1000),
            message: 'Connection refused',
          };
        }
        if (!delivered) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
      if (!delivered) return; // stays pending, visible in getWebhookInfo
      bot.pending.shift();
    }
  }

  private nextMessageId(bot: FakeBot, chatId: string): number {
    const id = (bot.nextMessageId.get(chatId) ?? idBase()) + 1;
    bot.nextMessageId.set(chatId, id);
    return id;
  }

  private async getUpdates(bot: FakeBot, params: Record<string, unknown>, signal: AbortSignal) {
    const offset = typeof params.offset === 'number' ? params.offset : undefined;
    if (offset !== undefined) bot.pending = bot.pending.filter((u) => u.update_id >= offset);
    if (bot.pending.length === 0) {
      const seconds = Math.min(Number(params.timeout ?? 0), 25);
      if (seconds > 0 && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            bot.waiters.delete(done);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, seconds * 1000);
          bot.waiters.add(done);
          signal.addEventListener('abort', done);
        });
      }
    }
    // Like Telegram: never an update below the offset asked for.
    return bot.pending.filter((u) => offset === undefined || u.update_id >= offset).slice(0, 100);
  }

  /** One Bot API call. Returns [http status, body]. */
  async handle(
    botId: number,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ) {
    const bot = this.bot(botId);
    const failure = bot.failures.find((f) => f.method === method && f.remaining > 0);
    if (failure) {
      failure.remaining -= 1;
      return [
        failure.errorCode,
        {
          ok: false,
          error_code: failure.errorCode,
          description: failure.description,
          ...(failure.retryAfter !== undefined
            ? { parameters: { retry_after: failure.retryAfter } }
            : {}),
        },
      ] as const;
    }
    const ok = (result: unknown) => [200, { ok: true, result }] as const;
    const bad = (code: number, description: string) =>
      [code, { ok: false, error_code: code, description }] as const;

    switch (method) {
      case 'getFile': {
        const file = bot.files.get(String(params.file_id));
        if (!file) return bad(400, 'Bad Request: invalid file_id');
        return ok({
          file_id: params.file_id,
          file_unique_id: String(params.file_id).slice(-8),
          file_size: file.body.length,
          file_path: file.path,
        });
      }
      case 'getMe':
        return ok({
          id: bot.id,
          is_bot: true,
          first_name: 'Mock Bot',
          username: `mock_${bot.id}_bot`,
          can_join_groups: false,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
        });
      case 'getUpdates':
        if (bot.webhook) {
          return bad(
            409,
            "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
          );
        }
        return ok(await this.getUpdates(bot, params, signal));
      case 'setWebhook': {
        if (typeof params.url !== 'string' || !params.url)
          return bad(400, 'Bad Request: bad webhook');
        const secretToken =
          typeof params.secret_token === 'string' ? params.secret_token : undefined;
        bot.webhook = { url: params.url, secretToken };
        bot.calls.push({ method, params: { ...params, secret_token: '[set]' }, at: Date.now() });
        void this.deliver(bot);
        return ok(true);
      }
      case 'deleteWebhook':
        bot.webhook = undefined;
        bot.calls.push({ method, params, at: Date.now() });
        return ok(true);
      case 'getWebhookInfo':
        return ok({
          url: bot.webhook?.url ?? '',
          has_custom_certificate: false,
          pending_update_count: bot.webhook ? bot.pending.length : 0,
          ...(bot.lastWebhookError
            ? {
                last_error_date: bot.lastWebhookError.date,
                last_error_message: bot.lastWebhookError.message,
              }
            : {}),
        });
      case 'sendMessage': {
        const chatId = params.chat_id;
        const text = params.text;
        if ((typeof chatId !== 'string' && typeof chatId !== 'number') || chatId === '') {
          return bad(400, 'Bad Request: chat not found');
        }
        if (typeof text !== 'string' || text.trim() === '') {
          return bad(400, 'Bad Request: message text is empty');
        }
        if (params.parse_mode === 'HTML') {
          const problem = validateHtml(text);
          if (problem) return bad(400, `Bad Request: can't parse entities: ${problem}`);
        }
        if (text.replace(/<[^>]*>/g, '').length > 4096) {
          return bad(400, 'Bad Request: message is too long');
        }
        bot.calls.push({ method, params, at: Date.now() });
        const date = Math.floor(Date.now() / 1000);
        return ok({
          message_id: this.nextMessageId(bot, String(chatId)),
          date,
          chat: { id: Number(chatId), type: 'private' },
          text,
        });
      }
      case 'answerCallbackQuery':
      case 'leaveChat':
      case 'setMyCommands':
      case 'setMyDescription':
      case 'setMyShortDescription':
      case 'sendChatAction':
        bot.calls.push({ method, params, at: Date.now() });
        return ok(true);
      default:
        this.logger?.debug({ method }, 'fake Telegram: method not implemented');
        return bad(404, 'Not Found: method not found');
    }
  }
}

function botIdFrom(req: Request, res: Response): number | undefined {
  const id = Number(req.params.botId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: 'bad bot id' });
    return undefined;
  }
  return id;
}

export function telegramFakeRouter(fake: FakeTelegram): Router {
  const router = Router();
  router.use(express.json({ limit: '1mb' }));

  // Downloads (Bot API getFile → https://api.telegram.org/file/bot<token>/<file_path>).
  router.get('/telegram/file/:botSegment/*path', (req, res) => {
    const match = BOT_SEGMENT.exec(String(req.params.botSegment));
    const path = ([] as string[]).concat(req.params.path).join('/');
    const body = match ? fake.fileAt(Number(match[1]), path) : undefined;
    if (!body) {
      res.status(404).json({ ok: false, error_code: 404, description: 'Not Found' });
      return;
    }
    res.type('application/octet-stream').send(body);
  });

  router.all('/telegram/:botSegment/:method', async (req, res) => {
    const match = BOT_SEGMENT.exec(String(req.params.botSegment));
    if (!match) {
      res.status(401).json({ ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }
    const params = (req.body ?? {}) as Record<string, unknown>;
    // In current Node, req 'close' fires once the body is read; the response's 'close'
    // is what tells us the client went away (e.g. a poller shutting down).
    const clientGone = new AbortController();
    res.on('close', () => clientGone.abort());
    const [status, body] = await fake.handle(
      Number(match[1]),
      String(req.params.method),
      params,
      clientGone.signal,
    );
    if (!res.headersSent && !res.writableEnded && !clientGone.signal.aborted) {
      res.status(status).json(body);
    }
  });

  // ---- Control API: play the customer, inspect what the bot sent, inject failures ----

  router.post('/_control/telegram/:botId/updates', (req, res) => {
    const botId = botIdFrom(req, res);
    if (botId === undefined) return;
    const copies = Math.min(10, Math.max(1, Number(req.query.copies) || 1));
    res
      .status(201)
      .json(fake.injectUpdate(botId, (req.body ?? {}) as Record<string, unknown>, copies));
  });

  router.get('/_control/telegram/:botId/calls', (req, res) => {
    const botId = botIdFrom(req, res);
    if (botId === undefined) return;
    const method = typeof req.query.method === 'string' ? req.query.method : undefined;
    res.json(fake.calls(botId, method));
  });

  router.post('/_control/telegram/:botId/files', (req, res) => {
    const botId = botIdFrom(req, res);
    if (botId === undefined) return;
    const body = (req.body ?? {}) as { content_base64?: unknown; file_name?: unknown };
    if (typeof body.content_base64 !== 'string') {
      res.status(400).json({ error: 'content_base64 is required' });
      return;
    }
    res
      .status(201)
      .json(
        fake.addFile(
          botId,
          Buffer.from(body.content_base64, 'base64'),
          typeof body.file_name === 'string' ? body.file_name : undefined,
        ),
      );
  });

  router.post('/_control/telegram/:botId/failures', (req, res) => {
    const botId = botIdFrom(req, res);
    if (botId === undefined) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    fake.injectFailure(botId, {
      method: String(body.method),
      errorCode: Number(body.error_code),
      description: typeof body.description === 'string' ? body.description : 'Injected failure',
      retryAfter: typeof body.retry_after === 'number' ? body.retry_after : undefined,
      times: typeof body.times === 'number' ? body.times : 1,
    });
    res.status(204).end();
  });

  router.post('/_control/telegram/reset', (_req, res) => {
    fake.reset();
    res.status(204).end();
  });

  return router;
}
