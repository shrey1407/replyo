import type { ChannelType } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BotError, getBot, handleLockedIn, type Bot } from '../bots.js';
import { disconnectChannelsIn, finishCleanup, type CleanupDependencies } from './channels.js';

const { apiKeys, blobs, bots, channels, identitySecrets, kbSources, knowledgeGaps, webSessions } =
  schema;

/**
 * The builder's view of bots (Phase 4), on top of the bot functions the command line uses
 * (bots.ts): how each one looks, a summary for the bot list, and deleting one.
 */

/**
 * How a bot looks in chat windows: the web kit and link page read these (Phase 3), and
 * unknown keys are ignored there.
 */
export const BotAppearance = z
  .object({
    accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'use a colour like #4f46e5'),
    avatarUrl: z
      .url({ protocol: /^https$/, error: 'use an https:// image address' })
      .max(500)
      .nullable(),
    position: z.enum(['right', 'left']),
  })
  .partial()
  .strict();
export type BotAppearance = z.infer<typeof BotAppearance>;

export async function updateBotAppearance(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
): Promise<Bot> {
  const parsed = BotAppearance.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BotError(
      'invalid_input',
      `appearance.${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`,
    );
  }
  return withTenant(db, tenantId, async (tx) => {
    const current = await getBot(tx, botId);
    if (!current || current.deletedAt) throw new BotError('not_found', 'No such bot.');
    const [bot] = await tx
      .update(bots)
      .set({ appearance: { ...current.appearance, ...parsed.data } })
      .where(eq(bots.id, botId))
      .returning();
    return bot!;
  });
}

export interface BotSummary {
  bot: Bot;
  sources: { total: number; ready: number; failed: number; reading: number };
  channels: { type: ChannelType; status: string; displayName: string }[];
}

/** The account's bots, oldest first, without deleted ones. */
export async function listBotSummaries(db: Db, tenantId: string): Promise<BotSummary[]> {
  return withTenant(db, tenantId, async (tx) => {
    const list = await tx.select().from(bots).where(isNull(bots.deletedAt)).orderBy(bots.createdAt);
    const counts = await tx
      .select({
        botId: kbSources.botId,
        total: sql<number>`count(*)::int`,
        ready: sql<number>`count(*) FILTER (WHERE ${kbSources.status} = 'ready')::int`,
        failed: sql<number>`count(*) FILTER (WHERE ${kbSources.status} = 'failed')::int`,
        reading: sql<number>`count(*) FILTER (WHERE ${kbSources.status} IN ('pending', 'processing'))::int`,
      })
      .from(kbSources)
      .groupBy(kbSources.botId);
    const live = await tx
      .select({
        botId: channels.botId,
        type: channels.type,
        status: channels.status,
        displayName: channels.displayName,
      })
      .from(channels)
      .where(ne(channels.status, 'disconnected'));
    return list.map((bot) => {
      const c = counts.find((row) => row.botId === bot.id);
      return {
        bot,
        sources: {
          total: c?.total ?? 0,
          ready: c?.ready ?? 0,
          failed: c?.failed ?? 0,
          reading: c?.reading ?? 0,
        },
        channels: live
          .filter((row) => row.botId === bot.id)
          .map(({ type, status, displayName }) => ({ type, status, displayName })),
      };
    });
  });
}

/** A bot the builder may show and change: it exists and isn't deleted. */
export async function getLiveBot(db: Db, tenantId: string, botId: string): Promise<Bot> {
  const bot = await withTenant(db, tenantId, (tx) => getBot(tx, botId));
  if (!bot || bot.deletedAt) throw new BotError('not_found', 'No such bot.');
  return bot;
}

/**
 * Whether a bot's handle is fixed for good: once people may have its link (handleLockedIn,
 * D-119). It is never given to another bot either, not even after the bot is deleted (D-074).
 * The settings page shows the handle as fixed, so nobody types a change that can't be saved.
 */
export async function handleIsLocked(db: Db, tenantId: string, botId: string): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const bot = await getBot(tx, botId);
    return bot ? handleLockedIn(tx, bot) : true;
  });
}

/**
 * Deletes a bot while people may be chatting with it (EC-Q06): its channels are disconnected,
 * its API keys revoked and its web chats closed, its content and gap list removed, and it is
 * paused so nothing more is answered. Its
 * conversations stay until retention ends; the row stays for good, hidden, keeping its handle.
 */
export async function deleteBot(
  deps: CleanupDependencies & { db: Db },
  tenantId: string,
  botId: string,
): Promise<{ disconnected: number }> {
  const pending = await withTenant(deps.db, tenantId, async (tx) => {
    const [bot] = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(eq(bots.id, botId), isNull(bots.deletedAt)))
      .for('update');
    if (!bot) throw new BotError('not_found', 'No such bot.');
    // The handle stays with the deleted bot, so links already sent never lead to someone else's
    // bot (D-074). Its words go: only the name and handle remain.
    await tx
      .update(bots)
      .set({
        deletedAt: new Date(),
        status: 'paused',
        description: null,
        instructions: null,
        tone: null,
        greeting: null,
        fallbackContact: null,
      })
      .where(eq(bots.id, botId));
    const live = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.botId, botId), ne(channels.status, 'disconnected')));
    const cleanup = await disconnectChannelsIn(
      tx,
      live.map((c) => c.id),
    );
    // The web (Phase 3): its keys stop working at once, every web chat open with it ends (a
    // link page's sessions have no key), and its identity secrets go, since nothing may sign
    // for a deleted bot.
    const now = new Date();
    await tx
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(apiKeys.botId, botId), isNull(apiKeys.revokedAt)));
    await tx
      .update(webSessions)
      .set({ revokedAt: now })
      .where(and(eq(webSessions.botId, botId), isNull(webSessions.revokedAt)));
    await tx.delete(identitySecrets).where(eq(identitySecrets.botId, botId));
    // The owner's content goes now; pieces and Q&A pairs go with their sources.
    const removed = await tx
      .delete(kbSources)
      .where(eq(kbSources.botId, botId))
      .returning({ blobId: kbSources.blobId });
    const blobIds = removed.flatMap((r) => (r.blobId ? [r.blobId] : []));
    for (const blobId of blobIds) {
      await tx
        .delete(blobs)
        .where(
          and(
            eq(blobs.id, blobId),
            sql`NOT EXISTS (SELECT 1 FROM ${kbSources} WHERE ${kbSources.blobId} = ${blobs.id})`,
          ),
        );
    }
    await tx.delete(knowledgeGaps).where(eq(knowledgeGaps.botId, botId));
    return cleanup;
  });
  await finishCleanup(deps, pending);
  return { disconnected: pending.length };
}
