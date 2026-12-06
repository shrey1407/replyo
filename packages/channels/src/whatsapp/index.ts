export {
  createWhatsAppClient,
  TEMPLATE_LANGUAGE,
  TEMPLATE_NAME,
  WhatsAppApiError,
  WhatsAppNetworkError,
  type PhoneNumberInfo,
  type SendTemplateParams,
  type SendTextParams,
  type WhatsAppApi,
  type WhatsAppClientOptions,
} from './client.js';
export {
  classifyWhatsAppError,
  classifyWhatsAppErrorCode,
  WHATSAPP_RETRY_SECONDS,
} from './errors.js';
export {
  renderWhatsAppText,
  splitWhatsAppText,
  templateParameter,
  toWhatsAppText,
} from './format.js';
export {
  BSUID_PATTERN,
  parseWhatsAppWebhook,
  whatsAppDedupKey,
  type WhatsAppAccountErrors,
  type WhatsAppDeliveryStatus,
  type WhatsAppEvent,
  type WhatsAppPricing,
  type WhatsAppStatusUpdate,
  type WhatsAppWebhookError,
  type WhatsAppWebhookItem,
} from './parse.js';
export { answerVerifyChallenge, verifyWhatsAppSignature } from './verify.js';

/**
 * The Graph API version to pin (META_GRAPH_API_VERSION, EC-H08): v27.0, released 4 Nov 2026,
 * no end date yet. Checked 24 Nov 2026: https://developers.facebook.com/docs/graph-api/changelog
 */
export const WHATSAPP_GRAPH_API_VERSION = 'v27.0';

/** WhatsApp's limits that matter to us (ARCHITECTURE §18.2), checked 24 Nov 2026. */
export const WHATSAPP_LIMITS = {
  maxTextLength: 4096,
  /** Ours: each message is a billable delivery once the monthly free tier is used (D-021). */
  maxMessagesPerReply: 2,
  /** Meta's webhook payloads can reach 3 MB, so a 1 MB body limit would drop real deliveries. */
  webhookMaxBodyBytes: 3 * 1024 * 1024,
  /** Meta retries a webhook that didn't get a 200 for up to 7 days. */
  webhookRetryDays: 7,
  /** Per business number, by default; Meta upgrades busy numbers to 1,000. */
  defaultMessagesPerSecond: 80,
  /** Pair rate limit: 1 message per 6 s to one customer, with short bursts allowed. */
  sameCustomerIntervalSeconds: 6,
  /** The typing indicator disappears when we reply, or after this long. */
  typingIndicatorSeconds: 25,
  /** Mark-as-read only works on messages received in the last 30 days. */
  markReadMaxAgeDays: 30,
} as const;
