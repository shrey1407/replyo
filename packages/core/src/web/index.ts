/** The web chat (ARCHITECTURE §18.10): keys, identity, sessions and messages for the chat API. */
export {
  createApiKey,
  hashApiKey,
  kindOfKey,
  listApiKeys,
  markApiKeyLeaked,
  resolveApiKey,
  revokeApiKey,
  touchApiKey,
  API_KEY_PATTERN,
  type ApiKeyInfo,
  type ApiKeyKind,
  type ResolvedApiKey,
} from './keys.js';
export {
  IDENTITY_SECRET_GRACE_MS,
  IDENTITY_SECRET_PREFIX,
  identitySecretContext,
  listIdentitySecrets,
  liveIdentitySecrets,
  rotateIdentitySecret,
  type IdentitySecretInfo,
} from './identity-secrets.js';
export {
  IDENTITY_TOKEN_LIMITS,
  signIdentityToken,
  verifyIdentityToken,
  webUserFrom,
  type IdentityTokenProblem,
  type IdentityTokenResult,
  type VerifiedWebUser,
} from './identity-token.js';
export {
  frameAncestors,
  MAX_ALLOWED_ORIGINS,
  normalizeOrigin,
  ORIGIN_PATTERN,
  originAllowed,
} from './origins.js';
export {
  ensureWebChannel,
  openWebConversation,
  resetTestChat,
  resolveWebSession,
  SESSION_TOKEN_PATTERN,
  startTestChat,
  startWebSession,
  TEST_CHAT_TTL_MS,
  VISITOR_ID_PATTERN,
  WEB_SESSION_TTL_MS,
  WebChatError,
  webBotInfo,
  type StartedWebSession,
  type StartWebSessionInput,
  type WebBotInfo,
  type WebChatErrorCode,
  type WebIdentity,
  type WebSession,
} from './sessions.js';
export {
  CLIENT_MESSAGE_ID,
  recordWebMessage,
  toWebMessage,
  WEB_MAX_TEXT,
  WEB_PAYLOAD_FIELDS,
  webHistory,
  webMessageById,
  webReplies,
  type RecordWebMessageInput,
  type WebMessage,
  type WebSource,
} from './messages.js';
export { setWebChatEnabled, updateWebOrigins } from './settings.js';
