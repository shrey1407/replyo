/**
 * Milestone 3 against a real PostgreSQL and the fake Telegram and WhatsApp (docs/BOOKINGS.md
 * §15): reminders before a booking — once at each time, in every app, never for cancelled,
 * moved-away, too-late or too-recent bookings — WhatsApp inside and outside its 24 hours (a
 * normal message, the account's template, or not at all), the team's notices through a template,
 * a template WhatsApp refuses showing as not delivered, and the owners' email about a request
 * left waiting for approval, once. The rules on their own are in bookings-reminders.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { createPool } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHarness,
  quietLogger,
  schema,
  type Harness,
  type TestBusiness,
  type WhatsAppTestBusiness,
} from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate, type Person } from '../../../test/telegram-updates.js';
import {
  addMember,
  approveBooking,
  cancelByTeam,
  createResource,
  createService,
  listBookings,
  newReference,
  runBookingReminders,
  runSkillsHousekeeping,
  saveBookingSettings,
  saveBookingTemplates,
  sendOutboundMessage,
  setOpeningHours,
  tellAboutPayment,
  tellCustomer,
  type AlertMailer,
} from '../src/index.js';

const { bookings, channels, contacts, conversations, messages, notifications } = schema;
const TZ = 'Asia/Kolkata';
const HOUR = 3_600_000;
const ALL_DAY = {
  timezone: TZ,
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '24:00']]]),
  ),
};

let h: Harness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-booking-reminders',
  max: 2,
  onError: () => {},
});
let personCounter = 880_000_000;
const newPerson = (): Person => ({ userId: (personCounter += 1), languageCode: 'en' });
let waCounter = 919_800_000_000;
const newWaId = () => String((waCounter += 1));

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

interface Shop {
  tenantId: string;
  botId: string;
  resourceId: string;
  serviceId: string;
  query: TestBusiness['query'];
}

/** A bot of this account taking bookings: open all day, one court, one 60-minute service. */
async function takesBookings(
  business: { tenantId: string; query: TestBusiness['query'] },
  rules: Record<string, unknown> = {},
): Promise<Shop> {
  const { tenantId } = business;
  const botId = tenantId;
  await setOpeningHours(h.db, tenantId, botId, ALL_DAY);
  await saveBookingSettings(h.db, tenantId, botId, {
    enabled: true,
    windowDays: 14,
    minNoticeMinutes: 60,
    holdMinutes: 10,
    cancelDeadlineMinutes: 120,
    maxActivePerCustomer: 5,
    approvalRequired: false,
    ...rules,
  });
  const court = await createResource(h.db, tenantId, botId, { name: 'Turf A', hours: null });
  const service = await createService(h.db, tenantId, botId, {
    name: '5-a-side match',
    durationMinutes: 60,
    stepMinutes: 60,
    bufferMinutes: 0,
    pricePaise: 120_000,
    resourceIds: [court.id],
  });
  return { tenantId, botId, resourceId: court.id, serviceId: service.id, query: business.query };
}

/** A Telegram customer who agreed to the notice and wrote: their chat. */
async function telegramChat(business: TestBusiness) {
  const person = newPerson();
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  const result = await business.receive(textUpdate('I booked a court', person), { ai: false });
  const conversationId = result.aiTurns[0]!.conversationId;
  return { conversationId, chatId: String(person.userId) };
}

/** A WhatsApp customer who wrote `hoursAgo` hours ago: their chat. */
async function whatsAppChat(wa: WhatsAppTestBusiness, hoursAgo = 0) {
  const from = newWaId();
  await wa.receive({ from, text: 'hi, about my booking' }, { ai: false });
  const [conversation] = await wa.query((tx) =>
    tx
      .select()
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(contacts.externalId, from)),
  );
  const conversationId = conversation!.conversations.id;
  if (hoursAgo > 0) await lastWrote(wa, conversationId, hoursAgo);
  return { conversationId, from };
}

/** Moves the customer's last message back in time, as if they wrote then. */
const lastWrote = (
  business: { query: TestBusiness['query'] },
  conversationId: string,
  hoursAgo: number,
) =>
  business.query((tx) =>
    tx
      .update(conversations)
      .set({ lastInboundAt: new Date(Date.now() - hoursAgo * HOUR) })
      .where(eq(conversations.id, conversationId)),
  );

/** A web chat (a visitor on the bot's link page), straight into the tables. */
async function webChat(shop: Shop) {
  return shop.query(async (tx) => {
    const [channel] = await tx
      .insert(channels)
      .values({
        tenantId: shop.tenantId,
        botId: shop.botId,
        type: 'web',
        displayName: 'Web chat',
        connectedAt: new Date(),
      })
      .returning();
    const visitor = `visitor:${randomBytes(8).toString('hex')}`;
    const [contact] = await tx
      .insert(contacts)
      .values({
        tenantId: shop.tenantId,
        channelId: channel!.id,
        externalId: visitor,
        displayName: 'Kiran',
      })
      .returning();
    const [conversation] = await tx
      .insert(conversations)
      .values({
        tenantId: shop.tenantId,
        channelId: channel!.id,
        botId: shop.botId,
        contactId: contact!.id,
        externalChatId: visitor,
        lastInboundAt: new Date(),
        lastMessageAt: new Date(),
      })
      .returning();
    return { conversationId: conversation!.id };
  });
}

/**
 * A booking of this chat starting `startsInHours` from now, made `madeHoursAgo` hours ago —
 * straight into the table, so the clock can be anywhere. Each on a court of its own ("Turf A"
 * too), so no two ever clash.
 */
async function booking(
  shop: Shop,
  conversationId: string | null,
  startsInHours: number,
  madeHoursAgo = 72,
  fields: Partial<typeof bookings.$inferInsert> = {},
) {
  const court = await createResource(h.db, shop.tenantId, shop.botId, {
    name: 'Turf A',
    hours: null,
  });
  return shop.query(async (tx) => {
    const [conversation] = conversationId
      ? await tx.select().from(conversations).where(eq(conversations.id, conversationId))
      : [];
    const startsAt = new Date(Date.now() + startsInHours * HOUR);
    const [row] = await tx
      .insert(bookings)
      .values({
        tenantId: shop.tenantId,
        botId: shop.botId,
        kind: 'booking',
        status: 'confirmed',
        reference: newReference(),
        serviceId: shop.serviceId,
        serviceName: '5-a-side match',
        resourceId: court.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        busyUntil: new Date(startsAt.getTime() + HOUR),
        pricePaise: 120_000,
        conversationId,
        contactId: conversation?.contactId ?? null,
        customerName: 'Asha',
        source: conversationId ? 'chat' : 'dashboard',
        createdAt: new Date(Date.now() - madeHoursAgo * HOUR),
        ...fields,
      })
      .returning();
    return row!;
  });
}

const bookingOf = async (shop: Shop, id: string) =>
  (await shop.query((tx) => tx.select().from(bookings).where(eq(bookings.id, id))))[0]!;

const messageOf = async (shop: Shop, id: string) =>
  (await shop.query((tx) => tx.select().from(messages).where(eq(messages.id, id))))[0]!;

const remind = (shop: Shop) =>
  runBookingReminders({ pool, db: h.db, logger: quietLogger }, { onlyTenants: [shop.tenantId] });

const deliver = (shop: Shop, messageId: string) =>
  sendOutboundMessage({ tenantId: shop.tenantId, messageId, isLastAttempt: false }, h.deps);

/** What the fake WhatsApp was asked to send as templates, for this number. */
const templatesSent = (wa: WhatsAppTestBusiness) =>
  h.telegram.whatsapp
    .calls(wa.phoneNumberId, 'sendMessage')
    .filter((call) => call.params.type === 'template');

describe('reminders before a booking', () => {
  it('reminds once at each time on Telegram, in the spec’s words', async () => {
    const business = await h.business('Reminder Turf');
    const shop = await takesBookings(business);
    const chat = await telegramChat(business);
    // Tomorrow at this time, a little less than 24 hours from now: the day-before reminder.
    const tomorrow = await booking(shop, chat.conversationId, 23.5);
    // In an hour and a half: the 2-hours-before one (its day-before one is long past).
    const soon = await booking(shop, chat.conversationId, 1.5);

    const first = await remind(shop);
    expect(first).toMatchObject({ reminded: 2, notReminded: 0, alerted: 0 });
    expect((await bookingOf(shop, tomorrow.id)).dayReminder).toBe('sent');
    expect((await bookingOf(shop, tomorrow.id)).hoursReminderAt).toBeNull();
    const soonRow = await bookingOf(shop, soon.id);
    expect(soonRow).toMatchObject({ hoursReminder: 'sent', dayReminderAt: null });

    const texts = await Promise.all(
      first.sends.map(async (s) => (await messageOf(shop, s.messageId)).text),
    );
    expect(texts).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(
            `^Reminder: 5-a-side match (today|tomorrow), .+ · Turf A \\(${tomorrow.reference}\\)\\. To cancel or move it, reply here\\.$`,
          ),
        ),
        expect.stringContaining(`· Turf A (${soon.reference}). To cancel or move it`),
      ]),
    );
    for (const send of first.sends) {
      expect(await deliver(shop, send.messageId)).toEqual({ status: 'sent' });
    }
    const sentToChat = business.sent().filter((s) => String(s.params.chat_id) === chat.chatId);
    expect(sentToChat.filter((s) => s.text.startsWith('Reminder:'))).toHaveLength(2);
    // As the business, in the conversation: the AI reads it later; the chat moved up.
    const message = await messageOf(shop, first.sends[0]!.messageId);
    expect(message).toMatchObject({ author: 'system', purpose: 'conversation', status: 'sent' });

    // Once: a second run finds nothing.
    expect(await remind(shop)).toMatchObject({ reminded: 0, notReminded: 0, sends: [] });
  });

  it('never for cancelled, moved-away, too-recent or started bookings; a moved one for its new time', async () => {
    const business = await h.business('Reminder Edge Turf');
    const shop = await takesBookings(business);
    const chat = await telegramChat(business);
    const cancelled = await booking(shop, chat.conversationId, 23, 72, {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancelledBy: 'customer',
    });
    // Moved two days ago from tomorrow 10 am to this one: the new booking is reminded.
    const old = await booking(shop, chat.conversationId, 22, 72, {
      status: 'cancelled',
      cancelledAt: new Date(Date.now() - 48 * HOUR),
      cancelledBy: 'customer',
      startsAt: new Date(Date.now() + 10 * HOUR),
      endsAt: new Date(Date.now() + 11 * HOUR),
      busyUntil: new Date(Date.now() + 11 * HOUR),
    });
    const moved = await booking(shop, chat.conversationId, 20, 48, { movedFrom: old.id });
    // Booked 30 minutes ago for tomorrow: after its day-before time, the confirmation is enough.
    const recent = await booking(shop, chat.conversationId, 21, 0.5);
    // Booked 24.5 hours before its start: less than an hour before the day-before time.
    const late = await booking(shop, chat.conversationId, 22, 2.5);
    // Already started (nobody marked it yet).
    const started = await booking(shop, chat.conversationId, -0.25);
    // Taken by phone: no chat to remind in.
    const byPhone = await booking(shop, null, 1.5);
    // Still waiting for its advance (milestone 2): not a booking until it is paid.
    const unpaid = await booking(shop, chat.conversationId, 1.5, 72, {
      status: 'pending_payment',
      advancePaise: 50_000,
      paymentStatus: 'awaiting',
      holdExpiresAt: new Date(Date.now() + 30 * 60_000),
      paymentLinkId: `plink_R${Date.now()}`,
      paymentLinkUrl: 'https://rzp.example/i/remind',
    });

    const done = await remind(shop);
    expect(done.reminded).toBe(1);
    expect((await bookingOf(shop, moved.id)).dayReminder).toBe('sent');
    for (const id of [
      cancelled.id,
      old.id,
      recent.id,
      late.id,
      started.id,
      byPhone.id,
      unpaid.id,
    ]) {
      const row = await bookingOf(shop, id);
      expect([row.dayReminderAt, row.hoursReminderAt], id).toEqual([null, null]);
    }
  });

  it('follows the bot’s choices: off, or another number of hours', async () => {
    const business = await h.business('Reminder Choice Turf');
    const shop = await takesBookings(business, { remindDayBefore: false, remindHoursBefore: 5 });
    const chat = await telegramChat(business);
    const tomorrow = await booking(shop, chat.conversationId, 23);
    const inFour = await booking(shop, chat.conversationId, 4);
    expect((await remind(shop)).reminded).toBe(1);
    expect(await bookingOf(shop, inFour.id)).toMatchObject({ hoursReminder: 'sent' });
    expect((await bookingOf(shop, tomorrow.id)).dayReminderAt).toBeNull();
  });

  it('saves the reminder in a web chat, for when they open it', async () => {
    const business = await h.business('Reminder Web Turf');
    const shop = await takesBookings(business);
    const chat = await webChat(shop);
    const row = await booking(shop, chat.conversationId, 1.5);
    const done = await remind(shop);
    expect(done.reminded).toBe(1);
    expect(await deliver(shop, done.sends[0]!.messageId)).toEqual({ status: 'sent' });
    const message = await messageOf(shop, done.sends[0]!.messageId);
    expect(message.text).toContain(`(${row.reference})`);
    expect(message.conversationId).toBe(chat.conversationId);
  });

  it('on WhatsApp: a normal message inside 24 hours, the template after, or none without one', async () => {
    const wa = await h.whatsappBusiness('Reminder WhatsApp Turf');
    const shop = await takesBookings(wa);
    const fresh = await whatsAppChat(wa);
    const quiet = await whatsAppChat(wa, 48);
    const inside = await booking(shop, fresh.conversationId, 1.5);
    const outside = await booking(shop, quiet.conversationId, 1.6);

    // No template set: the quiet one is not reminded, and says why.
    const first = await remind(shop);
    expect(first).toMatchObject({ reminded: 1, notReminded: 1 });
    expect(await bookingOf(shop, outside.id)).toMatchObject({
      hoursReminder: 'no_template',
      hoursReminderMessageId: null,
    });
    const text = first.sends[0]!.messageId;
    expect((await bookingOf(shop, inside.id)).hoursReminderMessageId).toBe(text);
    expect(await deliver(shop, text)).toEqual({ status: 'sent' });
    expect(wa.sent().at(-1)).toMatchObject({ to: fresh.from });
    expect(wa.sent().at(-1)!.text).toMatch(/^Reminder: 5-a-side match (today|tomorrow), /);
    expect(templatesSent(wa)).toHaveLength(0);

    // With the account's template, a quiet chat gets the template, filled in.
    await saveBookingTemplates(h.db, shop.tenantId, {
      reminder: { name: 'booking_reminder', language: 'en' },
    });
    const quietToo = await whatsAppChat(wa, 30);
    const later = await booking(shop, quietToo.conversationId, 1.7);
    const second = await remind(shop);
    expect(second).toMatchObject({ reminded: 1, notReminded: 0 });
    const queued = await messageOf(shop, second.sends[0]!.messageId);
    expect(queued.payload.template).toMatchObject({
      name: 'booking_reminder',
      language: 'en',
      parameters: [
        '5-a-side match',
        expect.stringMatching(/^(today|tomorrow), /),
        'Turf A',
        later.reference,
      ],
    });
    expect(await deliver(shop, queued.id)).toEqual({ status: 'sent' });
    const [call] = templatesSent(wa);
    expect(call!.params).toMatchObject({
      to: quietToo.from,
      template: {
        name: 'booking_reminder',
        language: { code: 'en' },
        components: [{ type: 'body', parameters: expect.any(Array) as unknown }],
      },
    });
    // The chat keeps what the customer got, and that it went as a template.
    const sent = await messageOf(shop, queued.id);
    expect(sent.text).toMatch(
      /^Reminder: 5-a-side match (today|tomorrow), .+\. To cancel or move it, reply here\.$/,
    );
    expect(sent.payload.sent_as).toBe('template');
    // Dealt with once: the one not reminded earlier stays as it was.
    expect((await bookingOf(shop, outside.id)).hoursReminder).toBe('no_template');
  });

  it('sends the template after all when the 24 hours run out before the message goes', async () => {
    const wa = await h.whatsappBusiness('Reminder Race Turf');
    const shop = await takesBookings(wa);
    await saveBookingTemplates(h.db, shop.tenantId, {
      reminder: { name: 'booking_reminder', language: 'en' },
    });
    const chat = await whatsAppChat(wa, 23.99);
    await booking(shop, chat.conversationId, 1.5);
    const done = await remind(shop);
    const queued = await messageOf(shop, done.sends[0]!.messageId);
    // Inside the 24 hours when queued: a normal message, the template only in case.
    expect(queued.payload.template).toBeDefined();
    await lastWrote(wa, chat.conversationId, 25);
    expect(await deliver(shop, queued.id)).toEqual({ status: 'sent' });
    expect(templatesSent(wa)).toHaveLength(1);
    expect((await messageOf(shop, queued.id)).payload.sent_as).toBe('template');
  });

  it('shows a template WhatsApp refused as a reminder not delivered', async () => {
    const wa = await h.whatsappBusiness('Reminder Refused Turf');
    const shop = await takesBookings(wa);
    // Meta approved another name than the one set here (a typo).
    h.telegram.whatsapp.approveTemplate(wa.phoneNumberId, {
      name: 'booking_reminder_v2',
      language: 'en',
      bodyParameters: 4,
    });
    await saveBookingTemplates(h.db, shop.tenantId, {
      reminder: { name: 'booking_reminder', language: 'en' },
    });
    const chat = await whatsAppChat(wa, 30);
    const row = await booking(shop, chat.conversationId, 1.5);
    const done = await remind(shop);
    expect(await deliver(shop, done.sends[0]!.messageId)).toEqual({
      status: 'failed',
      reason: 'template_error',
    });
    const listed = await listBookings(h.db, shop.tenantId, shop.botId, {
      from: new Date(Date.now() - HOUR),
      to: new Date(Date.now() + 3 * HOUR),
    });
    expect(listed.find((b) => b.id === row.id)!.reminders).toEqual([
      {
        kind: 'hours',
        at: expect.any(Date) as unknown,
        outcome: 'sent',
        delivery: { status: 'failed', error: 'template_error', template: false },
      },
    ]);
  });

  it('isn’t sent to someone who turned automated messages off', async () => {
    const business = await h.business('Reminder Stop Turf');
    const shop = await takesBookings(business);
    const chat = await telegramChat(business);
    const row = await booking(shop, chat.conversationId, 1.5);
    await shop.query(async (tx) => {
      const [conversation] = await tx
        .select()
        .from(conversations)
        .where(eq(conversations.id, chat.conversationId));
      await tx
        .update(contacts)
        .set({ optedOutAt: new Date() })
        .where(eq(contacts.id, conversation!.contactId));
    });
    expect(await remind(shop)).toMatchObject({ reminded: 0, notReminded: 1 });
    expect(await bookingOf(shop, row.id)).toMatchObject({ hoursReminder: 'not_allowed' });
  });
});

describe('the team’s notices through a template (§15)', () => {
  it('tells a quiet WhatsApp customer with booking_update, or says to call them without one', async () => {
    const wa = await h.whatsappBusiness('Update WhatsApp Turf');
    const shop = await takesBookings(wa, { approvalRequired: true });
    const quiet = await whatsAppChat(wa, 48);
    const waiting = await booking(shop, quiet.conversationId, 48, 1, {
      status: 'pending_approval',
    });

    // No template: as in milestone 1, "customer not told".
    const other = await booking(shop, quiet.conversationId, 72, 1, { status: 'pending_approval' });
    const untold = await approveBooking(h.db, shop.tenantId, shop.botId, other.id);
    expect(untold).toMatchObject({ result: { customerNotified: false }, sends: [] });

    await saveBookingTemplates(h.db, shop.tenantId, {
      update: { name: 'booking_update', language: 'en_US' },
    });
    const told = await approveBooking(h.db, shop.tenantId, shop.botId, waiting.id);
    expect(told.result.customerNotified).toBe(true);
    expect(told.sends).toHaveLength(1);
    const queued = await messageOf(shop, told.sends[0]!);
    expect(queued.text).toMatch(
      new RegExp(
        `^Your booking ${waiting.reference} \\(5-a-side match, .+\\) has been confirmed\\. Reply here if you have any questions\\.$`,
      ),
    );
    expect(await deliver(shop, queued.id)).toEqual({ status: 'sent' });
    expect(templatesSent(wa).at(-1)!.params).toMatchObject({
      template: {
        name: 'booking_update',
        language: { code: 'en_US' },
        components: [
          {
            parameters: [
              { type: 'text', text: waiting.reference },
              { type: 'text', text: '5-a-side match' },
              { type: 'text', text: expect.any(String) as unknown },
              { type: 'text', text: 'confirmed' },
            ],
          },
        ],
      },
    });

    // The team cancels it: the reason rides in the last blank, on one line.
    const cancelled = await cancelByTeam(h.db, shop.tenantId, shop.botId, waiting.id, {
      reason: 'Flooded\nturf',
    });
    expect(cancelled.result.customerNotified).toBe(true);
    const cancelMessage = await messageOf(shop, cancelled.sends[0]!);
    expect((cancelMessage.payload.template as { parameters: string[] }).parameters[3]).toBe(
      'cancelled. Reason: Flooded turf',
    );
  });

  it('inside the 24 hours, the usual words (the template only in case)', async () => {
    const wa = await h.whatsappBusiness('Update Fresh Turf');
    const shop = await takesBookings(wa, { approvalRequired: true });
    await saveBookingTemplates(h.db, shop.tenantId, {
      update: { name: 'booking_update', language: 'en' },
    });
    const chat = await whatsAppChat(wa);
    const waiting = await booking(shop, chat.conversationId, 48, 1, { status: 'pending_approval' });
    const told = await approveBooking(h.db, shop.tenantId, shop.botId, waiting.id);
    const queued = await messageOf(shop, told.sends[0]!);
    expect(queued.text).toContain('accepted your booking');
    expect(await deliver(shop, queued.id)).toEqual({ status: 'sent' });
    expect(templatesSent(wa)).toHaveLength(0);
    expect(wa.sent().at(-1)!.text).toContain('accepted your booking');
  });

  it('carries the advance’s news too (milestone 2): the link to pay, paid, refunded', async () => {
    const wa = await h.whatsappBusiness('Update Advance Turf');
    const shop = await takesBookings(wa);
    await saveBookingTemplates(h.db, shop.tenantId, {
      update: { name: 'booking_update', language: 'en' },
    });
    const quiet = await whatsAppChat(wa, 48);
    // Approved a day after the request, its advance now due: the link goes in the template.
    const due = await booking(shop, quiet.conversationId, 48, 30, {
      status: 'pending_payment',
      advancePaise: 50_000,
      paymentStatus: 'awaiting',
      holdExpiresAt: new Date(Date.now() + 3 * HOUR),
      paymentLinkId: `plink_A${Date.now()}`,
      paymentLinkUrl: 'https://rzp.example/i/pay',
    });
    const approved = await shop.query((tx) => tellCustomer(tx, due, { kind: 'approved' }));
    expect(approved.booking.customerNotified).toBe(true);
    const link = (await messageOf(shop, approved.messageId!)).payload.template as {
      parameters: string[];
    };
    expect(link.parameters[3]).toMatch(
      /^accepted\. Pay the advance of ₹500 by .+ to confirm it: https:\/\/rzp\.example\/i\/pay$/,
    );
    // Paid on Razorpay's page, without a word in the chat: "paid" goes as the template.
    const paidId = await shop.query((tx) =>
      tellAboutPayment(tx, { ...due, status: 'confirmed' }, { kind: 'paid', amountPaise: 50_000 }),
    );
    expect((await messageOf(shop, paidId!)).text).toMatch(
      /has been confirmed: we received the advance of ₹500\. Reply here if you have any questions\.$/,
    );
    expect(await deliver(shop, paidId!)).toEqual({ status: 'sent' });
    expect(templatesSent(wa).at(-1)!.params).toMatchObject({
      template: { name: 'booking_update' },
    });
    const doubleId = await shop.query((tx) =>
      tellAboutPayment(tx, due, { kind: 'refunded_double', amountPaise: 50_000 }),
    );
    const refund = (await messageOf(shop, doubleId!)).payload.template as { parameters: string[] };
    expect(refund.parameters[3]).toBe(
      'paid already: your second payment of ₹500 is being refunded in full',
    );
    // Without the template, as before: nothing can reach them now.
    await saveBookingTemplates(h.db, shop.tenantId, { update: null });
    expect(
      await shop.query((tx) => tellAboutPayment(tx, due, { kind: 'payment_expired' })),
    ).toBeUndefined();
  });
});

describe('a request left waiting for approval (§15)', () => {
  it('emails the owners once after 30 minutes, and not if it was handled meanwhile', async () => {
    const business = await h.business('Waiting Turf');
    const shop = await takesBookings(business, { approvalRequired: true });
    const email = `owner-${randomBytes(4).toString('hex')}@example.com`;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id',
      ['Meera', email],
    );
    await shop.query((tx) => addMember(tx, shop.tenantId, rows[0]!.id, 'owner'));
    const chat = await telegramChat(business);
    const waiting = await booking(shop, chat.conversationId, 48, 0.6, {
      status: 'pending_approval',
    });
    const fresh = await booking(shop, chat.conversationId, 50, 0.2, { status: 'pending_approval' });
    const handled = await booking(shop, chat.conversationId, 52, 0.75, {
      status: 'pending_approval',
    });

    expect((await remind(shop)).alerted).toBe(2);
    expect((await bookingOf(shop, waiting.id)).approvalAlertedAt).not.toBeNull();
    expect((await bookingOf(shop, fresh.id)).approvalAlertedAt).toBeNull();
    // Once.
    expect((await remind(shop)).alerted).toBe(0);
    // Approved before the email went: nothing is waiting any more.
    await approveBooking(h.db, shop.tenantId, shop.botId, handled.id);

    const sent: { to: string; subject: string; text: string }[] = [];
    const mailer: AlertMailer = { send: (m) => (sent.push(m), Promise.resolve()) };
    const run = () =>
      runSkillsHousekeeping(
        {
          pool,
          db: h.db,
          llm: h.llm,
          ai: h.deps.ai,
          mailer,
          dashboardUrl: 'https://app.replyo.example',
          logger: quietLogger,
        },
        { onlyTenants: [shop.tenantId] },
      );
    await run();
    expect(sent.map((m) => [m.to, m.subject])).toEqual([
      [email, `Waiting Turf: booking ${waiting.reference} is still waiting for your approval`],
    ]);
    expect(sent[0]!.text).toContain('Asha asked Waiting Turf for a booking in the chat');
    expect(sent[0]!.text).toMatch(
      /If nobody does by .+ \(Asia\/Kolkata\), it is declined by itself/,
    );
    expect(sent[0]!.text).toContain('https://app.replyo.example/bookings');
    await run();
    expect(sent).toHaveLength(1);
    const outbox = await shop.query((tx) =>
      tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.kind, 'booking_waiting'))),
    );
    expect(outbox.map((n) => [n.subjectId, n.status]).sort()).toEqual(
      [
        [waiting.id, 'sent'],
        [handled.id, 'failed'],
      ].sort(),
    );
  });
});
