import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import { MAX_ALLOWED_ORIGINS, normalizeOrigin } from './origins.js';
import { ensureWebChannel, WebChatError } from './sessions.js';

const { bots, channels } = schema;

/**
 * A bot's web chat settings, until the dashboard's publish screen (Phase 4): where it may run,
 * and whether it's on at all.
 */

/** Adds and removes allowed origins; returns the new list. Anything that isn't an origin is refused. */
export async function updateWebOrigins(
  db: Db,
  tenantId: string,
  botId: string,
  change: { add?: readonly string[]; remove?: readonly string[] },
): Promise<string[]> {
  const normalize = (input: string) => {
    const origin = normalizeOrigin(input);
    if (!origin) {
      throw new WebChatError(
        'invalid_origin',
        `"${input.slice(0, 100)}" isn't an origin. Use https://your-site.example (no path), or https://*.your-site.example.`,
      );
    }
    return origin;
  };
  const add = (change.add ?? []).map(normalize);
  const remove = new Set((change.remove ?? []).map(normalize));
  return withTenant(db, tenantId, async (tx) => {
    const [bot] = await tx
      .select({ allowedOrigins: bots.allowedOrigins })
      .from(bots)
      .where(eq(bots.id, botId))
      .for('update');
    if (!bot) throw new WebChatError('bot_not_found', 'No such bot.');
    const next = [...new Set([...bot.allowedOrigins, ...add])].filter((o) => !remove.has(o));
    if (next.length > MAX_ALLOWED_ORIGINS) {
      throw new WebChatError(
        'invalid_origin',
        `A bot can have up to ${MAX_ALLOWED_ORIGINS} allowed origins.`,
      );
    }
    await tx.update(bots).set({ allowedOrigins: next }).where(eq(bots.id, botId));
    return next;
  });
}

/** Switches the bot's web chat (bubble, link page, kit, API) on or off. */
export async function setWebChatEnabled(
  db: Db,
  tenantId: string,
  botId: string,
  enabled: boolean,
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const channel = await ensureWebChannel(tx, tenantId, botId);
    await tx
      .update(channels)
      .set({ status: enabled ? 'active' : 'paused' })
      .where(and(eq(channels.id, channel.id), eq(channels.type, 'web')));
  });
}
