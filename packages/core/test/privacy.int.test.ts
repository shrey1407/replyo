/**
 * A person's data rights (SECURITY.md §7.3, D-018): "delete my data" from Telegram and
 * WhatsApp, the erasure job, exports, the retention purge and each bot's privacy page.
 * Maps to EC-J04, EC-J05, EC-J07, EC-J14, EC-N34, EC-O03, EC-Q06 and T-23.
 */
import { identityHash } from '@replyo/crypto';
import { createPool } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import { testUrls } from '../../../test/support.js';
import type pg from 'pg';
import {
  exportContact,
  findPendingErasures,
  privacyFacts,
  processErasure,
  purgeAccount,
  purgeRetention,
  requestContactErasure,
} from '../src/index.js';

let h: Harness;
let shop: TestBusiness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-privacy',
  max: 2,
  onError: () => {},
});
/** Superuser, only to backdate rows: the updated_at trigger would undo it for anyone else. */
const admin = createPool(testUrls.adminInTestDb, {
  applicationName: 'test-privacy-admin',
  max: 1,
  onError: () => {},
});
async function backdateContacts(ids: string[], interval: string) {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    await client.query(
      `UPDATE contacts SET updated_at = now() - $2::interval WHERE id = ANY($1::uuid[])`,
      [ids, interval],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}
let personCounter = 820_000_000 + Math.floor(Math.random() * 1_000_000);
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Privacy Bakery');
});
afterAll(async () => {
  await h.close();
  await pool.end();
  await admin.end();
});

const sentTo = (person: { userId: number }) =>
  shop.sent().filter((s) => String(s.params.chat_id) === String(person.userId));
const lastTo = (person: { userId: number }) => sentTo(person).at(-1);

async function consented(person: { userId: number }) {
  await shop.receive(textUpdate('/start', person));
  const agree = buttonsOf(lastTo(person)).find((d) => d.startsWith('v1:consent:'))!;
  await shop.receive(buttonTap(agree, person));
}

const contactOf = async (person: { userId: number }) =>
  (
    await shop.query((tx) =>
      tx
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.externalId, String(person.userId))),
    )
  )[0];

const requests = () => shop.query((tx) => tx.select().from(schema.erasureRequests));

/** The request is due now (in real life the worker waits 30 s for the last message). */
const dueNow = (requestId: string) =>
  shop.query((tx) =>
    tx
      .update(schema.erasureRequests)
      .set({ notBefore: new Date(Date.now() - 1_000) })
      .where(eq(schema.erasureRequests.id, requestId)),
  );

describe('delete my data on Telegram (EC-J04)', () => {
  it('asks first, with Delete and Cancel on one single-use nonce; Cancel deletes nothing', async () => {
    const asha = newPerson();
    await consented(asha);
    await shop.receive(textUpdate('/delete_my_data', asha));
    const question = lastTo(asha)!;
    expect(question.text).toMatch(/can't be undone/);
    const [erase, keep] = buttonsOf(question);
    expect(erase).toMatch(/^v1:erase:[A-Za-z0-9_-]{22}$/);
    expect(keep).toBe(erase!.replace('v1:erase:', 'v1:keep:'));

    await shop.receive(buttonTap(keep!, asha));
    expect(lastTo(asha)!.text).toBe('Okay, nothing was deleted.');
    // The same nonce can't be used again, by either button (EC-N34).
    const before = sentTo(asha).length;
    await shop.receive(buttonTap(erase!, asha));
    expect(sentTo(asha).length).toBe(before);
    expect((await requests()).filter((r) => r.channelType === 'telegram')).toHaveLength(0);
    expect(await contactOf(asha)).toBeDefined();
  });

  it('ignores a forged button or someone else’s tap', async () => {
    const owner = newPerson();
    const stranger = newPerson();
    await consented(owner);
    await shop.receive(textUpdate('/delete_my_data', owner));
    const [erase] = buttonsOf(lastTo(owner));
    await shop.receive(buttonTap(erase!, stranger));
    await shop.receive(buttonTap(`v1:erase:${'A'.repeat(22)}`, owner));
    const mine = await contactOf(owner);
    const recorded = (await requests()).filter((r) => r.contactId === mine!.id);
    expect(recorded).toHaveLength(0);
  });

  it('on yes: a last message, then everything about the person is gone — keyed hashes stay', async () => {
    const ravi = newPerson();
    await consented(ravi);
    await shop.receive(textUpdate('when do you open?', ravi));
    const contact = (await contactOf(ravi))!;
    // A second person, who must not be touched.
    const meera = newPerson();
    await consented(meera);
    // Meera happens to type Ravi's number: her event must survive his erasure.
    await shop.receive(textUpdate(String(ravi.userId), meera));

    await shop.receive(textUpdate('/delete_my_data', ravi));
    await shop.receive(buttonTap(buttonsOf(lastTo(ravi))[0]!, ravi));
    expect(lastTo(ravi)!.text).toBe(
      'Your data will be deleted shortly. This is our last message about it.',
    );
    const [request] = (await requests()).filter((r) => r.contactId === contact.id);
    expect(request).toMatchObject({
      status: 'pending',
      source: 'customer',
      channelType: 'telegram',
    });
    // Only a keyed hash of who it was (D-018).
    expect(
      request!.identityHash.equals(identityHash(h.deps.pepper, 'telegram', String(ravi.userId))),
    ).toBe(true);
    expect(JSON.stringify(request)).not.toContain(String(ravi.userId));

    // Not before its time (the last message goes out first).
    expect(
      (await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id })).status,
    ).toBe('not_yet');
    await dueNow(request!.id);
    expect(await findPendingErasures(pool)).toContainEqual({
      tenantId: shop.tenantId,
      requestId: request!.id,
    });
    const result = await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id });
    expect(result.status).toBe('done');
    expect(result.counts).toMatchObject({ contacts: 1, conversations: 1 });
    expect(result.counts!.messages).toBeGreaterThan(3);
    expect(result.counts!.events).toBeGreaterThan(3);

    // EC-J07: contact, conversation, messages and raw webhook events are all gone.
    expect(await contactOf(ravi)).toBeUndefined();
    const leftovers = await shop.query(async (tx) => ({
      conversations: await tx
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.contactId, contact.id)),
      events: await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM webhook_events
         WHERE payload::text LIKE ${`%"id": ${ravi.userId}%`}`),
    }));
    expect(leftovers.conversations).toHaveLength(0);
    expect(leftovers.events.rows[0]?.n).toBe(0);
    // Meera is untouched — her raw event with his number in its text too — and the job is safe
    // to run twice.
    expect(await contactOf(meera)).toBeDefined();
    const meeras = await shop.query((tx) =>
      tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM webhook_events
         WHERE payload::text LIKE ${`%"text": "${ravi.userId}"%`}`),
    );
    expect(meeras.rows[0]?.n).toBe(1);
    expect(
      (await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id })).status,
    ).toBe('gone');
    const audit = await shop.query((tx) =>
      tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'contact.erased')),
    );
    expect(audit.some((a) => a.targetId === request!.id)).toBe(true);
  });

  it('waits for the last message to be sent before deleting', async () => {
    const tara = newPerson();
    await consented(tara);
    await shop.receive(textUpdate('/delete_my_data', tara));
    const tapped = await shop.receive(buttonTap(buttonsOf(lastTo(tara))[0]!, tara), {
      deliver: false,
    });
    const [request] = (await requests()).filter((r) => r.status === 'pending');
    await dueNow(request!.id);
    // The goodbye is still queued: wait.
    expect(
      (await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id })).status,
    ).toBe('not_yet');
    expect(tapped.sends.length).toBe(1);
  });

  it('keeps an opted-out person opted out when they write again after erasure (EC-J05)', async () => {
    const dev = newPerson();
    await consented(dev);
    await shop.receive(textUpdate('/stop', dev));
    await shop.receive(textUpdate('/delete_my_data', dev));
    await shop.receive(buttonTap(buttonsOf(lastTo(dev))[0]!, dev));
    // Sent even though they had opted out: it answers their own request.
    expect(lastTo(dev)!.text).toMatch(/deleted shortly/);
    const [request] = (await requests()).filter((r) => r.status === 'pending');
    await dueNow(request!.id);
    await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id });

    const before = sentTo(dev).length;
    await shop.receive(textUpdate('hello again', dev));
    const fresh = (await contactOf(dev))!;
    expect(fresh.optedOutAt).not.toBeNull();
    expect(sentTo(dev).length).toBe(before); // no notice, no AI: opted out
  });
});

describe('the same person on two apps (EC-O03)', () => {
  it('erases this account’s WhatsApp chat with the same verified phone, and says so', async () => {
    const neha = newPerson();
    await consented(neha);
    const phone = `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const telegramContact = (await contactOf(neha))!;
    // Neha shared her phone on Telegram (track B's button) and also chats on WhatsApp.
    const whatsappContactId = await shop.query(async (tx) => {
      await tx
        .update(schema.contacts)
        .set({ phoneE164: phone, phoneVerifiedAt: new Date() })
        .where(eq(schema.contacts.id, telegramContact.id));
      const [channel] = await tx
        .insert(schema.channels)
        .values({
          tenantId: shop.tenantId,
          botId: shop.replyoBotId,
          type: 'whatsapp',
          displayName: '+91 shop',
          status: 'disconnected',
        })
        .returning();
      const [contact] = await tx
        .insert(schema.contacts)
        .values({
          tenantId: shop.tenantId,
          channelId: channel!.id,
          externalId: phone.slice(1),
          phoneE164: phone,
          phoneVerifiedAt: new Date(),
        })
        .returning();
      return contact!.id;
    });

    await shop.receive(textUpdate('/delete_my_data', neha));
    await shop.receive(buttonTap(buttonsOf(lastTo(neha))[0]!, neha));
    expect(lastTo(neha)!.text).toMatch(/other apps with the same phone number are deleted too/);
    const [request] = (await requests()).filter((r) => r.contactId === telegramContact.id);
    expect(request!.phoneHash).not.toBeNull();
    await dueNow(request!.id);
    const result = await processErasure(h.db, { tenantId: shop.tenantId, requestId: request!.id });
    expect(result.counts?.contacts).toBe(2);
    const whatsapp = await shop.query((tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, whatsappContactId)),
    );
    expect(whatsapp).toHaveLength(0);
  });
});

describe('delete my data on WhatsApp (keywords, no buttons)', () => {
  it('asks for DELETE EVERYTHING, which counts only after being asked', async () => {
    const wa = await h.whatsappBusiness('Keyword Shop');
    const from = `9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    await wa.receive({ from, text: 'hi' });
    // Not asked yet: just a message.
    await wa.receive({ from, text: 'DELETE EVERYTHING' });
    const none = await wa.query((tx) => tx.select().from(schema.erasureRequests));
    expect(none).toHaveLength(0);

    await wa.receive({ from, text: 'Delete my data' });
    expect(wa.sent().at(-1)!.text).toMatch(/reply DELETE EVERYTHING within 30 minutes/);
    await wa.receive({ from, text: 'delete everything!' });
    expect(wa.sent().at(-1)!.text).toMatch(/deleted shortly/);
    const [request] = await wa.query((tx) => tx.select().from(schema.erasureRequests));
    expect(request).toMatchObject({ channelType: 'whatsapp', status: 'pending' });
    // WhatsApp's ID is the phone number, so the phone hash is kept too.
    expect(request!.phoneHash).not.toBeNull();
  });

  it('answers the Hindi request too', async () => {
    const wa = await h.whatsappBusiness('Hindi Shop');
    const from = `9197${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    await wa.receive({ from, text: 'मेरा डेटा हटाओ' });
    expect(wa.sent().at(-1)!.text).toMatch(/DELETE EVERYTHING/);
  });
});

describe('the dashboard’s side', () => {
  it('erases a contact on the business’s request, and exports one first', async () => {
    const kiran = newPerson();
    await consented(kiran);
    await shop.receive(textUpdate('what is the price of <b>cake</b>?', kiran));
    const contact = (await contactOf(kiran))!;

    // What the bots kept about them besides the chat: a lead, a ticket, the team's note.
    await shop.query(async (tx) => {
      const [chat] = await tx
        .select({ id: schema.conversations.id })
        .from(schema.conversations)
        .where(eq(schema.conversations.contactId, contact.id));
      const about = { tenantId: shop.tenantId, conversationId: chat!.id, contactId: contact.id };
      const [reply] = await tx
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.conversationId, chat!.id))
        .limit(1);
      await tx.insert(schema.leads).values({
        ...about,
        botId: shop.replyoBotId,
        status: 'saved',
        interest: 'wedding cakes',
        name: 'Kiran',
        email: 'kiran@example.com',
        consentVersion: 1,
        consentMessageId: reply!.id,
        consentedAt: new Date(),
      });
      await tx.insert(schema.supportTickets).values({
        ...about,
        botId: shop.replyoBotId,
        number: 1,
        summary: 'Cake arrived squashed',
        category: 'delivery',
        priority: 'normal',
      });
      await tx.insert(schema.conversationNotes).values({
        tenantId: shop.tenantId,
        conversationId: chat!.id,
        text: 'Offered a replacement',
      });
    });

    const exported = await exportContact(h.db, shop.tenantId, contact.id);
    expect(exported?.business).toBe('Privacy Bakery');
    expect(exported?.person).toMatchObject({ app: 'telegram', appId: String(kiran.userId) });
    expect(exported?.leads).toEqual([
      expect.objectContaining({ status: 'saved', interest: 'wedding cakes', name: 'Kiran' }),
    ]);
    expect(exported?.tickets).toEqual([
      expect.objectContaining({ number: 1, summary: 'Cake arrived squashed', status: 'open' }),
    ]);
    expect(exported?.conversations[0]?.teamNotes.map((n) => n.text)).toEqual([
      'Offered a replacement',
    ]);
    const said = exported!.conversations[0]!.messages;
    expect(said.find((m) => m.from === 'you' && m.text?.includes('<b>cake</b>'))).toBeDefined();
    // Our own replies come out as plain text, without Telegram's HTML (<b>Hi! …</b>).
    const notice = said.find((m) => m.from === 'business' && m.text?.includes("I'm the assistant"));
    expect(notice?.text).toMatch(/^Hi! I'm the assistant for Privacy Bakery\./);
    // Another account can't export it.
    const other = await h.business('Somebody Else');
    expect(await exportContact(h.db, other.tenantId, contact.id)).toBeUndefined();

    const requested = await requestContactErasure(h.db, {
      tenantId: shop.tenantId,
      contactId: contact.id,
      pepper: h.deps.pepper,
      requestedBy: uuidv7(),
    });
    const done = await processErasure(h.db, {
      tenantId: shop.tenantId,
      requestId: requested!.requestId,
    });
    expect(done.status).toBe('done');
    expect(await contactOf(kiran)).toBeUndefined();
  });
});

describe('every table that holds a person’s data follows them out (contract 5)', () => {
  it('has only foreign keys to contacts and conversations that cascade or clear', async () => {
    const { rows } = await pool.query<{ table: string; target: string; action: string }>(`
      SELECT c.conrelid::regclass::text AS table, c.confrelid::regclass::text AS target,
             c.confdeltype AS action
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND c.confrelid::regclass::text IN ('contacts', 'conversations')`);
    expect(rows.length).toBeGreaterThan(2);
    // c = CASCADE, n = SET NULL. Anything else would block or survive an erasure.
    const blocking = rows.filter((r) => !['c', 'n'].includes(r.action));
    expect(blocking).toEqual([]);
  });
});

describe('privacy pages and links (EC-J14)', () => {
  it('links each bot’s notice and /privacy to its own page', async () => {
    const [bot] = await shop.query((tx) => tx.select().from(schema.bots));
    const zoya = newPerson();
    await shop.receive(textUpdate('/start', zoya));
    expect(lastTo(zoya)!.text).toContain(`https://replyo.example/privacy/${bot!.handle}`);
    await shop.receive(textUpdate('/privacy', zoya));
    expect(lastTo(zoya)!.text).toContain(`https://replyo.example/privacy/${bot!.handle}`);
  });

  it('describes the bot from what it really does, and hides deleted bots', async () => {
    const [bot] = await shop.query((tx) => tx.select().from(schema.bots));
    const facts = await privacyFacts(pool, h.db, bot!.handle);
    expect(facts).toMatchObject({
      bot: 'Privacy Bakery',
      business: 'Privacy Bakery',
      handoff: true,
      channels: ['telegram'],
      retentionMonths: 12,
    });
    expect(await privacyFacts(pool, h.db, 'no-such-bot-here')).toBeUndefined();
  });
});

describe('the retention purge (T-23)', () => {
  it('deletes what is past retention and keeps the rest', async () => {
    const old = newPerson();
    const recent = newPerson();
    await consented(old);
    await consented(recent);
    const oldContact = (await contactOf(old))!;
    await shop.query(async (tx) => {
      const thirteenMonths = sql`now() - interval '13 months'`;
      await tx
        .update(schema.conversations)
        .set({ lastMessageAt: thirteenMonths, createdAt: thirteenMonths })
        .where(eq(schema.conversations.contactId, oldContact.id));
      await tx
        .update(schema.webhookEvents)
        .set({ receivedAt: sql`now() - interval '15 days'` })
        .where(sql`${schema.webhookEvents.payload}::text LIKE ${`%${old.userId}%`}`);
    });
    await backdateContacts([oldContact.id], '13 months');
    const counts = await purgeAccount(h.db, shop.tenantId);
    expect(counts.conversations).toBeGreaterThanOrEqual(1);
    expect(counts.contacts).toBeGreaterThanOrEqual(1);
    expect(counts.events).toBeGreaterThanOrEqual(1);
    expect(await contactOf(old)).toBeUndefined();
    const left = await shop.query((tx) =>
      tx
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.contactId, oldContact.id)),
    );
    expect(left).toHaveLength(0);
    expect(await contactOf(recent)).toBeDefined();
  });

  it('goes on past an account that fails, and says which', async () => {
    const warned: Record<string, unknown>[] = [];
    // The list of accounts names one that can't be purged (not even a valid ID), then this one.
    const listing = {
      query: (text: string, values?: unknown[]) =>
        text.includes('retention_accounts()')
          ? Promise.resolve({
              rows: [{ tenant_id: 'not-an-account' }, { tenant_id: shop.tenantId }],
            })
          : pool.query(text, values),
    } as unknown as pg.Pool;
    const result = await purgeRetention({
      db: h.db,
      pool: listing,
      logger: { warn: (obj: object) => void warned.push(obj as Record<string, unknown>) },
    });
    expect(result).toMatchObject({ accounts: 2, failed: 1 });
    expect(warned).toEqual([expect.objectContaining({ tenant_id: 'not-an-account' })]);
  });

  it('keeps health-topic chats 6 months at most, and clears a deleted bot after its last chat', async () => {
    const clinic = await h.business('Health Clinic', { template: 'qa', healthTopics: true });
    const p = { userId: (personCounter += 1), languageCode: 'en' };
    await clinic.receive(textUpdate('/start', p));
    await clinic.query(async (tx) => {
      // Even when the account keeps chats for 24 months.
      await tx.update(schema.tenants).set({ settings: { retentionMonths: 24 } });
      await tx
        .update(schema.conversations)
        .set({ lastMessageAt: sql`now() - interval '7 months'` });
      // The clinic deleted this bot (D-074).
      await tx.update(schema.bots).set({ deletedAt: new Date(), status: 'paused' });
    });
    const people = await clinic.query((tx) =>
      tx.select({ id: schema.contacts.id }).from(schema.contacts),
    );
    await backdateContacts(
      people.map((c) => c.id),
      '7 months',
    );
    const counts = await purgeAccount(h.db, clinic.tenantId);
    expect(counts.conversations).toBe(1);
    // The person goes with their chat: health topics cap contacts at 6 months too.
    expect(counts.contacts).toBe(1);
    expect(counts.bots).toBe(1);
    const left = await clinic.query(async (tx) => ({
      bots: await tx
        .select()
        .from(schema.bots)
        .where(and(eq(schema.bots.id, clinic.replyoBotId))),
      channels: await tx.select().from(schema.channels),
    }));
    // The deleted bot's channels are gone; its row stays, keeping its handle (D-074).
    expect(left.channels).toHaveLength(0);
    expect(left.bots).toHaveLength(1);
    expect((await purgeAccount(h.db, clinic.tenantId)).bots).toBe(0);
  });
});
