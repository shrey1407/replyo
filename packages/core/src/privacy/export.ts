import { telegram } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { asc, eq, inArray } from 'drizzle-orm';
import { WEB_VISITOR_PREFIX } from '../identity.js';

const {
  bots,
  channels,
  contacts,
  conversationNotes,
  conversations,
  leads,
  messages,
  supportTickets,
  tenants,
} = schema;

/**
 * "What data do you have about me?" (EC-J09, DPDP's right to a summary): everything Replyo holds
 * about one person in one account, as a JSON file an admin can share with them — their chats,
 * what they left as a lead, the problems they raised as tickets, and the team's notes on their
 * chats (the text and when, not who wrote it: that is the team member's data, not theirs). Our
 * own replies are stored as Telegram HTML; the export gives their plain text.
 */

export interface ContactExport {
  exportedAt: string;
  business: string;
  person: {
    app: string;
    /** Their ID in that app; null for a web visitor, whose ID is the key to their chat (T-62). */
    appId: string | null;
    name: string | null;
    username: string | null;
    language: string | null;
    phone: string | null;
    phoneVerified: boolean;
    email: string | null;
    emailVerified: boolean;
    firstContact: string;
    agreedToAiAt: string | null;
    optedOutAt: string | null;
    blockedTheBotAt: string | null;
  };
  conversations: {
    bot: string;
    startedAt: string;
    messages: { at: string; from: 'you' | 'business'; kind: string; text: string | null }[];
    /** What the business's team noted about the chat; never sent to the person. */
    teamNotes: { at: string; text: string }[];
  }[];
  /** What the bot asked to keep for the business to get back to them, and what they agreed to. */
  leads: {
    askedAt: string;
    status: string;
    interest: string | null;
    name: string | null;
    phone: string | null;
    email: string | null;
    agreedAt: string | null;
  }[];
  /** Problems they raised, kept as tickets for the team to follow up. */
  tickets: {
    number: number;
    openedAt: string;
    summary: string;
    category: string;
    status: string;
    closedAt: string | null;
  }[];
}

export async function exportContact(
  db: Db,
  tenantId: string,
  contactId: string,
): Promise<ContactExport | undefined> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ contact: contacts, app: channels.type })
      .from(contacts)
      .innerJoin(channels, eq(channels.id, contacts.channelId))
      .where(eq(contacts.id, contactId));
    if (!row) return undefined;
    const [account] = await tx.select({ name: tenants.name }).from(tenants);
    const chats = await tx
      .select({ id: conversations.id, createdAt: conversations.createdAt, bot: bots.name })
      .from(conversations)
      .innerJoin(bots, eq(bots.id, conversations.botId))
      .where(eq(conversations.contactId, contactId));
    const all = chats.length
      ? await tx
          .select()
          .from(messages)
          .where(
            inArray(
              messages.conversationId,
              chats.map((c) => c.id),
            ),
          )
          .orderBy(asc(messages.createdAt), asc(messages.id))
      : [];
    const notes = chats.length
      ? await tx
          .select({
            conversationId: conversationNotes.conversationId,
            text: conversationNotes.text,
            createdAt: conversationNotes.createdAt,
          })
          .from(conversationNotes)
          .where(
            inArray(
              conversationNotes.conversationId,
              chats.map((chat) => chat.id),
            ),
          )
          .orderBy(asc(conversationNotes.createdAt), asc(conversationNotes.id))
      : [];
    const theirLeads = await tx
      .select()
      .from(leads)
      .where(eq(leads.contactId, contactId))
      .orderBy(asc(leads.createdAt));
    const tickets = await tx
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.contactId, contactId))
      .orderBy(asc(supportTickets.number));
    const c = row.contact;
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      exportedAt: new Date().toISOString(),
      business: account?.name ?? '',
      person: {
        app: row.app,
        appId: c.externalId.startsWith(WEB_VISITOR_PREFIX) ? null : c.externalId,
        name: c.displayName,
        username: c.username,
        language: c.languageCode,
        phone: c.phoneE164,
        phoneVerified: c.phoneVerifiedAt !== null,
        email: c.email,
        emailVerified: c.emailVerifiedAt !== null,
        firstContact: c.createdAt.toISOString(),
        agreedToAiAt: iso(c.aiConsentAt),
        optedOutAt: iso(c.optedOutAt),
        blockedTheBotAt: iso(c.blockedAt),
      },
      conversations: chats.map((chat) => ({
        bot: chat.bot,
        startedAt: chat.createdAt.toISOString(),
        messages: all
          .filter((m) => m.conversationId === chat.id)
          .map((m) => ({
            at: m.createdAt.toISOString(),
            from: m.direction === 'inbound' ? ('you' as const) : ('business' as const),
            kind: m.kind,
            text:
              m.text === null
                ? null
                : m.direction === 'outbound' && m.payload.parse_mode === 'HTML'
                  ? telegram.stripHtml(m.text)
                  : m.text,
          })),
        teamNotes: notes
          .filter((n) => n.conversationId === chat.id)
          .map((n) => ({ at: n.createdAt.toISOString(), text: n.text })),
      })),
      leads: theirLeads.map((lead) => ({
        askedAt: lead.askedAt.toISOString(),
        status: lead.status,
        interest: lead.interest,
        name: lead.name,
        phone: lead.phoneE164,
        email: lead.email,
        agreedAt: iso(lead.consentedAt),
      })),
      tickets: tickets.map((ticket) => ({
        number: ticket.number,
        openedAt: ticket.createdAt.toISOString(),
        summary: ticket.summary,
        category: ticket.category,
        status: ticket.status,
        closedAt: iso(ticket.closedAt),
      })),
    };
  });
}
