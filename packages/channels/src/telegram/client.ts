import { readLimited } from '../read-limited.js';

/**
 * A small Telegram Bot API client (D-035).
 *
 * Every Bot API URL contains the bot token, so this client never puts a URL into an error
 * message, a log line or an error cause: errors carry the method name, Telegram's error
 * code and description, and nothing else.
 */

export interface BotUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface WebhookInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
}

export interface SentMessage {
  message_id: number;
  date: number;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

/**
 * The keyboard under the typing field (Phase 5): one "Share my phone number" button that sends
 * the account's own number (request_contact, D-036), or the instruction to remove it.
 */
export type ReplyKeyboard = { requestPhone: string } | { remove: true };

export interface SendMessageParams {
  chatId: string;
  text: string;
  parseMode?: 'HTML';
  threadId?: number;
  buttons?: InlineButton[][];
  /** Ignored when there are inline buttons: a message carries one keyboard. */
  replyKeyboard?: ReplyKeyboard;
}

export interface TelegramApi {
  getMe(): Promise<BotUser>;
  getUpdates(
    params: { offset?: number; timeoutSeconds: number; allowedUpdates: readonly string[] },
    signal?: AbortSignal,
  ): Promise<unknown[]>;
  setWebhook(params: {
    url: string;
    secretToken: string;
    allowedUpdates: readonly string[];
    maxConnections: number;
  }): Promise<void>;
  deleteWebhook(): Promise<void>;
  getWebhookInfo(): Promise<WebhookInfo>;
  sendMessage(params: SendMessageParams): Promise<SentMessage>;
  /** Stops the button's spinner; `text` shows as a small toast (e.g. "This button has expired"). */
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  leaveChat(chatId: string): Promise<void>;
  /** "typing…" for up to 5 seconds, or until the next message (ARCHITECTURE §18.2). */
  sendChatAction(chatId: string, threadId?: number): Promise<void>;
  setMyCommands(
    commands: readonly { command: string; description: string }[],
    languageCode?: string,
  ): Promise<void>;
  setMyDescription(description: string, languageCode?: string): Promise<void>;
  setMyShortDescription(description: string, languageCode?: string): Promise<void>;
  /** A file someone sent, by its file_id: where to download it (bots can fetch up to 20 MB). */
  getFile(fileId: string): Promise<{ filePath: string; fileSize?: number }>;
  /** Downloads a file by its path; anything over `maxBytes` is refused, not truncated. */
  downloadFile(filePath: string, maxBytes: number): Promise<Buffer>;
}

/** Telegram answered with ok: false. */
export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number,
    readonly description: string,
    /** Seconds to wait, from parameters.retry_after on a 429. */
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed: ${errorCode} ${description}`);
    this.name = 'TelegramApiError';
  }
}

/** Telegram couldn't be reached, or didn't answer in time. Whether it acted is unknown. */
export class TelegramNetworkError extends Error {
  constructor(
    readonly method: string,
    readonly reason: string,
  ) {
    super(`Telegram ${method}: ${reason}`);
    this.name = 'TelegramNetworkError';
  }
}

export interface TelegramClientOptions {
  /** https://api.telegram.org, or the fake Telegram in development and tests. */
  baseUrl: string;
  token: string;
  /** Per-request limit; getUpdates adds its long-poll time on top. */
  timeoutMs?: number;
}

interface BotApiResponse {
  ok?: unknown;
  result?: unknown;
  error_code?: unknown;
  description?: unknown;
  parameters?: { retry_after?: unknown };
}

export function createTelegramClient({
  baseUrl,
  token,
  timeoutMs = 10_000,
}: TelegramClientOptions): TelegramApi {
  const root = baseUrl.replace(/\/+$/, '');

  async function call<T>(
    method: string,
    body: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let response: Response;
    try {
      response = await fetch(`${root}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      // A caller-initiated abort (shutdown) is not a network problem.
      if (options.signal?.aborted) throw options.signal.reason;
      if (timeout.aborted) throw new TelegramNetworkError(method, 'timed out');
      const code = (err as { cause?: { code?: unknown } }).cause?.code;
      throw new TelegramNetworkError(method, typeof code === 'string' ? code : 'network error');
    }

    let data: BotApiResponse;
    try {
      data = (await response.json()) as BotApiResponse;
    } catch {
      throw new TelegramApiError(method, response.status, 'response was not JSON');
    }
    if (data.ok === true) return data.result as T;
    throw new TelegramApiError(
      method,
      typeof data.error_code === 'number' ? data.error_code : response.status,
      typeof data.description === 'string' ? data.description : 'unknown error',
      typeof data.parameters?.retry_after === 'number' ? data.parameters.retry_after : undefined,
    );
  }

  return {
    getMe: () => call<BotUser>('getMe', {}),

    getUpdates: ({ offset, timeoutSeconds, allowedUpdates }, signal) =>
      call<unknown[]>(
        'getUpdates',
        { offset, timeout: timeoutSeconds, allowed_updates: allowedUpdates },
        { timeoutMs: timeoutMs + timeoutSeconds * 1000, signal },
      ),

    setWebhook: async ({ url, secretToken, allowedUpdates, maxConnections }) => {
      await call('setWebhook', {
        url,
        secret_token: secretToken,
        allowed_updates: allowedUpdates,
        max_connections: maxConnections,
      });
    },

    deleteWebhook: async () => {
      await call('deleteWebhook', {});
    },

    getWebhookInfo: () => call<WebhookInfo>('getWebhookInfo', {}),

    sendMessage: ({ chatId, text, parseMode, threadId, buttons, replyKeyboard }) =>
      call<SentMessage>('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: parseMode,
        message_thread_id: threadId,
        link_preview_options: { is_disabled: true },
        reply_markup: buttons
          ? { inline_keyboard: buttons }
          : replyKeyboard && 'remove' in replyKeyboard
            ? { remove_keyboard: true }
            : replyKeyboard
              ? {
                  keyboard: [[{ text: replyKeyboard.requestPhone, request_contact: true }]],
                  resize_keyboard: true,
                  one_time_keyboard: true,
                }
              : undefined,
      }),

    answerCallbackQuery: async (callbackQueryId, text) => {
      await call('answerCallbackQuery', { callback_query_id: callbackQueryId, text });
    },

    leaveChat: async (chatId) => {
      await call('leaveChat', { chat_id: chatId });
    },

    sendChatAction: async (chatId, threadId) => {
      await call('sendChatAction', {
        chat_id: chatId,
        action: 'typing',
        ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      });
    },

    setMyCommands: async (commands, languageCode) => {
      await call('setMyCommands', { commands, language_code: languageCode });
    },

    setMyDescription: async (description, languageCode) => {
      await call('setMyDescription', { description, language_code: languageCode });
    },

    setMyShortDescription: async (description, languageCode) => {
      await call('setMyShortDescription', {
        short_description: description,
        language_code: languageCode,
      });
    },

    getFile: async (fileId) => {
      const result = await call<{ file_path?: unknown; file_size?: unknown }>('getFile', {
        file_id: fileId,
      });
      if (typeof result.file_path !== 'string' || !result.file_path) {
        throw new TelegramApiError('getFile', 400, 'the file is not available');
      }
      return {
        filePath: result.file_path,
        ...(typeof result.file_size === 'number' ? { fileSize: result.file_size } : {}),
      };
    },

    downloadFile: async (filePath, maxBytes) => {
      const timeout = AbortSignal.timeout(timeoutMs * 3);
      const path = filePath.split('/').map(encodeURIComponent).join('/');
      let response: Response;
      try {
        response = await fetch(`${root}/file/bot${token}/${path}`, { signal: timeout });
      } catch {
        throw new TelegramNetworkError(
          'downloadFile',
          timeout.aborted ? 'timed out' : 'network error',
        );
      }
      if (!response.ok) {
        throw new TelegramApiError('downloadFile', response.status, 'the download failed');
      }
      return readLimited(
        response,
        maxBytes,
        (status) => new TelegramApiError('downloadFile', status, 'the file is too big'),
      );
    },
  };
}
