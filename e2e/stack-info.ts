import { readFileSync } from 'node:fs';

/** What test/e2e-stack.ts made: addresses, the bots' handles and the shop bot's publishable key. */
export interface StackInfo {
  api: string;
  shop: string;
  allowedPage: string;
  blockedPage: string;
  handle: string;
  publishableKey: string;
  /** The lead-capture bot: its link page is /c/<leadHandle>, in the account `leadAccount`. */
  leadHandle: string;
  leadAccount: string;
  /** The owner emails the worker sent, as JSON (the stack's stand-in for Mailpit). */
  mailbox: string;
}

export const stack = (): StackInfo =>
  JSON.parse(readFileSync(new URL('./.stack.json', import.meta.url), 'utf8')) as StackInfo;
