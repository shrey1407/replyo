import { identityHash } from '@replyo/crypto';
import { schema, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { normalizePhone } from './contact-details.js';

const { contacts } = schema;

/**
 * "Share my phone number" on Telegram (D-036): Telegram's own button sends the number tied to
 * the account. Only a contact card whose user ID is the sender's counts: a forwarded card, or
 * someone else's, never does (EC-N24, T-29) — nor does a number typed in a message. A verified
 * phone is kept on the contact like a WhatsApp number, with a keyed hash and the time, and is
 * asked for again after 90 days (EC-N26).
 */
export async function recordSharedPhone(
  tx: TenantTx,
  contactId: string,
  card: { phone: string; isSendersOwn: boolean },
  pepper: string,
): Promise<'verified' | 'not_own'> {
  const phone = card.isSendersOwn ? normalizePhone(card.phone) : undefined;
  if (!phone) return 'not_own';
  await tx
    .update(contacts)
    .set({
      phoneE164: phone,
      phoneHash: identityHash(pepper, 'phone', phone),
      phoneVerifiedAt: new Date(),
    })
    .where(eq(contacts.id, contactId));
  return 'verified';
}
