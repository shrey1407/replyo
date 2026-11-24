import { createHash } from 'node:crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { stripNul } from '../inbound/sanitize.js';
import type { RecordResult } from '../telegram/record.js';

const { webhookEvents } = schema;

/**
 * Save first (D-003) for WhatsApp: called after the signature check, with the raw bytes Meta
 * signed. An identical redelivery hits the unique dedupe key and is a no-op (D-005, EC-A01).
 * The key is per channel — `wa:<channel>:<SHA-256 of the body>`, like Telegram's
 * `tg:<channel>:<update_id>` — so two businesses can never collide, even on identical bodies.
 * A genuine webhook whose body isn't JSON is kept as failed, for a look, and never processed.
 */
export async function recordWhatsAppEvent(
  db: Db,
  input: { tenantId: string; channelId: string; rawBody: Buffer },
): Promise<RecordResult> {
  const { tenantId, channelId, rawBody } = input;
  const dedupKey = `wa:${channelId}:${createHash('sha256').update(rawBody).digest('hex')}`;
  let payload: unknown;
  try {
    payload = stripNul(JSON.parse(rawBody.toString('utf8')));
  } catch {
    payload = undefined;
  }

  return withTenant(db, tenantId, async (tx) => {
    const malformed = payload === undefined || typeof payload !== 'object' || payload === null;
    const [inserted] = await tx
      .insert(webhookEvents)
      .values({
        tenantId,
        channelId,
        dedupKey,
        payload: malformed ? { malformed: true } : payload,
        ...(malformed ? { status: 'failed' as const, lastError: 'body is not a JSON object' } : {}),
      })
      .onConflictDoNothing({ target: webhookEvents.dedupKey })
      .returning({ id: webhookEvents.id });
    if (malformed) return { status: 'malformed' };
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
