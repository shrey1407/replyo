import { telegram } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { asc, eq, inArray } from 'drizzle-orm';

const { bots, channels, contacts, conversations, messages, tenants } = schema;

/**
 * "What data do you have about me?" (EC-J09, DPDP's right to a summary): everything Replyo holds
 * about one person in one account, as a JSON file an admin can share with them. Our own replies
 * are stored as Telegram HTML; the export gives their plain text.
 */

export interface ContactExport {
  exportedAt: string;
  business: string;
  person: {
    app: string;
    appId: string;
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
    const c = row.contact;
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      exportedAt: new Date().toISOString(),
      business: account?.name ?? '',
      person: {
        app: row.app,
        appId: c.externalId,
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
      })),
    };
  });
}
