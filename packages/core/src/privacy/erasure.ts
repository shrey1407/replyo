import { identityHash } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import type pg from 'pg';
import { auditIn } from '../accounts/audit.js';
import { verifiedIdentityOf } from '../identity.js';
import { emailHash, phoneHash } from '../skills/orders/model.js';

const {
  bookings,
  channels,
  contacts,
  conversations,
  erasureRequests,
  importedOrders,
  messages,
  webhookEvents,
} = schema;

/**
 * Deleting a person's data (D-018, D-075, SECURITY.md §7.3). However the person asks — the
 * Telegram command, a WhatsApp keyword, or the business on their behalf from the dashboard —
 * it becomes one erasure request, and one job does the deleting:
 *
 * - the contact goes, and with it, by `ON DELETE CASCADE`, their conversations, messages and
 *   pending buttons — and every other track's table that hangs off a contact or conversation
 *   (contract 5 in docs/TRACKS.md: leads, tickets and the like);
 * - their raw webhook events go too: the ones where they are the sender or the chat, on
 *   Telegram, WhatsApp and the web chat;
 * - another contact of the same account with the same *verified* phone number or email is the
 *   same person, and goes too (EC-O03);
 * - what stays: the request itself, with keyed hashes and counts, the opt-out list (so a STOP
 *   is still honoured, EC-J05), and cost records, which never held text.
 *
 * A table that holds a person's data but does NOT hang off a contact or conversation needs
 * its own delete step below, with a comment (a test fails if a foreign key to contacts or
 * conversations neither cascades nor clears). Today there is one: orders a business imported
 * (Phase 5) keep only keyed hashes of the customer's phone and email, so the rows matching the
 * person's verified phone or email go. Knowledge gaps need none: they hold questions with phone
 * numbers, emails and card numbers already masked, and no link to anyone.
 *
 * Bookings (docs/BOOKINGS.md §9) do hang off the contact, but stay: the slot is the business's
 * record (a court was busy at 6 pm). Their link to the person clears with the contact (SET NULL),
 * and the name and phone on them are cleared here first.
 */

/** Unsent messages to a person are given this long to go out before their data is deleted. */
const FINAL_MESSAGE_GRACE_MS = 10 * 60_000;

type Contact = typeof contacts.$inferSelect;

export interface ErasureIdentity {
  identityHash: Buffer;
  phoneHash: Buffer | null;
}

/** Keyed hashes of who a contact is (D-018): the same pepper as the opt-out list. */
export function erasureIdentity(
  pepper: string,
  channelType: string,
  contact: Pick<Contact, 'externalId' | 'phoneE164'>,
): ErasureIdentity {
  return {
    identityHash: identityHash(pepper, channelType, contact.externalId),
    phoneHash: contact.phoneE164 ? identityHash(pepper, 'phone', contact.phoneE164) : null,
  };
}

/** Other contacts of the account who are provably the same person (EC-O03). */
async function sameVerifiedPerson(tx: TenantTx, contact: Contact): Promise<Contact[]> {
  const matches = [
    contact.phoneE164 && contact.phoneVerifiedAt
      ? and(eq(contacts.phoneE164, contact.phoneE164), isNotNull(contacts.phoneVerifiedAt))
      : undefined,
    contact.email && contact.emailVerifiedAt
      ? and(eq(contacts.email, contact.email), isNotNull(contacts.emailVerifiedAt))
      : undefined,
  ].filter((m) => m !== undefined);
  if (matches.length === 0) return [];
  const rows = await tx
    .select()
    .from(contacts)
    .where(or(...matches));
  return rows.filter((row) => row.id !== contact.id);
}

/**
 * Records a request inside the caller's transaction (the chat flow, or the dashboard). Returns
 * how many other contacts it will also erase, so the person can be told (EC-O03).
 */
export async function requestErasureIn(
  tx: TenantTx,
  input: {
    tenantId: string;
    contact: Contact;
    channelType: string;
    pepper: string;
    source: 'customer' | 'dashboard';
    requestedBy?: string | null;
    notBefore?: Date;
  },
): Promise<{ requestId: string; alsoErases: number }> {
  const identity = erasureIdentity(input.pepper, input.channelType, input.contact);
  const [request] = await tx
    .insert(erasureRequests)
    .values({
      tenantId: input.tenantId,
      contactId: input.contact.id,
      channelType: input.channelType,
      identityHash: identity.identityHash,
      phoneHash: identity.phoneHash,
      source: input.source,
      requestedBy: input.requestedBy ?? null,
      notBefore: input.notBefore ?? new Date(),
    })
    .returning({ id: erasureRequests.id });
  const others = await sameVerifiedPerson(tx, input.contact);
  return { requestId: request!.id, alsoErases: others.length };
}

/** The dashboard's "Delete data" for one contact (owner or admin, on the person's behalf). */
export async function requestContactErasure(
  db: Db,
  input: { tenantId: string; contactId: string; pepper: string; requestedBy: string },
): Promise<{ requestId: string; alsoErases: number } | undefined> {
  return withTenant(db, input.tenantId, async (tx) => {
    const [row] = await tx
      .select({ contact: contacts, channelType: channels.type })
      .from(contacts)
      .innerJoin(channels, eq(channels.id, contacts.channelId))
      .where(eq(contacts.id, input.contactId));
    if (!row) return undefined;
    const result = await requestErasureIn(tx, {
      tenantId: input.tenantId,
      contact: row.contact,
      channelType: row.channelType,
      pepper: input.pepper,
      source: 'dashboard',
      requestedBy: input.requestedBy,
    });
    await auditIn(tx, {
      tenantId: input.tenantId,
      actorUserId: input.requestedBy,
      action: 'contact.erase_requested',
      targetType: 'erasure',
      targetId: result.requestId,
    });
    return result;
  });
}

/** Requests due now, across accounts (a narrow lookup: IDs only). */
export async function findPendingErasures(
  pool: pg.Pool,
  limit = 50,
): Promise<{ tenantId: string; requestId: string }[]> {
  const { rows } = await pool.query<{ tenant_id: string; request_id: string }>(
    'SELECT tenant_id, request_id FROM pending_erasures($1)',
    [limit],
  );
  return rows.map((r) => ({ tenantId: r.tenant_id, requestId: r.request_id }));
}

export interface ErasureCounts {
  contacts: number;
  conversations: number;
  messages: number;
  events: number;
  /** Imported orders (Phase 5), matched by the person's verified phone or email. */
  orders: number;
  /** Bookings kept for the owner's records, with the person's name and phone cleared. */
  bookings: number;
}

/**
 * Carries out one request. Safe to run twice: a finished request is left alone. Says
 * `not_yet` while the person's last message is still on its way, for up to ten minutes.
 */
export async function processErasure(
  db: Db,
  job: { tenantId: string; requestId: string },
  /** The keyed-hash pepper (IDENTITY_HASH_PEPPER): without it, imported orders can't be matched. */
  options: { pepper?: string } = {},
): Promise<{ status: 'done' | 'not_yet' | 'gone'; counts?: ErasureCounts }> {
  return withTenant(db, job.tenantId, async (tx) => {
    const [request] = await tx
      .select()
      .from(erasureRequests)
      .where(eq(erasureRequests.id, job.requestId))
      .for('update');
    if (!request || request.status === 'done') return { status: 'gone' };
    if (request.notBefore.getTime() > Date.now()) return { status: 'not_yet' };

    const [contact] = request.contactId
      ? await tx.select().from(contacts).where(eq(contacts.id, request.contactId))
      : [];
    const people = contact ? [contact, ...(await sameVerifiedPerson(tx, contact))] : [];
    const ids = people.map((p) => p.id);
    const counts: ErasureCounts = {
      contacts: 0,
      conversations: 0,
      messages: 0,
      events: 0,
      orders: 0,
      bookings: 0,
    };

    if (ids.length > 0) {
      const chats = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(inArray(conversations.contactId, ids));
      const chatIds = chats.map((c) => c.id);
      if (chatIds.length > 0) {
        const [unsent] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(messages)
          .where(
            and(
              inArray(messages.conversationId, chatIds),
              inArray(messages.status, ['queued', 'sending']),
            ),
          );
        const age = Date.now() - request.requestedAt.getTime();
        if ((unsent?.n ?? 0) > 0 && age < FINAL_MESSAGE_GRACE_MS) return { status: 'not_yet' };
        const [messageCount] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(messages)
          .where(inArray(messages.conversationId, chatIds));
        counts.messages = messageCount?.n ?? 0;
        counts.conversations = chatIds.length;
      }

      // Raw webhook events (kept 14 days) where the person is the sender or the chat — never
      // just any event containing their number (someone else may have typed it). Events not
      // processed yet stay: a WhatsApp batch can hold other people's messages too, and the
      // 14-day purge takes them.
      for (const person of people) {
        const asNumber = /^\d{1,18}$/.test(person.externalId) ? person.externalId : null;
        const sender = sql`jsonb_build_object('s', ${person.externalId}::text)`;
        const removed = await tx
          .delete(webhookEvents)
          .where(
            and(
              eq(webhookEvents.channelId, person.channelId),
              ne(webhookEvents.status, 'received'),
              sql`(
                (${asNumber}::text IS NOT NULL AND (
                  jsonb_path_exists(${webhookEvents.payload}, '$.*.from.id ? (@ == $n)', jsonb_build_object('n', ${asNumber}::numeric))
                  OR jsonb_path_exists(${webhookEvents.payload}, '$.*.chat.id ? (@ == $n)', jsonb_build_object('n', ${asNumber}::numeric))))
                OR jsonb_path_exists(${webhookEvents.payload}, '$.entry[*].changes[*].value.contacts[*].wa_id ? (@ == $s)', ${sender})
                OR jsonb_path_exists(${webhookEvents.payload}, '$.entry[*].changes[*].value.messages[*].from ? (@ == $s)', ${sender})
                OR jsonb_path_exists(${webhookEvents.payload}, '$.entry[*].changes[*].value.statuses[*].recipient_id ? (@ == $s)', ${sender})
                OR jsonb_path_exists(${webhookEvents.payload}, '$.sender.externalId ? (@ == $s)', ${sender}))`,
            ),
          )
          .returning({ id: webhookEvents.id });
        counts.events += removed.length;
      }

      // Orders the business imported (Phase 5) hold no link to a contact, only keyed hashes of
      // the customer's phone and email (D-083): the ones matching a phone or email a channel
      // vouched for go. Unverified details never match, as with the order tools themselves.
      if (options.pepper) {
        const pepper = options.pepper;
        const verified = people.map((p) => verifiedIdentityOf(p));
        const phones = [...new Set(verified.flatMap((v) => (v.phoneE164 ? [v.phoneE164] : [])))];
        const emails = [...new Set(verified.flatMap((v) => (v.email ? [v.email] : [])))];
        if (phones.length > 0 || emails.length > 0) {
          const removed = await tx
            .delete(importedOrders)
            .where(
              or(
                phones.length > 0
                  ? inArray(
                      importedOrders.phoneHash,
                      phones.map((phone) => phoneHash(pepper, phone)),
                    )
                  : undefined,
                emails.length > 0
                  ? inArray(
                      importedOrders.emailHash,
                      emails.map((email) => emailHash(pepper, email)),
                    )
                  : undefined,
              ),
            )
            .returning({ id: importedOrders.id });
          counts.orders = removed.length;
        }
      }

      // Their bookings stay as they were, for the owner's records — without who they were for.
      const cleared = await tx
        .update(bookings)
        .set({ customerName: null, customerPhone: null, phoneVerified: false })
        .where(inArray(bookings.contactId, ids))
        .returning({ id: bookings.id });
      counts.bookings = cleared.length;

      // The contact, and by cascade everything that hangs off it (see the comment above).
      const deleted = await tx
        .delete(contacts)
        .where(inArray(contacts.id, ids))
        .returning({ id: contacts.id });
      counts.contacts = deleted.length;
    }
    await tx
      .update(erasureRequests)
      .set({ status: 'done', completedAt: new Date(), counts: { ...counts } })
      .where(eq(erasureRequests.id, request.id));
    // "Customer data erased on {date}" in the business's audit log (SECURITY.md §7.3).
    await auditIn(tx, {
      tenantId: job.tenantId,
      actorUserId: null,
      action: 'contact.erased',
      targetType: 'erasure',
      targetId: request.id,
      details: { source: request.source, ...counts },
    });
    return { status: 'done', counts };
  });
}
