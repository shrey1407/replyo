/** What the dashboard API sends back (apps/api/src/dashboard). Fields it doesn't know are ignored. */

export type Role = 'owner' | 'admin' | 'agent';
export type Template = 'qa' | 'support' | 'leads' | 'custom';
export type ChannelType = 'telegram' | 'whatsapp' | 'web';

export interface Me {
  user: { id: string; name: string; email: string };
  accounts: { id: string; name: string; role: Role }[];
  account: { id: string; name: string; role: Role; permissions: string[] } | null;
  csrfToken: string;
}

export interface Skills {
  handoff?: boolean;
  tickets?: boolean;
  orders?: boolean;
  leads?: boolean;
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
