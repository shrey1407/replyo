import { identityHash } from '@replyo/crypto';
import { schema, type TenantTx } from '@replyo/db';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { normalizePhone } from './contact-details.js';

const { channels, contacts } = schema;

/**
 * "Share my phone number" on Telegram (D-036): Telegram's own button sends the number tied to
 * the account. Only a contact card whose user ID is the sender's counts: a forwarded card, or
 * someone else's, never does (EC-N24, T-29) — nor does a number typed in a message. A verified
 * phone is kept on the contact like a WhatsApp number, with a keyed hash and the time, and is
 * asked for again after 90 days (EC-N26). A number belongs to one Telegram account at a time, so
 * verifying it here takes it off any other Telegram account's contact in the account (a
 * recycled number, T-24) — not off the same person's chats with the account's other bots.
 */
export async function recordSharedPhone(
  tx: TenantTx,
  contact: { id: string; externalId: string },
  card: { phone: string; isSendersOwn: boolean },
  pepper: string,
): Promise<'verified' | 'not_own'> {
  // Telegram sends the full international number without its "+" (e.g. 6591234567 is
  // Singapore's +65 9123 4567): read as Indian, a 10-digit one would get the wrong country.
  const raw = card.phone.trim();
  const phone = card.isSendersOwn
    ? normalizePhone(raw.startsWith('+') ? raw : `+${raw}`)
    : undefined;
  if (!phone) return 'not_own';
  await tx
    .update(contacts)
    .set({ phoneE164: null, phoneHash: null, phoneVerifiedAt: null })
    .where(
      and(
        eq(contacts.phoneE164, phone),
        ne(contacts.id, contact.id),
        // A Telegram user's ID is the same on every bot: that's the same person.
        ne(contacts.externalId, contact.externalId),
        inArray(
          contacts.channelId,
          tx.select({ id: channels.id }).from(channels).where(eq(channels.type, 'telegram')),
        ),
      ),
    );
  await tx
    .update(contacts)
    .set({
      phoneE164: phone,
      phoneHash: identityHash(pepper, 'phone', phone),
      phoneVerifiedAt: new Date(),
    })
    .where(eq(contacts.id, contact.id));
  return 'verified';
}
