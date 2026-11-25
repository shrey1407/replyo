import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { WEB_TEST_PREFIX } from '../identity.js';

const { bots, contacts, kbSources } = schema;

/**
 * The getting-started checklist for a new account (Phase 6): make a bot, give it content, try
 * it in the test chat, put it live. Each step is read from what the account really has, so
 * the list can never claim something that isn't true.
 */
export interface OnboardingSteps {
  madeBot: boolean;
  addedContent: boolean;
  triedTestChat: boolean;
  wentLive: boolean;
}

export async function onboardingSteps(db: Db, tenantId: string): Promise<OnboardingSteps> {
  return withTenant(db, tenantId, async (tx) => {
    // One connection inside a transaction: one query at a time.
    const has = async (query: PromiseLike<{ n: number }[]>) => ((await query)[0]?.n ?? 0) > 0;
    const n = sql<number>`count(*)::int`;
    const madeBot = await has(tx.select({ n }).from(bots).where(isNull(bots.deletedAt)));
    const addedContent = await has(
      tx.select({ n }).from(kbSources).where(eq(kbSources.status, 'ready')),
    );
    const triedTestChat = await has(
      tx
        .select({ n })
        .from(contacts)
        .where(like(contacts.externalId, `${WEB_TEST_PREFIX}%`)),
    );
    const wentLive = await has(
      tx
        .select({ n })
        .from(bots)
        .where(and(eq(bots.status, 'live'), isNull(bots.deletedAt))),
    );
    return { madeBot, addedContent, triedTestChat, wentLive };
  });
}
