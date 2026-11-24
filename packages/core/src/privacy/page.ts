import type { ChannelType } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, ne } from 'drizzle-orm';
import type pg from 'pg';
import { resolveBotHandle } from '../bots.js';

const { bots, channels, tenants } = schema;

/**
 * Every bot has its own privacy notice (D-037, EC-J14, D-077): Telegram requires one, and every
 * first-contact notice links to it. The page lives under PRIVACY_POLICY_URL, one per handle,
 * and is written from what the bot really does: its business, its channels, whether a person
 * can take over, how long chats are kept, and how to opt out or have everything deleted.
 */
export const botPrivacyUrl = (baseUrl: string, handle: string): string =>
  `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(handle)}`;

export interface PrivacyFacts {
  bot: string;
  business: string;
  description: string | null;
  /** How to reach the business ("I don't know", grievances, data requests). */
  contact: string | null;
  handoff: boolean;
  healthTopics: boolean;
  channels: ChannelType[];
  retentionMonths: number;
  updatedAt: string;
}

/** The facts for a bot's page, found by its public handle (a narrow lookup). */
export async function privacyFacts(
  pool: pg.Pool,
  db: Db,
  handle: string,
): Promise<PrivacyFacts | undefined> {
  const found = await resolveBotHandle(pool, handle);
  if (!found) return undefined;
  return withTenant(db, found.tenantId, async (tx) => {
    const [row] = await tx
      .select({ bot: bots, business: tenants.name, settings: tenants.settings })
      .from(bots)
      .innerJoin(tenants, eq(tenants.id, bots.tenantId))
      .where(eq(bots.id, found.botId));
    if (!row || row.bot.deletedAt) return undefined;
    const live = await tx
      .selectDistinct({ type: channels.type })
      .from(channels)
      .where(and(eq(channels.botId, found.botId), ne(channels.status, 'disconnected')));
    const chosen = Number((row.settings as { retentionMonths?: unknown }).retentionMonths);
    const months = Number.isInteger(chosen) && chosen > 0 ? chosen : 12;
    return {
      bot: row.bot.name,
      business: row.business,
      description: row.bot.description,
      contact: row.bot.fallbackContact,
      handoff: row.bot.skills.handoff === true,
      healthTopics: row.bot.healthTopics,
      channels: live.map((c) => c.type).sort(),
      // Health topics keep chats for 6 months at most (SECURITY.md §7.4).
      retentionMonths: row.bot.healthTopics ? Math.min(months, 6) : months,
      updatedAt: row.bot.updatedAt.toISOString(),
    };
  });
}
