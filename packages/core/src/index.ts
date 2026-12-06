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
  isTestContact,
  WEB_TEST_PREFIX,
  WEB_USER_PREFIX,
  WEB_VISITOR_PREFIX,
  type VerifiedIdentity,
} from './identity.js';
export {
  composeAnswer,
  keepAllowedLinks,
  sourceLabel,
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
export {
  queueReply,
  templateOf,
  type MessageTemplate,
  type QueueReplyInput,
} from './outbound/queue.js';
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
  sitemapLocations,
  type CrawledPage,
  type CrawlLimits,
  type CrawlResult,
  type SkippedPage,
} from './knowledge/crawl.js';
export {
  gonePagesOf,
  isGoneStatus,
  pageFingerprint,
  pagePath,
  type GonePage,
} from './knowledge/pages.js';
export { findDueWebsites, startWeeklyRead, WEEKLY_READS } from './knowledge/recrawl.js';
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
  normalizeEmail as normalizeInvitationEmail,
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
  accountAnswers,
  accountState,
  closeAccountNow,
  closeDueAccounts,
  CLOSE_AFTER_DAYS,
  keepAccount,
  ownersOf,
  scheduleClosing,
  type AccountState,
  type CloseDependencies,
  type Owner,
} from './accounts/lifecycle.js';
export {
  applySubscription,
  assertRoomFor,
  BILLING_STATES,
  BillingError,
  cachedPlans,
  cancelAtCycleEnd,
  changePlan,
  currentSubscription,
  entitlementsIn,
  GRACE_DAYS,
  handleRazorpayEvent,
  limitsNow,
  listPlans,
  mayReply,
  monthStart,
  startCheckout,
  syncSubscriptions,
  usageIn,
  type AccountBilling,
  type BillingDependencies,
  type BillingErrorCode,
  type BillingState,
  type LapseReason,
  type Limits,
  type Plan,
  type SubscriptionView,
} from './billing/billing.js';
export {
  createRazorpayClient,
  createRazorpayPaymentsClient,
  PAYMENT_LINK_STATUSES,
  RAZORPAY_MAX_LINK_DAYS,
  RAZORPAY_MIN_AMOUNT_PAISE,
  RAZORPAY_MIN_LINK_MINUTES,
  RazorpayError,
  SUBSCRIPTION_STATUSES,
  verifyRazorpaySignature,
  type PaymentLinkStatus,
  type RazorpayClient,
  type RazorpayPaymentLink,
  type RazorpayPaymentsClient,
  type RazorpayRefund,
  type RazorpaySubscription,
  type SubscriptionStatus,
} from './billing/razorpay.js';
export {
  EXPORT_DATASETS,
  NOT_EXPORTED,
  writeAccountExport,
  type ExportSummary,
} from './accounts/export.js';
export {
  accountClosingMessage,
  budgetAlertMessage,
  planRepliesAlertMessage,
  accountDeletedMessage,
  accountExportedMessage,
  accountKeptMessage,
  accountPausedByReplyoMessage,
  createMemoryMailer,
  createSmtpMailer,
  dashboardLinks,
  existingAccountMessage,
  invitationEmail,
  pagesGoneMessage,
  passwordResetEmail,
  twoStepChangedMessage,
  verifyEmailMessage,
  type MailMessage,
  type Mailer,
} from './mail.js';
export {
  BotAppearance,
  deleteBot,
  getLiveBot,
  handleIsLocked,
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
export { costsByDay, type AppCosts, type BotBudget, type CostDay } from './dashboard/costs.js';
export {
  CHANNEL_TYPES,
  costliestChats,
  costRows,
  costsCsv,
  currentWaRates,
  INSIGHT_DEFINITIONS,
  insightsCsv,
  insightsFor,
  type ChannelType as InsightsChannel,
  type Insights,
  type InsightsQuery,
} from './insights/insights.js';
export { costsSql, factsSql, rollupAccount, rollupAll } from './insights/rollups.js';
export { ALERT_THRESHOLDS, runUsageAlerts, usageAlertsFor } from './insights/alerts.js';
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

// ---- Phase 5: skills (tools, plugins, orders, tickets, handoffs, leads) ----
export {
  addDays,
  DAYS,
  dayOf,
  describeSpans,
  hoursReport,
  isTimeZone,
  OpeningHours,
  openMinutesSince,
  openState,
  parseWeeklyHours,
  planFor,
  wallClock,
  type Day,
  type OpenState,
} from './skills/hours.js';
export {
  getSkillSettings,
  setAlertEmail,
  setOpeningHours,
  type SkillSettings,
} from './skills/settings.js';
export {
  listTickets,
  openTicket,
  TICKET_LIMITS,
  ticketLabel,
  type OpenTicketInput,
  type OpenTicketResult,
  type Ticket,
} from './skills/tickets.js';
export {
  defineCoreTool,
  noEffects,
  type BookingNotice,
  type CoreTool,
  type CoreToolContext,
  type ToolChat,
  type ToolServices,
  type TurnEffects,
} from './skills/tool.js';
export {
  createToolbox,
  PluginError,
  TOOL_LIMITS,
  type Toolbox,
  type ToolboxOptions,
  type ToolOutcome,
  type ToolRun,
  type ToolSession,
  type ToolTurn,
} from './skills/toolbox.js';
export { BUILT_IN_TOOLS } from './skills/tools/index.js';
export { ANSWER_BUDGET_MS, TOOL_ROUNDS } from './ai/answer.js';
export {
  DEMO_ALERT_EMAIL,
  DEMO_HOURS,
  DEMO_ORDERS_CSV,
  DEMO_PRODUCTS_CSV,
  seedDemoSkills,
} from './skills/demo.js';
export { isCallablePhone, normalizeEmail, normalizePhone } from './skills/contact-details.js';
export {
  CsvError,
  decodeSpreadsheet,
  formatRupees,
  parsePricePaise,
  parseSheetDate,
  readCsvTable,
} from './skills/csv-table.js';
export {
  belongsTo,
  emailHash,
  orderNumberKeys,
  orderView,
  ORDER_STATES,
  OrderSourceAuthError,
  phoneHash,
  sameOrderNumber,
  stateFromText,
  type OrderNumber,
  type OrderRecord,
  type OrderSource,
  type OrderState,
  type PaymentState,
} from './skills/orders/model.js';
export {
  connectOrderSource,
  disconnectOrderSource,
  openOrderSource,
  OrderConnectError,
  orderSecretContext,
  orderSourceStatus,
  type ConnectedOrderSource,
  type ConnectOrderSourceInput,
  type OrderConnectErrorCode,
  type OrderSourceStatus,
} from './skills/orders/connector.js';
export {
  importOrderCsv,
  ORDER_CSV_LIMITS,
  parseOrderCsv,
  type OrderImportResult,
} from './skills/orders/csv.js';
export {
  ownApiOrderSource,
  OwnApiError,
  SIGNATURE_HEADER,
  signOrderRequest,
  TIMESTAMP_HEADER,
} from './skills/orders/own-api.js';
export {
  SHOP_DOMAIN,
  SHOPIFY_API_VERSION,
  SHOPIFY_QUERIES,
  shopifyOrderSource,
  type ShopifyCredentials,
} from './skills/orders/shopify.js';
export { RECENT_ORDER_DAYS, SHARED_PHONE_DAYS } from './skills/orders/tools.js';
export {
  importProductCsv,
  listProducts,
  parseProductCsv,
  PRODUCT_CSV_LIMITS,
  searchProducts,
  type ProductImportResult,
  type ProductMatch,
} from './skills/products.js';
export { recordSharedPhone } from './skills/share-phone.js';
export {
  askedThreeTimes,
  handoffMessage,
  listOpenHandoffs,
  sameQuestion,
  startHandoff,
  toolsKeepFailing,
  unsureLastTime,
  type HandoffReason,
  type StartHandoffInput,
} from './skills/handoff.js';
export {
  HANDOFF_ALERT_MINUTES,
  runSkillsHousekeeping,
  SUMMARY_OUTPUT,
  type HousekeepingDependencies,
  type HousekeepingOptions,
  type AlertMailer,
} from './skills/housekeeping.js';
export {
  captureLead,
  contactDetailsIn,
  csvCell,
  leadsCsv,
  listLeads,
  recordLeadAsk,
  type CaptureResult,
  type CaptureStep,
  type Lead,
  type LeadRow,
} from './skills/leads.js';
export type { PromptMessage } from './ai/prompt.js';

// ---- Bookings (docs/BOOKINGS.md, milestone 1) ----
export {
  freeSlots,
  freeSlotsByResource,
  keepsBusy,
  partOfDay,
  withinHours,
  type AvailabilityInput,
  type BusyBooking,
  type ResourceSlot,
  type Slot,
  type SlotResource,
  type SlotService,
  type TimeOfDay,
} from './bookings/availability.js';
export {
  clockLine,
  dayLabel,
  instantOf,
  localTime,
  momentText,
  timeRange,
  whenText,
  zonedClock,
} from './bookings/time.js';
export {
  newReference,
  normalizeReference,
  REFERENCE_ALPHABET,
  REFERENCE_PATTERN,
} from './bookings/references.js';
export { BOOKING_ERROR_STATUS, BookingError, type BookingErrorCode } from './bookings/errors.js';
export {
  bookingView,
  type BookingView,
  type ResourceView,
  type ServiceView,
} from './bookings/views.js';
export {
  archiveResource,
  archiveService,
  BOOKING_SETUP_LIMITS,
  bookingRules,
  BookingSettingsInput,
  createResource,
  createService,
  DEFAULT_BOOKING_RULES,
  getBookingSetup,
  ResourceChange,
  ResourceInput,
  saveBookingSettings,
  ServiceChange,
  ServiceInput,
  updateResource,
  updateService,
  type BookingRules,
  type BookingSettingsView,
} from './bookings/setup.js';
export {
  approveBooking,
  BlockInput,
  bookingDayRange,
  bookingToday,
  cancelByCustomer,
  cancelByTeam,
  changeDeadline,
  clearOldOffers,
  confirmHold,
  createBlock,
  createTeamBooking,
  declineBooking,
  declineUnhandled,
  expireHold,
  holdSlot,
  listBookings,
  markBookingStatus,
  moveBooking,
  myBookings,
  TeamBookingInput,
  teamSlots,
  type ConfirmResult,
  type CustomerCancelResult,
  type HoldInput,
  type HoldResult,
  type MoveResult,
  type TeamChange,
} from './bookings/bookings.js';
export { LABEL_MINUTES, offeredSlot, offerSlots } from './bookings/offers.js';
export {
  bookingFacts,
  bookingTexts,
  tellCustomer,
  type CustomerNotice,
} from './bookings/notices.js';
export {
  BOOKING_TOOLS,
  cancelMyBookingTool,
  confirmBookingTool,
  findBookingSlotsTool,
  holdBookingSlotTool,
  listMyBookingsTool,
  moveMyBookingTool,
} from './bookings/chat.js';
export {
  sweepBookings,
  type BookingSweepDependencies,
  type BookingSweepResult,
} from './bookings/sweep.js';
// Bookings milestone 2: the advance, through the business's own Razorpay (§11–§14).
export {
  AdvanceInput,
  advancePaise,
  advanceProblem,
  NO_ADVANCE,
  type Advance,
  type AdvanceKind,
} from './bookings/advance.js';
export {
  connectPaymentAccount,
  disconnectPaymentAccount,
  maskKeyId,
  openPaymentAccount,
  PAYMENT_ACCOUNT_ERROR_STATUS,
  PaymentAccountError,
  PaymentAccountInput,
  paymentAccountView,
  paymentsReady,
  paymentSecretContext,
  paymentWebhookUrl,
  type PaymentAccountErrorCode,
  type PaymentAccountView,
  type PaymentServices,
} from './bookings/payment-account.js';
export {
  paymentHoldMinutes,
  paymentServicesOf,
  paymentStatusOf,
  REFUND_RETRY_MINUTES,
  runRefund,
  settlePaymentWork,
  type PaymentWork,
  type RefundOutcome,
} from './bookings/payment-links.js';
export {
  applyPaymentLink,
  checkPaymentLink,
  handleBookingPaymentWebhook,
  paymentsOf,
  sweepBookingPayments,
  type PaymentCheck,
  type PaymentSweepDependencies,
  type PaymentSweepResult,
} from './bookings/payments.js';
export { getBooking, refundBooking, refundDeadline, serviceAdvance } from './bookings/bookings.js';
export { tellAboutPayment, type PaymentNotice } from './bookings/notices.js';

// ---- Bookings, milestone 3: reminders, WhatsApp templates, reports (§15–§16) ----
export {
  alertWaitingApproval,
  APPROVAL_WAIT_MINUTES,
  dueReminder,
  remindBooking,
  reminderDeliveries,
  reminderTime,
  REMINDER_MIN_LEAD_MS,
  runBookingReminders,
  type BookingRemindersDependencies,
  type BookingRemindersResult,
  type ReminderKind,
  type ReminderResult,
  type ReminderRules,
  type ReminderState,
} from './bookings/reminders.js';
export {
  BookingTemplatesInput,
  getBookingTemplates,
  saveBookingTemplates,
  templateFor,
  templateMessage,
  type BookingTemplatesView,
  type TemplateGuide,
  type TemplatePurpose,
  type TemplateSetting,
} from './bookings/templates.js';
export { reachOf, type Reach } from './bookings/notices.js';
export type { ReminderView } from './bookings/views.js';
export {
  occupancy,
  type HourOccupancy,
  type Occupancy,
  type OccupancyInput,
  type TimeRange,
} from './bookings/occupancy.js';
export {
  BOOKING_INSIGHT_DEFINITIONS,
  bookingsCsv,
  bookingsReport,
  type BookingsReport,
  type BookingsReportQuery,
  type ResourceReport,
} from './insights/bookings.js';

// ---- The team inbox (Phase 5's screens on Phase 4's dashboard) ----
export {
  addNote,
  AGENT_REPLY_MAX,
  assignConversation,
  claimConversation,
  conversationWork,
  handBackToAi,
  inboxCounts,
  InboxError,
  listInbox,
  NOTE_MAX,
  replyAsAgent,
  replyRule,
  resolveConversation,
  retryFailedMessage,
  WHATSAPP_WINDOW_MS,
  type ConversationNote,
  type InboxActor,
  type InboxErrorCode,
  type InboxFilter,
  type InboxItem,
} from './inbox/inbox.js';
export {
  createSavedReply,
  deleteSavedReply,
  listSavedReplies,
  SAVED_REPLY_LIMITS,
  SavedReplyChange,
  SavedReplyInput,
  SHORTCUT_PATTERN,
  updateSavedReply,
  type SavedReply,
} from './inbox/saved-replies.js';
export { draftReply, type AiDraft, type AiDraftDependencies } from './inbox/ai-draft.js';
export { changeRatio, EDIT_COMPARE_MAX } from './inbox/draft-edits.js';
export {
  fetchMessageMedia,
  MEDIA_MAX_BYTES,
  MediaError,
  mediaInfo,
  safeFileName,
  type MediaDependencies,
  type MediaErrorCode,
  type MediaFile,
} from './inbox/media.js';
export { onboardingSteps, type OnboardingSteps } from './dashboard/onboarding.js';
