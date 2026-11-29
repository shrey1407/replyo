/**
 * Bookings against a real PostgreSQL (docs/BOOKINGS.md §3–§9): no double booking, holds that run
 * out, confirming, approving, declining, cancelling and moving with their limits, other chats
 * kept out, the team's bookings and blocks, the minute job, the owners' emails, and "delete my
 * data". The chat side through the AI turn is in booking-tools.int.test.ts.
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
} from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate, type Person } from '../../../test/telegram-updates.js';
import {
  addDays,
  addMember,
  approveBooking,
  BookingError,
  cancelByCustomer,
  cancelByTeam,
  confirmHold,
  createBlock,
  createResource,
  createService,
  createTeamBooking,
  declineBooking,
  holdSlot,
  instantOf,
  localTime,
  markBookingStatus,
  moveBooking,
  myBookings,
  offerSlots,
  processErasure,
  requestErasureIn,
  runSkillsHousekeeping,
  saveBookingSettings,
  setOpeningHours,
  sweepBookings,
  type AlertMailer,
  type BookingSettingsView,
  type ToolChat,
} from '../src/index.js';

const { bookings, conversations, contacts, messages, notifications } = schema;
const TZ = 'Asia/Kolkata';
const PEPPER = 'test-pepper-0123456789-0123456789-abc';
const ALL_DAY = {
  timezone: TZ,
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '24:00']]]),
  ),
};

let h: Harness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-bookings',
  max: 2,
  onError: () => {},
});
let personCounter = 870_000_000;
const newPerson = (): Person => ({ userId: (personCounter += 1), languageCode: 'en' });

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

/** A start on the business's clock: `days` from today, at `hour`. */
const slotAt = (days: number, hour: number) =>
  instantOf(addDays(localTime(new Date(), TZ).date, days), hour * 60, TZ);

interface Shop {
  shop: TestBusiness;
  resources: { id: string; name: string }[];
  serviceId: string;
}

type Rules = Omit<BookingSettingsView, 'timezone' | 'enabled'>;

/** A bot taking bookings: open all day, `resources` courts, one 60-minute service at ₹1,200. */
async function bookable(
  name: string,
  options: {
    resources?: number;
    rules?: Partial<Rules>;
    service?: Record<string, unknown>;
    hours?: unknown;
  } = {},
): Promise<Shop> {
  const shop = await h.business(name);
  await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, options.hours ?? ALL_DAY);
  await saveBookingSettings(h.db, shop.tenantId, shop.replyoBotId, {
    enabled: true,
    windowDays: 14,
    minNoticeMinutes: 60,
    holdMinutes: 10,
    cancelDeadlineMinutes: 120,
    maxActivePerCustomer: 2,
    approvalRequired: false,
    ...options.rules,
  });
  const resources = [];
  for (let i = 1; i <= (options.resources ?? 1); i += 1) {
    resources.push(
      await createResource(h.db, shop.tenantId, shop.replyoBotId, {
        name: `Court ${i}`,
        hours: null,
      }),
    );
  }
  const service = await createService(h.db, shop.tenantId, shop.replyoBotId, {
    name: '5-a-side',
    durationMinutes: 60,
    stepMinutes: 60,
    bufferMinutes: 0,
    pricePaise: 120_000,
    resourceIds: resources.map((r) => r.id),
    ...options.service,
  });
  return { shop, resources, serviceId: service.id };
}

async function consented(business: TestBusiness, person: Person) {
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
}

/** A customer's chat, as the AI turn hands it to the tools. */
async function chatOf(
  business: TestBusiness,
  person = newPerson(),
): Promise<ToolChat & { person: Person }> {
  await consented(business, person);
  const result = await business.receive(textUpdate('hello, I want to book', person), { ai: false });
  const conversationId = result.aiTurns[0]!.conversationId;
  const [conversation] = await business.query((tx) =>
    tx.select().from(conversations).where(eq(conversations.id, conversationId)),
  );
  return {
    conversationId,
    contactId: conversation!.contactId,
    channel: 'telegram',
    identity: {},
    language: 'en',
    person,
  };
}

/** The person writes something (their "YES"): saved, no AI turn. */
const says = (business: TestBusiness, chat: { person: Person }, text: string) =>
  business.receive(textUpdate(text, chat.person), { ai: false });

/** find_booking_slots' label for one slot in this chat. */
async function offer(s: Shop, chat: ToolChat, startsAt: Date, now = new Date()): Promise<string> {
  const [label] = await s.shop.query((tx) =>
    offerSlots(tx, {
      tenantId: s.shop.tenantId,
      conversationId: chat.conversationId,
      serviceId: s.serviceId,
      slots: [{ startsAt, resourceIds: s.resources.map((r) => r.id) }],
      now,
    }),
  );
  return label!;
}

const hold = (
  s: Shop,
  chat: ToolChat,
  label: string,
  extra: Partial<Parameters<typeof holdSlot>[1]> = {},
) =>
  holdSlot(h.db, { tenantId: s.shop.tenantId, botId: s.shop.replyoBotId, chat, label, ...extra });

const confirm = (s: Shop, chat: ToolChat, reference: string) =>
  confirmHold(h.db, { tenantId: s.shop.tenantId, botId: s.shop.replyoBotId, chat, reference });

/** Holds, says yes and confirms: a booking of this chat at `startsAt`. */
async function booked(s: Shop, chat: ToolChat & { person: Person }, startsAt: Date) {
  const held = await hold(s, chat, await offer(s, chat, startsAt));
  if (held.status !== 'held') throw new Error(`could not hold: ${held.status}`);
  await says(s.shop, chat, 'YES');
  const done = await confirm(s, chat, held.booking.reference!);
  if (done.status !== 'confirmed' && done.status !== 'pending_approval') {
    throw new Error(`could not confirm: ${done.status}`);
  }
  return done.booking;
}

const bookingOf = async (s: Shop, id: string) =>
  (await s.shop.query((tx) => tx.select().from(bookings).where(eq(bookings.id, id))))[0]!;

const noticesOf = (s: Shop, kind: (typeof schema.NOTIFICATION_KINDS)[number]) =>
  s.shop.query((tx) => tx.select().from(notifications).where(eq(notifications.kind, kind)));

const messageText = async (s: Shop, id: string) =>
  (await s.shop.query((tx) => tx.select().from(messages).where(eq(messages.id, id))))[0]?.text;

async function refused(work: Promise<unknown>): Promise<BookingError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof BookingError) return err;
    throw err;
  }
  throw new Error('it was not refused');
}

describe('no double booking (the database decides)', () => {
  it('two holds on one slot at once: exactly one succeeds', async () => {
    const s = await bookable('Turf One Slot');
    const [a, b] = [await chatOf(s.shop), await chatOf(s.shop)];
    const startsAt = slotAt(1, 10);
    const [labelA, labelB] = [await offer(s, a, startsAt), await offer(s, b, startsAt)];
    const results = await Promise.all([hold(s, a, labelA), hold(s, b, labelB)]);
    expect(results.map((r) => r.status).sort()).toEqual(['held', 'slot_taken']);
    const held = await s.shop.query((tx) =>
      tx.select().from(bookings).where(eq(bookings.status, 'held')),
    );
    expect(held).toHaveLength(1);
  });

  it('two holds at once with two courts free: both succeed, one per court', async () => {
    const s = await bookable('Turf Two Courts', { resources: 2 });
    const [a, b] = [await chatOf(s.shop), await chatOf(s.shop)];
    const startsAt = slotAt(1, 11);
    const [labelA, labelB] = [await offer(s, a, startsAt), await offer(s, b, startsAt)];
    const results = await Promise.all([hold(s, a, labelA), hold(s, b, labelB)]);
    expect(results.map((r) => r.status)).toEqual(['held', 'held']);
    const courts = results.map((r) => (r.status === 'held' ? r.booking.resourceId : ''));
    expect(new Set(courts).size).toBe(2);
  });

  it('holds on the court it was offered on (the one they asked for), not the emptiest', async () => {
    const s = await bookable('Turf Asked For', { resources: 2 });
    const chat = await chatOf(s.shop);
    const [label] = await s.shop.query((tx) =>
      offerSlots(tx, {
        tenantId: s.shop.tenantId,
        conversationId: chat.conversationId,
        serviceId: s.serviceId,
        slots: [{ startsAt: slotAt(1, 9), resourceIds: [s.resources[1]!.id] }],
        now: new Date(),
      }),
    );
    const held = await hold(s, chat, label!);
    expect(held.status === 'held' && held.booking.resourceId).toBe(s.resources[1]!.id);
  });

  it('a hold whose time has passed does not block: the next insert expires it first', async () => {
    const s = await bookable('Turf Expired Hold');
    const [a, b] = [await chatOf(s.shop), await chatOf(s.shop)];
    const startsAt = slotAt(1, 12);
    const first = await hold(s, a, await offer(s, a, startsAt));
    expect(first.status).toBe('held');
    const firstId = first.status === 'held' ? first.booking.id : '';
    await s.shop.query((tx) =>
      tx
        .update(bookings)
        .set({ holdExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(bookings.id, firstId)),
    );
    const second = await hold(s, b, await offer(s, b, startsAt));
    expect(second.status).toBe('held');
    expect((await bookingOf(s, firstId)).status).toBe('expired');
  });
});

describe('holding and confirming', () => {
  it('holds for the bot’s hold time, then confirms only after the person answered', async () => {
    const s = await bookable('Turf Confirm', { rules: { holdMinutes: 7 } });
    const chat = await chatOf(s.shop);
    const held = await hold(s, chat, await offer(s, chat, slotAt(2, 18)));
    expect(held).toMatchObject({ status: 'held', holdMinutes: 7 });
    if (held.status !== 'held') return;
    expect(held.booking).toMatchObject({
      status: 'held',
      serviceName: '5-a-side',
      pricePaise: 120_000,
      customerName: 'Asha',
      source: 'chat',
      conversationId: chat.conversationId,
      contactId: chat.contactId,
    });
    expect(held.booking.reference).toMatch(/^BK-[2-9A-HJ-NP-Z]{4}$/);
    const minutes = (held.booking.holdExpiresAt!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(6.5);
    expect(minutes).toBeLessThanOrEqual(7);

    // No "yes" yet: the summary hasn't been answered.
    expect((await confirm(s, chat, held.booking.reference!)).status).toBe('waiting_for_yes');
    await says(s.shop, chat, 'YES');
    const done = await confirm(s, chat, held.booking.reference!.toLowerCase().replace('-', ' '));
    expect(done).toMatchObject({ status: 'confirmed', already: false });
    if (done.status !== 'confirmed') return;
    expect(done.booking.holdExpiresAt).toBeNull();
    // Owners hear once; confirming again changes nothing.
    expect(await noticesOf(s, 'booking_new')).toHaveLength(1);
    expect(await confirm(s, chat, held.booking.reference!)).toMatchObject({ already: true });
    expect(await noticesOf(s, 'booking_new')).toHaveLength(1);
  });

  it('a hold that ran out can’t be confirmed', async () => {
    const s = await bookable('Turf Late Yes');
    const chat = await chatOf(s.shop);
    const held = await hold(s, chat, await offer(s, chat, slotAt(2, 9)));
    if (held.status !== 'held') throw new Error(held.status);
    await s.shop.query((tx) =>
      tx
        .update(bookings)
        .set({ holdExpiresAt: new Date(Date.now() - 1) })
        .where(eq(bookings.id, held.booking.id)),
    );
    await says(s.shop, chat, 'yes');
    expect((await confirm(s, chat, held.booking.reference!)).status).toBe('hold_expired');
    expect((await bookingOf(s, held.booking.id)).status).toBe('expired');
  });

  it('one hold per chat: a new hold lets the old one go', async () => {
    const s = await bookable('Turf New Hold');
    const chat = await chatOf(s.shop);
    const first = await hold(s, chat, await offer(s, chat, slotAt(1, 14)));
    const second = await hold(s, chat, await offer(s, chat, slotAt(1, 15)));
    expect([first.status, second.status]).toEqual(['held', 'held']);
    if (first.status !== 'held' || second.status !== 'held') return;
    expect((await bookingOf(s, first.booking.id)).status).toBe('expired');
    // Picking its own held slot again just holds it again.
    const same = await hold(s, chat, await offer(s, chat, slotAt(1, 15)));
    expect(same.status).toBe('held');
    // A new hold that fails gives the old one back.
    const other = await chatOf(s.shop);
    await booked(s, other, slotAt(1, 17));
    expect((await hold(s, chat, await offer(s, chat, slotAt(1, 17)))).status).toBe('slot_taken');
    if (same.status !== 'held') return;
    expect((await bookingOf(s, same.booking.id)).status).toBe('held');
  });

  it('keeps to the per-chat limit, the window and the minimum notice', async () => {
    const s = await bookable('Turf Limits', { rules: { maxActivePerCustomer: 1, windowDays: 3 } });
    const chat = await chatOf(s.shop);
    await booked(s, chat, slotAt(1, 10));
    expect(await hold(s, chat, await offer(s, chat, slotAt(1, 12)))).toEqual({
      status: 'too_many_bookings',
      max: 1,
    });
    const other = await chatOf(s.shop);
    expect((await hold(s, other, await offer(s, other, slotAt(5, 10)))).status).toBe('too_far');
    // The next hour on the business's clock starts within the hour's minimum notice.
    const local = localTime(new Date(), TZ);
    const soon = instantOf(local.date, (Math.floor(local.minutes / 60) + 1) * 60, TZ);
    expect((await hold(s, other, await offer(s, other, soon))).status).toBe('too_soon');
    // A label never shown in this chat is nothing.
    expect((await hold(s, other, 'S99')).status).toBe('slot_unknown');
  });

  it('says why a slot went: taken, or not open any more', async () => {
    const s = await bookable('Turf Gone', {
      hours: {
        timezone: TZ,
        weekly: {
          mon: [['10:00', '14:00']],
          tue: [['10:00', '14:00']],
          wed: [['10:00', '14:00']],
          thu: [['10:00', '14:00']],
          fri: [['10:00', '14:00']],
          sat: [['10:00', '14:00']],
          sun: [['10:00', '14:00']],
        },
      },
    });
    const [a, b] = [await chatOf(s.shop), await chatOf(s.shop)];
    await booked(s, a, slotAt(2, 10));
    expect((await hold(s, b, await offer(s, b, slotAt(2, 10)))).status).toBe('slot_taken');
    expect((await hold(s, b, await offer(s, b, slotAt(2, 16)))).status).toBe('outside_hours');
  });

  it('keeps a typed phone only if it is in their own messages, and never as verified', async () => {
    const s = await bookable('Turf Phones');
    const chat = await chatOf(s.shop);
    await says(s.shop, chat, 'book it for my friend Ravi Kumar, 98765 43210');
    const held = await hold(s, chat, await offer(s, chat, slotAt(3, 10)), {
      name: 'Ravi Kumar',
      phone: '+91 98765 43210',
    });
    expect(held.status === 'held' && held.booking).toMatchObject({
      customerName: 'Ravi Kumar',
      customerPhone: '+919876543210',
      phoneVerified: false,
    });
    // A name or number the AI made up is not kept: their own name, the verified phone.
    const made = await hold(s, chat, await offer(s, chat, slotAt(3, 11)), {
      name: 'Somebody Else',
      phone: '+91 91234 56789',
      verifiedPhone: '+919800000001',
    });
    expect(made.status === 'held' && made.booking).toMatchObject({
      customerName: 'Asha',
      customerPhone: '+919800000001',
      phoneVerified: true,
    });
  });
});

describe('approval', () => {
  it('waits for the owner, who approves (the customer is told) or declines', async () => {
    const s = await bookable('Turf Approval', { rules: { approvalRequired: true } });
    const chat = await chatOf(s.shop);
    const waiting = await booked(s, chat, slotAt(1, 16));
    expect(waiting.status).toBe('pending_approval');
    const approved = await approveBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, waiting.id);
    expect(approved.result).toMatchObject({ status: 'confirmed', customerNotified: true });
    expect(approved.sends).toHaveLength(1);
    expect(await messageText(s, approved.sends[0]!)).toContain('accepted your booking');
    // A second tap: done already, nothing sent again.
    const again = await approveBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, waiting.id);
    expect(again.sends).toEqual([]);

    const next = await booked(s, chat, slotAt(1, 17));
    const declined = await declineBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, next.id);
    expect(declined.result).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'team',
      customerNotified: true,
    });
    expect(await messageText(s, declined.sends[0]!)).toContain("couldn't accept");
    // Neither can be approved now.
    const error = await refused(approveBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, next.id));
    expect(error.code).toBe('invalid_input');
  });
});

describe('cancelling and moving (the customer)', () => {
  it('cancels before the deadline (owners hear), and refuses after it', async () => {
    const s = await bookable('Turf Cancel');
    const chat = await chatOf(s.shop);
    const booking = await booked(s, chat, slotAt(1, 10));
    const input = {
      tenantId: s.shop.tenantId,
      botId: s.shop.replyoBotId,
      chat,
      reference: booking.reference!,
    };
    expect((await cancelByCustomer(h.db, input)).status).toBe('cancelled');
    expect(await noticesOf(s, 'booking_cancelled')).toHaveLength(1);
    expect((await cancelByCustomer(h.db, input)).status).toBe('already_cancelled');

    const strict = await bookable('Turf Strict', { rules: { cancelDeadlineMinutes: 10_080 } });
    const late = await chatOf(strict.shop);
    const soon = await booked(strict, late, slotAt(1, 10));
    const refusedCancel = await cancelByCustomer(h.db, {
      tenantId: strict.shop.tenantId,
      botId: strict.shop.replyoBotId,
      chat: late,
      reference: soon.reference!,
    });
    expect(refusedCancel.status).toBe('past_deadline');
    expect((await bookingOf(strict, soon.id)).status).toBe('confirmed');
  });

  it('moves in one go — even onto its own old time — or not at all', async () => {
    const s = await bookable('Turf Move', { service: { durationMinutes: 120 } });
    const [chat, other] = [await chatOf(s.shop), await chatOf(s.shop)];
    const booking = await booked(s, chat, slotAt(2, 10));
    const move = (label: string, reference = booking.reference!) =>
      moveBooking(h.db, {
        tenantId: s.shop.tenantId,
        botId: s.shop.replyoBotId,
        chat,
        reference,
        label,
      });
    // 10:00–12:00 to 11:00–13:00: overlaps itself, and that's fine.
    const moved = await move(await offer(s, chat, slotAt(2, 11)));
    expect(moved.status).toBe('moved');
    if (moved.status !== 'moved') return;
    expect(moved.booking).toMatchObject({
      status: 'confirmed',
      movedFrom: booking.id,
      pricePaise: 120_000,
      customerName: 'Asha',
    });
    expect(moved.booking.reference).not.toBe(booking.reference);
    expect(moved.old).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'customer',
      cancelReason: `Moved to ${moved.booking.reference}`,
    });
    // One email for the move: the new booking's.
    expect((await noticesOf(s, 'booking_new')).map((n) => n.subjectId)).toContain(moved.booking.id);
    expect(await noticesOf(s, 'booking_cancelled')).toEqual([]);

    // Onto a slot someone else has: nothing changes.
    await booked(s, other, slotAt(3, 10));
    const clash = await move(await offer(s, chat, slotAt(3, 10)), moved.booking.reference!);
    expect(clash.status).toBe('slot_taken');
    expect((await bookingOf(s, moved.booking.id)).status).toBe('confirmed');
  });
});

describe('another chat', () => {
  it('can’t see, confirm, cancel or move someone else’s booking', async () => {
    const s = await bookable('Turf Strangers');
    const [mine, theirs] = [await chatOf(s.shop), await chatOf(s.shop)];
    const booking = await booked(s, mine, slotAt(1, 13));
    const as = {
      tenantId: s.shop.tenantId,
      botId: s.shop.replyoBotId,
      chat: theirs,
      reference: booking.reference!,
    };
    expect((await confirmHold(h.db, as)).status).toBe('not_found');
    expect((await cancelByCustomer(h.db, as)).status).toBe('not_found');
    const label = await offer(s, theirs, slotAt(1, 15));
    expect((await moveBooking(h.db, { ...as, label })).status).toBe('not_found');
    expect(
      await myBookings(h.db, {
        tenantId: s.shop.tenantId,
        botId: s.shop.replyoBotId,
        contactId: theirs.contactId,
      }),
    ).toEqual([]);
    expect(
      (
        await myBookings(h.db, {
          tenantId: s.shop.tenantId,
          botId: s.shop.replyoBotId,
          contactId: mine.contactId,
        })
      ).map((r) => r.booking.id),
    ).toEqual([booking.id]);
    expect((await bookingOf(s, booking.id)).status).toBe('confirmed');
  });
});

describe('the team', () => {
  it('books by phone (source dashboard); a clash is slot_taken, outside the hours too unless asked', async () => {
    const s = await bookable('Turf Phone Bookings', {
      hours: {
        timezone: TZ,
        weekly: Object.fromEntries(
          ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['06:00', '22:00']]]),
        ),
      },
    });
    const chat = await chatOf(s.shop);
    await booked(s, chat, slotAt(1, 10));
    const base = {
      serviceId: s.serviceId,
      resourceId: s.resources[0]!.id,
      customerName: 'Walk-in Ravi',
    };
    const team = (startsAt: Date, extra: Record<string, unknown> = {}) =>
      createTeamBooking(
        h.db,
        s.shop.tenantId,
        s.shop.replyoBotId,
        { ...base, startsAt: startsAt.toISOString(), ...extra },
        null,
      );
    expect((await refused(team(new Date(slotAt(1, 10).getTime() + 30 * 60_000)))).code).toBe(
      'slot_taken',
    );
    const made = await team(slotAt(1, 12), {
      customerPhone: '98765 43210',
      note: 'Pays at the counter',
    });
    expect(made).toMatchObject({
      status: 'confirmed',
      source: 'dashboard',
      customerPhone: '+919876543210',
      phoneVerified: false,
      resourceName: 'Court 1',
      conversationId: null,
    });
    expect((await refused(team(slotAt(1, 22)))).code).toBe('outside_hours');
    expect((await team(slotAt(1, 22), { ignoreHours: true })).status).toBe('confirmed');
    // None of the chat's limits: a booking for the next half hour (inside the hour's minimum
    // notice), one past the 14-day window, and more than two for one customer are all fine.
    const soon = await team(new Date(Date.now() + 30 * 60_000), { ignoreHours: true });
    expect(soon.status).toBe('confirmed');
    expect((await team(slotAt(30, 12))).status).toBe('confirmed');
    expect((await refused(team(slotAt(1, 14), { customerName: '' }))).code).toBe('invalid_input');
    // A service switched off for the chat can still be booked by the team.
    await s.shop.query((tx) =>
      tx
        .update(schema.bookingServices)
        .set({ active: false })
        .where(eq(schema.bookingServices.id, s.serviceId)),
    );
    expect((await team(slotAt(1, 15))).status).toBe('confirmed');
    // Marking what happened: only once it started.
    expect(
      (
        await refused(
          markBookingStatus(h.db, s.shop.tenantId, s.shop.replyoBotId, made.id, 'completed'),
        )
      ).code,
    ).toBe('too_soon');
  });

  it('a block over bookings: has_bookings (with them), then cancelOverlapping tells each customer', async () => {
    const s = await bookable('Turf Rain');
    const chat = await chatOf(s.shop);
    const booking = await booked(s, chat, slotAt(2, 17));
    const block = {
      resourceId: s.resources[0]!.id,
      startsAt: slotAt(2, 16).toISOString(),
      endsAt: slotAt(2, 20).toISOString(),
      reason: 'Rain: the turf is flooded',
    };
    const error = await refused(
      createBlock(h.db, s.shop.tenantId, s.shop.replyoBotId, block, null),
    );
    expect(error.code).toBe('has_bookings');
    expect(error.bookings?.map((b) => b.id)).toEqual([booking.id]);
    expect((await bookingOf(s, booking.id)).status).toBe('confirmed');

    const done = await createBlock(
      h.db,
      s.shop.tenantId,
      s.shop.replyoBotId,
      { ...block, cancelOverlapping: true },
      null,
    );
    expect(done.result.block).toMatchObject({
      kind: 'block',
      status: 'confirmed',
      blockReason: block.reason,
      reference: null,
    });
    expect(done.result.cancelled).toEqual([
      expect.objectContaining({
        id: booking.id,
        status: 'cancelled',
        cancelledBy: 'team',
        customerNotified: true,
      }),
    ]);
    expect(await messageText(s, done.sends[0]!)).toContain('Reason: Rain: the turf is flooded.');
    // Nothing more can go on the block, and a second block over it clashes.
    const other = await chatOf(s.shop);
    expect((await hold(s, other, await offer(s, other, slotAt(2, 18)))).status).toBe('slot_taken');
    expect(
      (await refused(createBlock(h.db, s.shop.tenantId, s.shop.replyoBotId, block, null))).code,
    ).toBe('slot_taken');
    // Lifting the block frees the time again.
    await cancelByTeam(h.db, s.shop.tenantId, s.shop.replyoBotId, done.result.block.id, {});
    expect((await hold(s, other, await offer(s, other, slotAt(2, 18)))).status).toBe('held');
  });

  it('cancels a booking and says whether the customer could be told', async () => {
    const s = await bookable('Turf Team Cancel');
    const chat = await chatOf(s.shop);
    const booking = await booked(s, chat, slotAt(1, 9));
    // The customer blocked the bot: the app can't reach them.
    await s.shop.query((tx) =>
      tx.update(contacts).set({ blockedAt: new Date() }).where(eq(contacts.id, chat.contactId)),
    );
    const done = await cancelByTeam(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id, {
      reason: 'Coach is ill',
    });
    expect(done.result).toMatchObject({
      status: 'cancelled',
      cancelReason: 'Coach is ill',
      customerNotified: false,
    });
    expect(done.sends).toEqual([]);
  });
});

describe('the minute job', () => {
  it('expires holds that ran out, declines approvals nobody handled (telling the customer), clears old labels', async () => {
    const s = await bookable('Turf Sweep', { rules: { approvalRequired: true } });
    const [a, b, c] = [await chatOf(s.shop), await chatOf(s.shop), await chatOf(s.shop)];
    // Slots shown to c twenty minutes ago: their labels ran out five minutes ago.
    await offer(s, c, slotAt(4, 10), new Date(Date.now() - 20 * 60_000));
    const held = await hold(s, a, await offer(s, a, slotAt(2, 10)));
    if (held.status !== 'held') throw new Error(held.status);
    await s.shop.query((tx) =>
      tx
        .update(bookings)
        .set({ holdExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(bookings.id, held.booking.id)),
    );
    const waiting = await booked(s, b, slotAt(3, 10));
    // It now starts in 30 minutes: inside the minimum notice, and nobody approved it.
    const soon = new Date(Date.now() + 30 * 60_000);
    await s.shop.query((tx) =>
      tx
        .update(bookings)
        .set({
          startsAt: soon,
          endsAt: new Date(soon.getTime() + 3_600_000),
          busyUntil: new Date(soon.getTime() + 3_600_000),
        })
        .where(eq(bookings.id, waiting.id)),
    );
    const swept = await sweepBookings(
      { pool, db: h.db, logger: quietLogger },
      { onlyTenants: [s.shop.tenantId] },
    );
    expect(swept).toMatchObject({ expired: 1, declined: 1 });
    expect(swept.offersCleared).toBeGreaterThanOrEqual(1);
    expect((await bookingOf(s, held.booking.id)).status).toBe('expired');
    expect(await bookingOf(s, waiting.id)).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'system',
      customerNotified: true,
    });
    expect(swept.sends).toHaveLength(1);
    expect(await messageText(s, swept.sends[0]!.messageId)).toContain("couldn't accept");
    // Nothing left to do.
    expect(
      await sweepBookings(
        { pool, db: h.db, logger: quietLogger },
        { onlyTenants: [s.shop.tenantId] },
      ),
    ).toMatchObject({ expired: 0, declined: 0, offersCleared: 0 });
  });
});

describe('owners’ emails (the outbox)', () => {
  it('emails every owner once for a chat booking and once for a customer’s cancellation', async () => {
    const s = await bookable('Turf Emails');
    const email = `owner-${randomBytes(4).toString('hex')}@example.com`;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id',
      ['Meera', email],
    );
    await s.shop.query((tx) => addMember(tx, s.shop.tenantId, rows[0]!.id, 'owner'));
    const chat = await chatOf(s.shop);
    const booking = await booked(s, chat, slotAt(1, 19));
    await cancelByCustomer(h.db, {
      tenantId: s.shop.tenantId,
      botId: s.shop.replyoBotId,
      chat,
      reference: booking.reference!,
    });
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
        { onlyTenants: [s.shop.tenantId] },
      );
    await run();
    expect(sent.map((m) => [m.to, m.subject]).sort()).toEqual([
      [email, `Turf Emails: booking ${booking.reference} cancelled`],
      [email, `Turf Emails: new booking ${booking.reference}`],
    ]);
    const made = sent.find((m) => m.subject.includes('new booking'))!;
    expect(made.text).toContain('Asha booked 5-a-side');
    expect(made.text).toContain('Price: ₹1,200');
    expect(made.text).toContain('(Asia/Kolkata)');
    expect(made.text).toContain('https://app.replyo.example/bookings');
    await run();
    expect(sent).toHaveLength(2);
    const outbox = await s.shop.query((tx) =>
      tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.botId, s.shop.replyoBotId))),
    );
    expect(outbox.map((n) => n.status)).toEqual(['sent', 'sent']);
  });
});

describe('"delete my data" (§9)', () => {
  it('clears the name and phone of the person’s bookings; the slot stays as it was', async () => {
    const s = await bookable('Turf Erasure');
    const chat = await chatOf(s.shop);
    await says(s.shop, chat, 'for me, 98765 43210');
    const held = await hold(s, chat, await offer(s, chat, slotAt(1, 8)), { phone: '9876543210' });
    if (held.status !== 'held') throw new Error(held.status);
    await says(s.shop, chat, 'YES');
    await confirm(s, chat, held.booking.reference!);
    const [contact] = await s.shop.query((tx) =>
      tx.select().from(contacts).where(eq(contacts.id, chat.contactId)),
    );
    const { requestId } = await s.shop.query((tx) =>
      requestErasureIn(tx, {
        tenantId: s.shop.tenantId,
        contact: contact!,
        channelType: 'telegram',
        pepper: PEPPER,
        source: 'dashboard',
      }),
    );
    const done = await processErasure(
      h.db,
      { tenantId: s.shop.tenantId, requestId },
      { pepper: PEPPER },
    );
    expect(done).toMatchObject({ status: 'done', counts: { contacts: 1, bookings: 1 } });
    expect(await bookingOf(s, held.booking.id)).toMatchObject({
      status: 'confirmed',
      startsAt: held.booking.startsAt,
      reference: held.booking.reference,
      customerName: null,
      customerPhone: null,
      phoneVerified: false,
      contactId: null,
      conversationId: null,
    });
  });
});
