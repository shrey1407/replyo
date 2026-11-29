import type { AuthService } from '@replyo/auth';
import type { DashboardConfig } from '@replyo/config';
import type {
  AiDraftDependencies,
  AiSettings,
  BillingDependencies,
  Mailer,
  SafeFetcher,
  Source,
} from '@replyo/core';
import type { Keyring } from '@replyo/crypto';
import type { Db } from '@replyo/db';
import type { LlmProvider } from '@replyo/llm';
import type { Logger } from '@replyo/observability';
import type { Request, Response } from 'express';
import type pg from 'pg';
import type { Access, Permission } from './access.js';
import type { ConfirmItsYou } from './confirm.js';
import type { Limit } from './rate-limit.js';

/** Hints for the browser (D-020): "this changed, fetch it again". IDs only, never content. */
export interface LiveEvents {
  toAccount(tenantId: string, event: LiveEventName, data: Record<string, string>): void;
  /** Ends live connections (a removed member, a signed-out or switched session). */
  disconnect(
    room: { session: string } | { user: string } | { member: [tenantId: string, userId: string] },
  ): void;
}

export type LiveEventName =
  | 'source.updated'
  | 'bot.updated'
  | 'conversation.updated'
  | 'message.updated'
  | 'gap.updated'
  // The inbox's saved replies: added, changed or deleted.
  | 'saved-reply.updated'
  // A bot's bookings or their setup changed (docs/BOOKINGS.md §7).
  | 'booking.updated';

export interface DashboardContext {
  db: Db;
  pool: pg.Pool;
  auth: AuthService;
  access: Access;
  config: DashboardConfig;
  mailer: Mailer;
  keyring: Keyring;
  /** Queues a source's reading; false when Redis is down (the reconciler catches up). */
  queueRead(source: Source): Promise<boolean>;
  /** Queues a saved reply for sending; false when Redis is down (the reconciler catches up). */
  queueSend(tenantId: string, messageId: string): Promise<boolean>;
  live: LiveEvents;
  /** Fetches public pages only (SSRF-safe): the script tag's install check. */
  fetcher: SafeFetcher;
  /** Open sign-up's bot check, asked for only after several sign-ups from one address. */
  botCheck: { siteKey: string; verify(token: string): Promise<boolean> };
  /** "Confirm it's you" before a dangerous action: the password, and a code with two-step on. */
  confirm: ConfirmItsYou;
  /** Plans and billing (D-110): Razorpay's client is null when it isn't set up here. */
  billing: BillingDependencies;
  /** The in-app assistant's AI (D-117): the same provider and model as the bots' answers. */
  llm: LlmProvider;
  /** The bots' own answer settings, as the worker has them: the inbox's AI drafts use them. */
  ai: AiSettings;
  embedding: AiDraftDependencies['embedding'];
  logger: Logger;
}

export interface RouteSpec {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  /**
   * public: nobody is signed in yet (sign-in, invitations, privacy pages).
   * session: signed in, whatever the account. A permission: a member of the session's account
   * whose role allows it (ROLE_PERMISSIONS).
   */
  access: 'public' | 'session' | Permission;
  /** How the body is read — after the access checks, so strangers' bodies are never parsed. */
  body?: 'json' | 'large-json' | 'file';
  /** An extra limit on top of the per-user one (sign-in, reset emails, invitations). */
  limit?: { bucket: string; by: 'ip' | 'user'; rule: Limit };
  handler(req: Request, res: Response): Promise<void>;
}
