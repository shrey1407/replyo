import type { z } from 'zod';

/**
 * Replyo's plugin interface, version 1 (D-048): how anyone running Replyo adds tools for the
 * AI without editing the core, so upgrades stay a `git pull` away.
 *
 * It is small on purpose, because it is a promise: a plugin is a name and some tools; a tool is
 * a name, a description for the AI, a zod schema for its input, the skills that switch it on,
 * and a function. The core does the rest, for every tool, built-in or not:
 * - it offers a tool only to bots whose skills switch it on (D-050);
 * - it checks the AI's arguments against the schema before `run` is called, and gives an
 *   invalid call back to the AI once (ARCHITECTURE §6, "Tools");
 * - it stops a tool after 5 seconds, and records every call (never its arguments);
 * - it decides who the customer is: `chat.customer` holds only what a channel vouched for —
 *   never something the AI chose or the person typed (D-015) — and only for tools that set
 *   `needsCustomer`.
 *
 * Changing this interface breaks people's plugins, so it is versioned: a plugin says which
 * version it was written for, and the core refuses one it doesn't support.
 */

export const PLUGIN_API_VERSION = 1 as const;

/** What a bot can do beyond answering (D-050). A tool names the skills that switch it on. */
export type Skill = 'handoff' | 'tickets' | 'orders' | 'leads' | 'bookings';

export type Channel = 'telegram' | 'whatsapp' | 'web';

/**
 * Who is chatting, as far as a channel vouched for it: the WhatsApp sender's number, the phone
 * a Telegram customer shared with Telegram's own button, or the user the owner's server signed
 * for on the web. Empty when nothing is verified yet.
 */
export interface VerifiedCustomer {
  readonly phoneE164?: string;
  /** Lower-case. */
  readonly email?: string;
  /** A logged-in web user's ID, from the owner's own system. */
  readonly userId?: string;
}

export interface ToolContext {
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /** The account the bot belongs to: keep each account's data apart. */
  readonly accountId: string;
  readonly bot: { readonly id: string; readonly name: string };
  /**
   * The chat this call belongs to. Absent when the owner tries a question from the command line
   * (`replyo ask`): there is no customer then.
   */
  readonly chat?: {
    readonly channel: Channel;
    readonly customer: VerifiedCustomer;
    /** The language to answer in, for any fixed text a tool returns. */
    readonly language: 'en' | 'hi';
  };
  readonly now: Date;
  /** Aborted when the tool runs out of time (5 seconds). Pass it on to `fetch`. */
  readonly signal: AbortSignal;
}

export interface ToolDefinition<Schema extends z.ZodType = z.ZodType> {
  /** `snake_case`, 3–40 characters, unique across Replyo's tools and every plugin's. */
  readonly name: string;
  /** For the AI: what the tool does and when to use it. At most 1,000 characters. */
  readonly description: string;
  /** The input the AI must give; checked before `run` is called. Keep it small. */
  readonly input: Schema;
  /** The skills that switch the tool on; any one is enough. Missing or empty: every bot. */
  readonly skills?: readonly Skill[];
  /**
   * Set it when the tool needs to know who the customer is (an order or loyalty lookup): only
   * then does `context.chat.customer` hold their verified phone, email or user ID. Otherwise it
   * is empty — a tool gets no personal data it didn't ask for.
   */
  readonly needsCustomer?: boolean;
  /**
   * Does the work. Return plain data, only the fields the AI needs: it reaches the AI as JSON,
   * cut at 4,000 characters. Throwing (or running out of time) tells the AI the tool is
   * unavailable right now.
   */
  run(input: z.output<Schema>, context: ToolContext): Promise<unknown>;
}

export interface ReplyoPlugin {
  /** The interface version the plugin was written for. */
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /** Shown in logs and errors, e.g. "delivery-pincode". */
  readonly name: string;
  readonly tools: readonly ToolDefinition[];
}

/** Keeps a tool's input and `run` in step, with types. */
export function defineTool<Schema extends z.ZodType>(
  tool: ToolDefinition<Schema>,
): ToolDefinition<Schema> {
  return tool;
}

export function definePlugin(plugin: ReplyoPlugin): ReplyoPlugin {
  return plugin;
}

/** Tool names: what the AI calls them by. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{2,39}$/;
