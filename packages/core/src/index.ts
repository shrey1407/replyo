export {
  AiTurnBusyError,
  RetryableAiError,
  runAiTurn,
  type AiSettings,
  type AiTurnDependencies,
  type AiTurnJob,
  type AiTurnResult,
  type AiTurnRun,
} from './ai/turn.js';
export { redactSensitive, REDACTED } from './ai/redact.js';
export {
  verifiedIdentityOf,
  WEB_USER_PREFIX,
  WEB_VISITOR_PREFIX,
  type VerifiedIdentity,
} from './identity.js';
export {
  composeAnswer,
  keepAllowedLinks,
  type AnswerDependencies,
  type AnswerInput,
  type AnswerOutcome,
  type AnswerSource,
  type ModelCall,
} from './ai/answer.js';
export {
  REPLY_OUTPUT,
  systemPrompt,
  UNDERSTAND_OUTPUT,
  type BotProfile,
  type ReferencePiece,
  type ReplyDecision,
  type Understanding,
} from './ai/prompt.js';
export {
  assertChannelAllowed,
  BOT_TEMPLATES,
  BotError,
  botProfile,
  createBot,
  CreateBotInput,
  getBot,
  HANDLE_PATTERN,
  listBots,
  resolveBotHandle,
  suggestHandle,
  TEMPLATE_PRESETS,
  updateBot,
  UpdateBotInput,
  type Bot,
  type BotErrorCode,
  type BotSkills,
  type BotTemplate,
} from './bots.js';
export { complianceIntent } from './compliance.js';
export { hasConsent } from './consent.js';
export {
  connectTelegramBot,
  TelegramConnectError,
  telegramTokenContext,
  type ConnectedBot,
  type ConnectTelegramOptions,
  type TelegramConnectErrorCode,
} from './telegram/connect.js';
export * as texts from './texts.js';
export { findStuckWork, type StuckWork } from './maintenance/reconcile.js';
export {
  checkTelegramWebhooks,
  type DriftCheckDependencies,
  type DriftCheckResult,
} from './telegram/drift.js';
export { recordTelegramUpdate, type RecordResult } from './telegram/record.js';
export {
  connectWhatsAppNumber,
  whatsAppAppSecretContext,
  WhatsAppConnectError,
  whatsAppTokenContext,
  type ConnectedWhatsApp,
  type ConnectWhatsAppOptions,
  type WhatsAppConnectErrorCode,
} from './whatsapp/connect.js';
export { recordWhatsAppEvent } from './whatsapp/record.js';
export { htmlToWhatsApp } from './whatsapp/render.js';
export {
  startTelegramPolling,
  type TelegramPoller,
  type TelegramPollerOptions,
} from './telegram/poller.js';
export {
  processEvent,
  type AiTurnRequest,
  type ProcessEventDependencies,
  type ProcessEventResult,
} from './inbound/process-event.js';
export { queueReply, type QueueReplyInput } from './outbound/queue.js';
export {
  RetryableSendError,
  sendOutboundMessage,
  SendPacedError,
  type Pacer,
  type SendDependencies,
  type SendOutcome,
} from './outbound/send.js';
export { chunkSections, embeddingInput, estimateTokens, type Chunk } from './knowledge/chunk.js';
export {
  crawlSite,
  DEFAULT_CRAWL_LIMITS,
  parseRobots,
  type CrawlLimits,
} from './knowledge/crawl.js';
export {
  csvToSections,
  detectFileType,
  ExtractError,
  extractFile,
  FILE_LIMITS,
  GARBLED_PDF_MESSAGE,
  looksGarbled,
  extractHtml,
  htmlToSections,
  textToSections,
  type Section,
} from './knowledge/extract.js';
export {
  INGEST_FAILED_ON_OUR_SIDE,
  INGEST_LIMITS,
  ingestSource,
  type IngestDependencies,
  type IngestLimits,
  type IngestResult,
} from './knowledge/ingest.js';
export {
  createSafeFetcher,
  FetchRefusedError,
  isPublicAddress,
  type SafeFetcher,
  type SafeFetcherConfig,
} from './knowledge/safe-fetch.js';
export {
  addFaqs,
  addFileSource,
  addTextSource,
  addWebsiteSource,
  listSources,
  removeSource,
  resyncSource,
  SOURCE_LIMITS,
  SourceError,
  type Source,
} from './knowledge/sources.js';
export {
  findStaleEmbeddings,
  keywordQuery,
  SEARCH,
  searchConfidence,
  searchKnowledge,
  type SearchHit,
  type SearchQuery,
} from './knowledge/search.js';
export {
  addDemoContent,
  DEMO_CONTENT,
  seedDemoContent,
  type DemoBot,
  type DemoContent,
} from './knowledge/demo-content.js';
export {
  answerGap,
  closeGap,
  GAP_MERGE_SIMILARITY,
  listGaps,
  recordGap,
  type KnowledgeGap,
} from './knowledge/gaps.js';
// The web chat (Phase 3, ARCHITECTURE §18.10): keys, identity, sessions and messages.
export * as webChat from './web/index.js';
// ---- Phase 4: the dashboard (accounts, roles, the builder's views) ----
export {
  AccountError,
  accountsOfUser,
  addMember,
  changeRole,
  createAccount,
  getAccountSettings,
  listMembers,
  ownerCount,
  removeMember,
  RETENTION_CHOICES,
  roleIn,
  ROLES,
  updateAccountSettings,
  type AccountErrorCode,
  type AccountSettings,
  type Member,
  type Role,
  type UserAccount,
} from './accounts/members.js';
export {
  acceptInvitation,
  createInvitation,
  findInvitation,
  INVITATION_LIFETIME_MS,
  listOpenInvitations,
  normalizeEmail,
  revokeInvitation,
  type FoundInvitation,
  type Invitation,
} from './accounts/invitations.js';
export {
  auditIn,
  listAudit,
  recordAudit,
  type AuditAction,
  type AuditDetails,
  type AuditEntry,
  type AuditView,
} from './accounts/audit.js';
export {
  createMemoryMailer,
  createSmtpMailer,
  dashboardLinks,
  invitationEmail,
  passwordResetEmail,
  type MailMessage,
  type Mailer,
} from './mail.js';
export {
  BotAppearance,
  deleteBot,
  getLiveBot,
  listBotSummaries,
  updateBotAppearance,
  type BotSummary,
} from './dashboard/bots.js';
export {
  disconnectChannel,
  disconnectChannelsIn,
  finishCleanup,
  listBotChannels,
  type ChannelView,
  type CleanupDependencies,
  type PendingCleanup,
} from './dashboard/channels.js';
export {
  getConversation,
  listConversations,
  listMessages,
  type ConversationDetail,
  type ConversationItem,
  type MessageView,
} from './dashboard/conversations.js';
export { costsByDay, type BotBudget, type CostDay } from './dashboard/costs.js';
export { listFaqs, removeFaq, type Faq } from './dashboard/faqs.js';
export { botPrivacyUrl, privacyFacts, type PrivacyFacts } from './privacy/page.js';
export {
  erasureIdentity,
  findPendingErasures,
  processErasure,
  requestContactErasure,
  requestErasureIn,
  type ErasureCounts,
  type ErasureIdentity,
} from './privacy/erasure.js';
export {
  askToErase,
  confirmErasure,
  confirmErasureByKeyword,
  ERASE_AFTER_MS,
  ERASE_CONFIRM_MS,
  honourStoredOptOut,
  takeEraseButton,
  type ChatErasureContext,
} from './privacy/chat.js';
export {
  COST_RECORD_MONTHS,
  HEALTH_TOPICS_MAX_MONTHS,
  purgeAccount,
  purgeRetention,
  RAW_EVENT_DAYS,
  type PurgeCounts,
} from './privacy/retention.js';
export { exportContact, type ContactExport } from './privacy/export.js';
