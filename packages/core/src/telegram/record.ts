import { telegram } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { stripNul } from '../inbound/sanitize.js';

const { webhookEvents } = schema;

export type RecordResult =
  | { status: 'saved' | 'duplicate'; eventId: string; needsProcessing: boolean }
  | { status: 'malformed' };

/**
 * Save first (D-003): every Telegram update — from the webhook or the poller — lands in
 * webhook_events before anything else happens. A redelivered update hits the unique dedupe
 * key and is a no-op (D-005, EC-N01). Returns whether the event still needs processing,
 * so the caller can (re-)queue it.
 */
export async function recordTelegramUpdate(
  db: Db,
  { tenantId, channelId, update }: { tenantId: string; channelId: string; update: unknown },
): Promise<RecordResult> {
  const updateId = telegram.telegramUpdateId(update);
  if (updateId === undefined) return { status: 'malformed' };
  const dedupKey = `tg:${channelId}:${updateId}`;

  return withTenant(db, tenantId, async (tx) => {
    const [inserted] = await tx
      .insert(webhookEvents)
      .values({ tenantId, channelId, dedupKey, payload: stripNul(update) })
      .onConflictDoNothing({ target: webhookEvents.dedupKey })
      .returning({ id: webhookEvents.id });
    if (inserted) return { status: 'saved', eventId: inserted.id, needsProcessing: true };

    const [existing] = await tx
      .select({ id: webhookEvents.id, status: webhookEvents.status })
      .from(webhookEvents)
      .where(eq(webhookEvents.dedupKey, dedupKey));
    if (!existing) throw new Error('dedupe conflict with an event this business cannot see');
    return {
      status: 'duplicate',
      eventId: existing.id,
      needsProcessing: existing.status === 'received',
    };
  });
}
