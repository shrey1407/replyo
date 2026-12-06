/** What the dashboard API sends back (apps/api/src/dashboard). Fields it doesn't know are ignored. */

export type Role = 'owner' | 'admin' | 'agent';
export type Template = 'qa' | 'support' | 'leads' | 'custom';
export type ChannelType = 'telegram' | 'whatsapp' | 'web';

export interface Me {
  /** twoStep: two-step sign-in is on (D-107). */
  user: { id: string; name: string; email: string; twoStep: boolean };
  accounts: { id: string; name: string; role: Role }[];
  account: {
    id: string;
    name: string;
    role: Role;
    permissions: string[];
    /** suspended: paused by Replyo (D-109). */
    status: 'active' | 'suspended';
    /** Set while the account waits to be deleted (D-108). */
    closesAt: string | null;
    /** Where the plan stands (D-111), for the banners. */
    billing: {
      state: string;
      lapsed: string | null;
      planName: string;
      trialEndsAt: string;
      graceUntil: string | null;
    } | null;
  } | null;
  csrfToken: string;
}

export interface Skills {
  handoff?: boolean;
  tickets?: boolean;
  orders?: boolean;
  leads?: boolean;
  /** Takes bookings in the chat: set by the Bookings tab's switch (docs/BOOKINGS.md §7). */
  bookings?: boolean;
}

export interface Appearance {
  accentColor?: string;
  avatarUrl?: string | null;
  position?: 'left' | 'right';
}

export interface Bot {
  id: string;
  name: string;
  handle: string;
  template: Template;
  description: string | null;
  instructions: string | null;
  tone: string | null;
  language: 'auto' | 'en' | 'hi';
  greeting: string | null;
  fallbackContact: string | null;
  grounded: boolean;
  skills: Skills;
  healthTopics: boolean;
  appearance: Appearance;
  dailyBudgetMicroUsd: number;
  status: 'draft' | 'live' | 'paused';
  privacyUrl: string;
  /** One bot's own replies say whether people may have its link, so its handle is fixed (D-119). */
  handleLocked?: boolean;
}

export interface BotSummary extends Bot {
  sources: { total: number; ready: number; failed: number; reading: number };
  channels: { type: ChannelType; status: string; displayName: string }[];
}

export interface Source {
  id: string;
  kind: 'text' | 'faq' | 'file' | 'website';
  title: string;
  status: 'pending' | 'processing' | 'ready' | 'failed';
  error: string | null;
  url: string | null;
  fileName: string | null;
  stats: { chunks?: number; pages?: number; unreadablePages?: number };
  lastSyncedAt: string | null;
  createdAt: string;
  /** Websites: read again every week by themselves. */
  checkedWeekly?: boolean;
  /** Websites: pages that had been read and now answer "not found" (a few, newest first). */
  gonePages?: {
    count: number;
    pages: { url: string; goneAt: string; httpStatus: number | null }[];
  };
}

export interface Faq {
  id: string;
  question: string;
  answer: string;
}

export interface Gap {
  id: string;
  question: string;
  searchQuery: string;
  timesAsked: number;
  lastAskedAt: string;
}

export interface Channel {
  id: string;
  type: ChannelType;
  status: 'active' | 'paused' | 'error' | 'disconnected';
  displayName: string;
  connectedAt: string | null;
  transport: 'webhook' | 'polling' | null;
  lastError: string | null;
}

export interface ConversationItem {
  id: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  mode: 'ai' | 'human';
  status: 'open' | 'resolved';
  lastMessageAt: string;
  contact: {
    id: string;
    displayName: string | null;
    username: string | null;
    optedOut: boolean;
    blocked: boolean;
  };
  lastMessage: { text: string | null; direction: 'inbound' | 'outbound'; kind: string } | null;
}

export interface ConversationDetail {
  id: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  channelStatus: string;
  mode: 'ai' | 'human';
  status: 'open' | 'resolved';
  createdAt: string;
  contact: {
    id: string;
    displayName: string | null;
    username: string | null;
    languageCode: string | null;
    phone: string | null;
    phoneVerified: boolean;
    email: string | null;
    optedOutAt: string | null;
    blockedAt: string | null;
    aiConsentAt: string | null;
    firstSeenAt: string;
  };
}

export interface Message {
  id: string;
  direction: 'inbound' | 'outbound';
  author: 'customer' | 'ai' | 'agent' | 'system';
  purpose: 'conversation' | 'notice' | 'compliance' | 'command';
  kind: string;
  text: string | null;
  status: string;
  errorCode: string | null;
  sources: { title: string; url?: string; page?: number }[];
  forwarded: boolean;
  /** Who from the team wrote it. */
  agentName: string | null;
  /** A photo or file they sent, fetched from the app when shown (D-105). */
  media: { picture: boolean; fileName?: string; size?: number } | null;
  editedAt: string | null;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Costs {
  timezone: string;
  days: {
    day: string;
    botId: string | null;
    conversationMicroUsd: number;
    contentMicroUsd: number;
    calls: number;
    replies: number;
    unpricedCalls: number;
  }[];
  budgets: {
    botId: string;
    name: string;
    dailyBudgetMicroUsd: number;
    usedTodayMicroUsd: number;
  }[];
  /** Phase 6 (D-113): per app, the AI and WhatsApp's charges as Meta reported them. */
  byApp: {
    channelType: string;
    aiMicroUsd: number;
    aiReplies: number;
    waMessages: number;
    waCharged: number;
    waFreeTier: number;
    waFreeOther: number;
    waInr: number;
    waUnrated: number;
  }[];
  waRates: { category: string; inrPerMessage: number; effectiveFrom: string; source: string }[];
}

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: Role;
  since: string;
}

export interface Team {
  members: Member[];
  invitations: { id: string; email: string; role: Role; expiresAt: string; createdAt: string }[];
}

export interface AccountSettings {
  id: string;
  name: string;
  timezone: string;
  retentionMonths: number;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor: { userId: string; name: string } | null;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  at: string;
}

/** A bot on the web (Phase 4's publish screen, on Phase 3's kit). */
export interface ApiKey {
  id: string;
  kind: 'publishable' | 'secret';
  name: string | null;
  /** `pk_…x7Qa` */
  label: string;
  /** Publishable keys only: they're public. */
  publishableKey: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  leakedAt: string | null;
}

export interface IdentitySecret {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string | null;
  current: boolean;
}

export interface WebView {
  enabled: boolean;
  allowedOrigins: string[];
  apiUrl: string;
  bubbleUrl: string;
  linkUrl: string;
  qrUrl: string;
  qrSvg: string;
  live: boolean;
  keys: ApiKey[];
  identitySecrets: IdentitySecret[];
}

export type InstallCheck =
  | { status: 'installed' | 'not_allowed' | 'wrong_key' | 'missing'; origin: string }
  | { status: 'unreachable'; reason: string };

/** The team inbox (Phase 5's screens). */
export type InboxFilter = 'waiting' | 'mine' | 'open' | 'done';

export type HandoffReason =
  'asked' | 'ai' | 'unsure' | 'repeated' | 'angry' | 'tool_failing' | 'budget' | 'taken_over';

export interface InboxItem {
  conversationId: string;
  handoffId: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  contactName: string | null;
  reason: HandoffReason;
  summary: string | null;
  waitingSince: string;
  claimedBy: { id: string; name: string } | null;
  endedAt: string | null;
  lastMessage: { text: string | null; author: string; at: string } | null;
}

export interface ConversationWork {
  mode: 'ai' | 'human';
  status: 'open' | 'resolved';
  handoff: {
    id: string;
    reason: HandoffReason;
    note: string | null;
    summary: string | null;
    createdAt: string;
    endedAt: string | null;
    claimedBy: { id: string; name: string } | null;
  } | null;
  notes: {
    id: string;
    text: string;
    author: { id: string; name: string } | null;
    createdAt: string;
  }[];
  reply: { allowed: true } | { allowed: false; code: string; message: string };
  team: { id: string; name: string }[];
}

/** One of the account's saved replies: typed into the reply box as "/" and its shortcut. */
export interface SavedReply {
  id: string;
  shortcut: string;
  body: string;
  updatedBy: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

/** A reply the AI wrote for the person to check and send (never sent by itself). */
export interface AiDraft {
  /** Sent back with the reply, which keeps how much of the draft was changed. */
  id: string;
  text: string;
  sources: { title: string; url?: string; page?: number }[];
  notSure: boolean;
}

export interface Lead {
  id: string;
  botId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  interest: string | null;
  channel: string;
  consentVersion: number;
  consentedAt: string;
}

/* ─────────── Bookings (docs/BOOKINGS.md §7): times are ISO instants, money is in paise ─────────── */

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

/** A start and an end, "HH:MM" on the business's clock. An end before its start runs past midnight. */
export type HoursInterval = [string, string];

/** Opening hours as packages/core keeps them (skills/hours.ts): a week, holidays, special days. */
export interface OpeningHours {
  timezone?: string;
  /** A missing day is closed; up to 4 intervals a day. */
  weekly: Partial<Record<Weekday, HoursInterval[]>>;
  holidays?: { date: string; name?: string }[];
  /** Different hours on one date (an empty list: closed). Wins over holidays. */
  special?: { date: string; hours: HoursInterval[]; name?: string }[];
}

/** A bot's booking rules (§2), and the time zone its times are in. */
export interface BookingSettings {
  enabled: boolean;
  windowDays: number;
  minNoticeMinutes: number;
  holdMinutes: number;
  cancelDeadlineMinutes: number;
  /** Milestone 2 (§11): cancelled at least this long before the start, the advance goes back. */
  refundDeadlineMinutes: number;
  maxActivePerCustomer: number;
  approvalRequired: boolean;
  /** Milestone 3 (§15): a reminder 24 hours before. */
  remindDayBefore: boolean;
  /** Milestone 3 (§15): a reminder this many hours before (0–12; 0: none). */
  remindHoursBefore: number;
  /** Read-only: the bot's hours' time zone (Asia/Kolkata unless set). */
  timezone: string;
}

/** What gets busy: Turf A, Court 2, Dr. Rao. */
export interface BookingResource {
  id: string;
  name: string;
  /** Its own hours; null when it uses the bot's. */
  hours: OpeningHours | null;
  /** false once archived. */
  active: boolean;
  createdAt: string;
}

/**
 * What a service asks for up front (§11): nothing, the whole price, a fixed sum, or a share of the
 * price. A free service can only ask for nothing.
 */
export interface ServiceAdvance {
  kind: 'none' | 'full' | 'fixed' | 'percent';
  /** fixed: paise, from ₹1 (100) up to the price; percent: 1–100; none and full: null. */
  value: number | null;
}

/** What a customer books: "5-a-side match · 60 min · ₹1,200". */
export interface BookingService {
  id: string;
  name: string;
  description: string | null;
  durationMinutes: number;
  /** A new start every this many minutes. */
  stepMinutes: number;
  /** Free time after each booking (cleaning, changeover). */
  bufferMinutes: number;
  pricePaise: number;
  resourceIds: string[];
  active: boolean;
  advance: ServiceAdvance;
  /**
   * Read-only: the advance worked out by the API from today's price (a percentage is rounded up
   * to whole rupees, never past the price); 0 when there is none. Shown as it is, never redone.
   */
  advancePaise: number;
}

/** The business's own Razorpay account for advances (§11): one per account, test mode only. */
export interface BookingPayments {
  connected: boolean;
  provider: 'razorpay';
  /** Masked: "rzp_test_••••7890". The secrets are never sent back. */
  keyId: string | null;
  mode: 'test';
  /** failing: Razorpay refused Replyo's calls with these keys (lastError says how). */
  status: 'ok' | 'failing' | null;
  lastError: string | null;
  /** Where Razorpay sends payment events: pasted into its webhook settings. */
  webhookUrl: string | null;
  connectedAt: string | null;
}

export interface BookingSetup {
  settings: BookingSettings;
  resources: BookingResource[];
  services: BookingService[];
  /**
   * Not in §7's contract yet: the bot's own opening hours. When the API sends them, the day
   * grid fits its rows to them and shades closed time for resources that use them.
   */
  botHours?: OpeningHours | null;
}

/**
 * held → confirmed (or pending_approval → confirmed) → completed | no_show; or cancelled, expired.
 * With an advance (§12), confirmed comes after pending_payment: the customer has a payment link,
 * and the slot is theirs until it expires.
 */
export type BookingStatus =
  | 'held'
  | 'pending_approval'
  | 'pending_payment'
  | 'confirmed'
  | 'completed'
  | 'no_show'
  | 'cancelled'
  | 'expired';

/** What happened to a booking's advance (§12); none when it has none. */
export type PaymentStatus =
  'none' | 'awaiting' | 'paid' | 'refund_pending' | 'refunded' | 'refund_failed' | 'kept';

/** One resource, one time range, one customer and a status; or a block (no customer). */
export interface Booking {
  id: string;
  /** "BK-7QX2" */
  reference: string;
  kind: 'booking' | 'block';
  status: BookingStatus;
  serviceId: string | null;
  /** Copied in when it was made: later edits to the service don't change it. */
  serviceName: string | null;
  resourceId: string;
  resourceName: string;
  startsAt: string;
  endsAt: string;
  holdExpiresAt: string | null;
  customerName: string | null;
  customerPhone: string | null;
  /** WhatsApp's sender number or a phone shared in Telegram; a typed one isn't. */
  phoneVerified: boolean;
  note: string | null;
  blockReason: string | null;
  source: 'chat' | 'dashboard';
  conversationId: string | null;
  pricePaise: number | null;
  /** Worked out when the slot was held, like the price (§11); 0: no advance. */
  advancePaise: number;
  paymentStatus: PaymentStatus;
  paidAt: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelledBy: 'customer' | 'team' | 'system' | null;
  /** false: the team approved, declined or cancelled, and the app didn't allow telling them. */
  customerNotified?: boolean;
  /** Milestone 3 (§15): the reminders dealt with so far (none yet: left out). */
  reminders?: BookingReminder[];
}

/** A reminder before a booking, dealt with: sent in their chat, or why it couldn't be. */
export interface BookingReminder {
  /** day: 24 hours before; hours: the bot's hours before. */
  kind: 'day' | 'hours';
  at: string;
  outcome: 'sent' | 'no_template' | 'not_allowed';
  /** A sent one's message as it is now (when it still exists). */
  delivery?: {
    status: 'queued' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'cancelled';
    /** Why it failed or was cancelled: the send queue's code (template_error, window_closed…). */
    error: string | null;
    /** It went as a WhatsApp template. */
    template: boolean;
  };
}

/** One WhatsApp template an account set up: its name and language in WhatsApp Manager. */
export interface WhatsAppTemplate {
  name: string;
  language: string;
}

/** GET /api/booking-templates: the account's templates for bookings, and how to make them. */
export interface BookingTemplates {
  reminder: WhatsAppTemplate | null;
  update: WhatsAppTemplate | null;
  guide: Record<
    'reminder' | 'update',
    {
      suggestedName: string;
      category: string;
      /** Its words per language, with {{1}}… where Replyo fills in. */
      body: Record<'en' | 'hi', string>;
      samples: Record<'en' | 'hi', string[]>;
    }
  >;
}

/** GET /api/insights/bookings (§16). */
export interface BookingsReport {
  timezone: string;
  days: number;
  from: string;
  to: string;
  made: { chat: number; team: number };
  cancelled: { customer: number; team: number; system: number };
  noShows: number;
  completed: number;
  notMarked: number;
  openMinutes: number;
  bookedMinutes: number;
  resources: {
    resourceId: string;
    name: string;
    botId: string;
    openMinutes: number;
    bookedMinutes: number;
    blockedMinutes: number;
    madeInChat: number;
    madeByTeam: number;
    cancelledByCustomer: number;
    cancelledByTeam: number;
    cancelledBySystem: number;
    noShows: number;
    completed: number;
    notMarked: number;
    /** Advances paid in the period, and refunds made in it (paise). */
    advanceCollectedPaise: number;
    advanceRefundedPaise: number;
  }[];
  byHour: { hour: number; openMinutes: number; bookedMinutes: number; bookings: number }[];
  /** Advances paid and refunded in the period; null when no service in view takes one. */
  advance: { collectedPaise: number; refundedPaise: number } | null;
  definitions: Record<string, string>;
}

/** A free start for "Add booking" (GET /booking-slots). */
export interface BookingSlot {
  resourceId: string;
  startsAt: string;
  endsAt: string;
}

/** The API's refusals (`{ error: code, message }`), §7 and §14. */
export type BookingErrorCode =
  | 'slot_taken'
  | 'outside_hours'
  | 'too_soon'
  | 'too_far'
  | 'too_many_bookings'
  | 'past_deadline'
  | 'has_bookings'
  | 'not_found'
  | 'invalid_input'
  // Milestone 2: advances, refunds and the payment account.
  | 'nothing_to_refund'
  | 'payments_unavailable'
  | 'razorpay_failed'
  | 'live_keys'
  | 'keys_rejected'
  | 'razorpay_unreachable'
  | 'payments_pending';
