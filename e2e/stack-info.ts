import { readFileSync } from 'node:fs';

/** What test/e2e-stack.ts made: addresses, the bot's handle and its publishable key. */
export interface StackInfo {
  api: string;
  shop: string;
  allowedPage: string;
  blockedPage: string;
  handle: string;
  publishableKey: string;
}

export const stack = (): StackInfo =>
  JSON.parse(readFileSync(new URL('./.stack.json', import.meta.url), 'utf8')) as StackInfo;
