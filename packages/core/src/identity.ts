import type { schema } from '@replyo/db';

/**
 * Who a customer provably is (D-015, D-036, D-052): only details a channel vouched for. Order
 * tools match orders against these and nothing else — never a number or an email the person
 * typed, and never anything the AI chose.
 *
 * A contract between the parallel tracks (docs/TRACKS.md): WhatsApp writes the sender's number
 * (today), Telegram's "Share my phone number" writes the phone (Phase 5), and the web's signed
 * identity token writes the user ID, plus the phone or email it carries (Phase 3).
 */
export interface VerifiedIdentity {
  phoneE164?: string;
  /** Lower-case. */
  email?: string;
  /** A logged-in web user's ID, from the owner's signed token: the contact is `user:<id>`. */
  userId?: string;
}

type ContactIdentity = Pick<
  typeof schema.contacts.$inferSelect,
  'externalId' | 'phoneE164' | 'phoneVerifiedAt' | 'email' | 'emailVerifiedAt'
>;

/** Web contacts are `user:<id>` when signed in, `visitor:<random id>` when not. */
export const WEB_USER_PREFIX = 'user:';
export const WEB_VISITOR_PREFIX = 'visitor:';
/**
 * The builder's test chat (Phase 4): `test:<dashboard user id>`, one per person per bot. It is
 * answered while the bot is still a draft, or its web chat is off, so owners can try a bot
 * before anyone else can reach it.
 */
export const WEB_TEST_PREFIX = 'test:';
export const isTestContact = (externalId: string) => externalId.startsWith(WEB_TEST_PREFIX);

export function verifiedIdentityOf(contact: ContactIdentity): VerifiedIdentity {
  const identity: VerifiedIdentity = {};
  if (contact.phoneE164 && contact.phoneVerifiedAt) identity.phoneE164 = contact.phoneE164;
  if (contact.email && contact.emailVerifiedAt) identity.email = contact.email.toLowerCase();
  if (contact.externalId.startsWith(WEB_USER_PREFIX)) {
    identity.userId = contact.externalId.slice(WEB_USER_PREFIX.length);
  }
  return identity;
}
