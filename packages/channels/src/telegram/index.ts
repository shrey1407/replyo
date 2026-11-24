export {
  createTelegramClient,
  TelegramApiError,
  TelegramNetworkError,
  type BotUser,
  type InlineButton,
  type ReplyKeyboard,
  type SendMessageParams,
  type SentMessage,
  type TelegramApi,
  type TelegramClientOptions,
  type WebhookInfo,
} from './client.js';
export { classifyTelegramError } from './errors.js';
export { escapeHtml, html, stripHtml } from './format.js';
export { parseTelegramUpdate, TELEGRAM_ALLOWED_UPDATES, telegramUpdateId } from './parse.js';

/** Telegram's limits that matter to us (ARCHITECTURE §18.2). */
export const TELEGRAM_LIMITS = {
  maxTextLength: 4096,
  maxCallbackDataBytes: 64,
  webhookMaxConnections: 20,
  longPollSeconds: 25,
} as const;

/** Shape of a bot token: `<bot id>:<secret part>`. */
export const TELEGRAM_TOKEN_PATTERN = /^\d{5,16}:[A-Za-z0-9_-]{30,64}$/;
