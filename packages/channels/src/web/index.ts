export { classifyWebError, WebDeliveryError, type WebDeliveryErrorKind } from './errors.js';
export { renderWebText, webTextFromHtml } from './format.js';
export type { WebLiveEvent, WebLivePublisher, WebLiveTarget } from './live.js';
export {
  CLIENT_MESSAGE_ID,
  parseWebEvent,
  WEB_MAX_INBOUND_TEXT,
  WEB_SENDER_ID,
  webDedupKey,
  webProviderMessageId,
  type WebInboundPayload,
} from './parse.js';

/** The web's limits (ARCHITECTURE §18.10): our own, since there's no provider in between. */
export const WEB_LIMITS = {
  maxTextLength: 4096,
  maxInboundTextLength: 4000,
} as const;
