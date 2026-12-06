import type { Keyring } from '@replyo/crypto';
import type { Db } from '@replyo/db';
import type { ToolContext, ToolDefinition } from '@replyo/plugin-api';
import type { z } from 'zod';
import type { VerifiedIdentity } from '../identity.js';
import type { SafeFetcher } from '../knowledge/safe-fetch.js';
import type { SkillSettings } from './settings.js';

/**
 * Built-in tools implement the same interface as plugins (D-048) — a name, a description, a
 * zod input and a handler — with two extra powers plugins don't get: the database, and a say
 * in what the turn does next (TurnEffects). The model only proposes; code decides (D-049).
 */

/** What a turn's tools decided, for the turn to act on once the answer is ready. */
export interface TurnEffects {
  /** `handoff_to_human` was called: the chat goes to a person (D-017). */
  handoff?: { note: string };
  /**
   * An order tool needs proof of who the customer is first (D-036, TRACKS contract 1). The
   * turn then sends a fixed message — on Telegram with the "Share my phone number" button.
   */
  identityNeeded?: 'share_phone' | 'log_in';
  /**
   * capture_lead asked for details: the turn adds the fixed consent line (D-087) and records the
   * ask with the message that carries it, in the same transaction — so no line, no ask.
   */
  leadConsent?: { interest?: string };
  /**
   * Booking tools held, confirmed or moved bookings (docs/BOOKINGS.md §6): the turn adds code's
   * own text for each under the AI's words — the summary to say yes to, the confirmation — read
   * from the booking itself, so the AI can't get a time or a price wrong.
   */
  bookings?: BookingNotice[];
  /** Tool calls that failed (an error or the time limit) in this turn. */
  failures: number;
  /** Links tools returned: the reply may share them (ARCHITECTURE §6, step 8). */
  links: string[];
  /** The tools that ran, in order. */
  used: string[];
}

/**
 * A booking a tool held, confirmed (or sent for approval, or sent a payment link for) or moved
 * in this turn; and, with an advance (milestone 2), one the customer cancelled (code says what
 * happens to the money) or was warned about first (cancelling now keeps the advance).
 */
export interface BookingNotice {
  kind: 'held' | 'confirmed' | 'moved' | 'cancelled' | 'cancel_warning';
  bookingId: string;
}

export const noEffects = (): TurnEffects => ({ failures: 0, links: [], used: [] });

/** The chat a turn answers, as the server knows it. Never anything the AI chose. */
export interface ToolChat {
  conversationId: string;
  contactId: string;
  channel: 'telegram' | 'whatsapp' | 'web';
  /** Only what a channel vouched for (core/identity.ts). */
  identity: VerifiedIdentity;
  /** When the phone was verified: a phone shared on Telegram is asked for again after 90 days. */
  phoneVerifiedAt?: Date | null;
  language: 'en' | 'hi';
}

/** What built-in tools reach beyond the database: order sources and their secrets. */
export interface ToolServices {
  /** Opens order sources' secrets (D-044). */
  keyring?: Keyring;
  /** IDENTITY_HASH_PEPPER: imported orders are matched by keyed hashes (D-083). */
  pepper?: string;
  /** For businesses' own order APIs: public addresses only (T-38). */
  fetcher?: SafeFetcher;
  /** Where Shopify stores live: https://<shop> unless a test says otherwise. */
  shopify?: { baseUrl?: (shop: string) => string; apiVersion?: string };
  /** Local development and tests only: an order API on plain http (the sample store). */
  allowHttpOrderApi?: boolean;
  /**
   * Bookings' advances (docs/BOOKINGS.md §12): where Razorpay's API is (the real one, or the
   * fake). The business's own keys come from its payment account, opened with `keyring`.
   */
  payments?: { razorpayBaseUrl: string };
}

export interface CoreToolContext extends ToolContext {
  db: Db;
  tenantId: string;
  botId: string;
  settings: SkillSettings;
  /** Absent when the owner tries a question from the command line. */
  session?: ToolChat;
  effects: TurnEffects;
  services: ToolServices;
}

export interface CoreTool<Schema extends z.ZodType = z.ZodType> extends ToolDefinition<Schema> {
  run(input: z.output<Schema>, context: CoreToolContext): Promise<unknown>;
  /** Offered only when this holds, e.g. the bot has opening hours set up. */
  available?(settings: SkillSettings): boolean;
  /** At most `perHour` calls per customer, shared by every tool with the same `group`. */
  limit?: { group: string; perHour: number };
}

export function defineCoreTool<Schema extends z.ZodType>(tool: CoreTool<Schema>): CoreTool<Schema> {
  return tool;
}
