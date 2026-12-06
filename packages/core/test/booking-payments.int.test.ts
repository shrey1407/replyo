/**
 * Bookings' advances against a real PostgreSQL and the fake Razorpay (docs/BOOKINGS.md §11–§13):
 * the business's own keys (live ones refused), a payment link on YES, the payment believed only
 * from Razorpay's own API (here the worker's minute check; the webhook is in the api's tests),
 * links that run out, late and double payments, refunds by the rules of §11, refunds that keep
 * failing, approval then payment, and moves carrying the advance.
 */
import { randomBytes } from 'node:crypto';
import { createPool } from '@replyo/db';
import { eq } from 'drizzle-orm';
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
  cancelByCustomer,
  cancelByTeam,
  confirmHold,
  connectPaymentAccount,
  createRazorpayPaymentsClient,
  createResource,
  createService,
  createTeamBooking,
  disconnectPaymentAccount,
  holdSlot,
  instantOf,
  listBookings,
  localTime,
  moveBooking,
  offerSlots,
  PaymentAccountError,
  paymentsOf,
  RazorpayError,
  refundBooking,
  runSkillsHousekeeping,
  saveBookingSettings,
  setOpeningHours,
  settlePaymentWork,
  sweepBookingPayments,
  type AlertMailer,
  type PaymentServices,
  type ToolChat,
} from '../src/index.js';

const { bookingPaymentAccounts, bookings, conversations, messages, notifications } = schema;
const TZ = 'Asia/Kolkata';
const ALL_DAY = {
  timezone: TZ,
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '24:00']]]),
  ),
};

let h: Harness;
let services: PaymentServices;
const pool = createPool(testUrls.app, {
  applicationName: 'test-booking-payments',
  max: 2,
  onError: () => {},
});
let personCounter = 890_000_000;
const newPerson = (): Person => ({ userId: (personCounter += 1), languageCode: 'en' });

beforeAll(async () => {
  h = await createHarness();
  services = { keyring: h.deps.keyring, razorpayBaseUrl: `${h.telegram.root}/razorpay` };
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

const fake = () => h.telegram.razorpay;
/** A test key id of the fake's shape, built at runtime (no key-shaped literal in the repo). */
const newKeyId = () => `rzp_test_${randomBytes(9).toString('hex')}`;
const newSecret = () => `secret-${randomBytes(8).toString('hex')}`;

/** A start on the business's clock: `days` from today, at `hour`. */
const slotAt = (days: number, hour: number) =>
  instantOf(addDays(localTime(new Date(), TZ).date, days), hour * 60, TZ);
/** A start `hours` whole hours from the next one: inside the day, past the minimum notice. */
const hoursAhead = (hours: number) => {
  const local = localTime(new Date(), TZ);
  return instantOf(local.date, (Math.floor(local.minutes / 60) + 1 + hours) * 60, TZ);
};

interface Shop {
  shop: TestBusiness;
  resourceId: string;
  serviceId: string;
  keyId?: string;
}

/** A bot taking bookings, open all day, one court; a 60-minute game at ₹1,200, ₹500 ahead. */
async function turf(
  name: string,
  options: { rules?: Record<string, unknown>; connect?: boolean } = {},
): Promise<Shop> {
  const shop = await h.business(name);
  await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, ALL_DAY);
  await saveBookingSettings(h.db, shop.tenantId, shop.replyoBotId, {
    enabled: true,
    windowDays: 14,
    minNoticeMinutes: 60,
    holdMinutes: 10,
    cancelDeadlineMinutes: 120,
    maxActivePerCustomer: 3,
    approvalRequired: false,
    refundDeadlineMinutes: 1_440,
    ...options.rules,
  });
  const court = await createResource(h.db, shop.tenantId, shop.replyoBotId, {
    name: 'Turf A',
    hours: null,
  });
  const service = await createService(h.db, shop.tenantId, shop.replyoBotId, {
    name: '5-a-side',
    durationMinutes: 60,
    stepMinutes: 60,
    bufferMinutes: 0,
    pricePaise: 120_000,
    resourceIds: [court.id],
    advance: { kind: 'fixed', value: 50_000 },
  });
  const s: Shop = { shop, resourceId: court.id, serviceId: service.id };
  if (options.connect !== false) s.keyId = await connect(s);
  return s;
}

/** Connects a test key of the fake Razorpay as the business's own account. */
async function connect(s: Shop): Promise<string> {
  const keyId = newKeyId();
  await connectPaymentAccount(
    h.db,
    s.shop.tenantId,
    { keyId, keySecret: newSecret(), webhookSecret: newSecret() },
    { services, userId: null, apiBaseUrl: 'https://api.replyo.example' },
  );
  return keyId;
}

async function chatOf(business: TestBusiness): Promise<ToolChat & { person: Person }> {
  const person = newPerson();
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((m) => String(m.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  const result = await business.receive(textUpdate('I want to book', person), { ai: false });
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

const says = (s: Shop, chat: { person: Person }, text: string) =>
  s.shop.receive(textUpdate(text, chat.person), { ai: false });

async function offer(s: Shop, chat: ToolChat, startsAt: Date): Promise<string> {
  const [label] = await s.shop.query((tx) =>
    offerSlots(tx, {
      tenantId: s.shop.tenantId,
      conversationId: chat.conversationId,
      serviceId: s.serviceId,
      slots: [{ startsAt, resourceIds: [s.resourceId] }],
      now: new Date(),
    }),
  );
  return label!;
}

const input = (s: Shop, chat: ToolChat, reference: string) => ({
  tenantId: s.shop.tenantId,
  botId: s.shop.replyoBotId,
  chat,
  reference,
});

/** Held, a yes, confirmed: with an advance, a booking waiting for its payment. */
async function waiting(s: Shop, chat: ToolChat & { person: Person }, startsAt: Date) {
  const held = await holdSlot(h.db, {
    tenantId: s.shop.tenantId,
    botId: s.shop.replyoBotId,
    chat,
    label: await offer(s, chat, startsAt),
  });
  if (held.status !== 'held') throw new Error(`could not hold: ${held.status}`);
  await says(s, chat, 'YES');
  const done = await confirmHold(h.db, {
    ...input(s, chat, held.booking.reference!),
    payments: services,
  });
  if (done.status !== 'pending_payment' && done.status !== 'pending_approval') {
    throw new Error(`could not confirm: ${done.status}`);
  }
  return done.booking;
}

const sweep = (s: Shop) =>
  sweepBookingPayments(
    { pool, db: h.db, services, logger: quietLogger },
    { onlyTenants: [s.shop.tenantId] },
  );

/** Paid on the fake's page, and believed at the next minute check. */
async function paid(s: Shop, chat: ToolChat & { person: Person }, startsAt: Date) {
  const booking = await waiting(s, chat, startsAt);
  await fake().payLink(booking.paymentLinkId!);
  await sweep(s);
  return bookingOf(s, booking.id);
}

const bookingOf = async (s: Shop, id: string) =>
  (await s.shop.query((tx) => tx.select().from(bookings).where(eq(bookings.id, id))))[0]!;

const textOf = async (s: Shop, id: string) =>
  (await s.shop.query((tx) => tx.select().from(messages).where(eq(messages.id, id))))[0]?.text;

/** Lets the payment hold run out on Replyo's side (Razorpay's link is expired separately). */
const holdRunsOut = (s: Shop, id: string) =>
  s.shop.query((tx) =>
    tx
      .update(bookings)
      .set({ holdExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(bookings.id, id)),
  );

const refusedWith = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof PaymentAccountError) return err.code;
    throw err;
  }
  throw new Error('it was not refused');
};

describe('the business’s own Razorpay (§11)', () => {
  it('connects test keys only: live keys refused, wrong keys rejected, secrets sealed', async () => {
    const s = await turf('Turf Keys', { connect: false });
    const connectWith = (keyId: string, keySecret: string) =>
      connectPaymentAccount(
        h.db,
        s.shop.tenantId,
        { keyId, keySecret, webhookSecret: 'the-webhook-secret' },
        { services, userId: null, apiBaseUrl: 'https://api.replyo.example' },
      );
    const live = `rzp_live_${randomBytes(8).toString('hex')}`;
    expect(await refusedWith(connectWith(live, newSecret()))).toBe('live_keys');
    expect(await refusedWith(connectWith('pk_test_123456', newSecret()))).toBe('invalid_input');
    // A key Razorpay knows, with another secret: one harmless call, and Razorpay says no.
    const keyId = newKeyId();
    const secret = newSecret();
    fake().addAccount(keyId, secret);
    expect(await refusedWith(connectWith(keyId, newSecret()))).toBe('keys_rejected');
    expect(await s.shop.query((tx) => tx.select().from(bookingPaymentAccounts))).toEqual([]);

    const view = await connectWith(keyId, secret);
    expect(view).toMatchObject({
      connected: true,
      provider: 'razorpay',
      keyId: `rzp_test_••••${keyId.slice(-4)}`,
      mode: 'test',
      status: 'ok',
    });
    expect(view.webhookUrl).toMatch(
      /^https:\/\/api\.replyo\.example\/webhooks\/razorpay\/bookings\/[A-Za-z0-9_-]{16,}$/,
    );
    // The tenant's ID is never in the address; the secrets are never stored as they were typed.
    expect(view.webhookUrl).not.toContain(s.shop.tenantId);
    const [row] = await s.shop.query((tx) => tx.select().from(bookingPaymentAccounts));
    expect(row!.keySecretCiphertext.toString('utf8')).not.toContain(secret);
    expect(row!.webhookSecretCiphertext.toString('utf8')).not.toContain('the-webhook-secret');
    // New keys keep the same webhook address.
    const again = await connectWith(keyId, secret);
    expect(again.webhookUrl).toBe(view.webhookUrl);

    const gone = await disconnectPaymentAccount(
      h.db,
      s.shop.tenantId,
      'https://api.replyo.example',
    );
    expect(gone).toMatchObject({ connected: false, keyId: null, webhookUrl: null });
  });

  it('a service with an advance can’t be held while no Razorpay is connected', async () => {
    const s = await turf('Turf No Razorpay', { connect: false });
    const chat = await chatOf(s.shop);
    const label = await offer(s, chat, slotAt(2, 10));
    const hold = () =>
      holdSlot(h.db, { tenantId: s.shop.tenantId, botId: s.shop.replyoBotId, chat, label });
    expect((await hold()).status).toBe('payments_unavailable');
    await connect(s);
    const held = await hold();
    expect(held.status === 'held' && held.booking).toMatchObject({
      status: 'held',
      pricePaise: 120_000,
      advancePaise: 50_000,
      paymentStatus: 'none',
    });
  });
});

describe('a yes, a payment link, a payment (§12)', () => {
  it('yes makes a link; paid, the minute check confirms it and tells the customer', async () => {
    const s = await turf('Turf Pay');
    const chat = await chatOf(s.shop);
    const startsAt = slotAt(3, 18);
    const booking = await waiting(s, chat, startsAt);
    expect(booking).toMatchObject({ status: 'pending_payment', paymentStatus: 'awaiting' });
    // Held while the link lives: Razorpay's 15 minutes and one for clocks, over the 10 held.
    const minutes = (booking.holdExpiresAt!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(15);
    expect(minutes).toBeLessThanOrEqual(16);
    const link = fake().paymentLinks.get(booking.paymentLinkId!)!;
    expect(link).toMatchObject({
      amount: 50_000,
      status: 'created',
      reference_id: booking.reference,
      notes: { replyo_booking: booking.id, replyo_account: s.shop.tenantId },
      notify: { sms: false, email: false },
      account: s.keyId,
    });
    expect(booking.paymentLinkUrl).toBe(link.short_url);
    // Busy while it waits: nobody else can hold the slot.
    const other = await chatOf(s.shop);
    const theirs = await holdSlot(h.db, {
      tenantId: s.shop.tenantId,
      botId: s.shop.replyoBotId,
      chat: other,
      label: await offer(s, other, startsAt),
    });
    expect(theirs.status).toBe('slot_taken');
    // Saying yes again shows the same link: one link per booking.
    const again = await confirmHold(h.db, {
      ...input(s, chat, booking.reference!),
      payments: services,
    });
    expect(again).toMatchObject({ status: 'pending_payment', already: true });

    await fake().payLink(booking.paymentLinkId!);
    const swept = await sweep(s);
    expect(swept.linksChecked).toBe(1);
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
      holdExpiresAt: null,
    });
    expect((await bookingOf(s, booking.id)).paidAt).toBeInstanceOf(Date);
    expect(swept.sends).toHaveLength(1);
    expect(await textOf(s, swept.sends[0]!.messageId)).toContain('Paid ₹500. Booked!');
    const payments = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    expect(payments).toEqual([
      expect.objectContaining({ status: 'captured', amountPaise: 50_000 }),
    ]);
    // The owners hear once it is booked, not before.
    const told = await s.shop.query((tx) =>
      tx.select().from(notifications).where(eq(notifications.subjectId, booking.id)),
    );
    expect(told.map((n) => n.kind)).toEqual(['booking_new']);
    // Believed once: the next minute changes nothing.
    expect((await sweep(s)).sends).toEqual([]);
    expect(await s.shop.query((tx) => paymentsOf(tx, booking.id))).toHaveLength(1);
  });

  it('a link that runs out unpaid lets the slot go, and the customer is told', async () => {
    const s = await turf('Turf Expiry');
    const chat = await chatOf(s.shop);
    const startsAt = slotAt(2, 9);
    const booking = await waiting(s, chat, startsAt);
    await holdRunsOut(s, booking.id);
    // Razorpay still takes payments on it (its clock is behind ours): it is closed first.
    const swept = await sweep(s);
    expect(fake().paymentLinks.get(booking.paymentLinkId!)!.status).toBe('cancelled');
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'expired',
      paymentStatus: 'none',
    });
    expect(await textOf(s, swept.sends[0]!.messageId)).toContain('The time to pay the advance for');
    // The slot is free again.
    const other = await chatOf(s.shop);
    const theirs = await holdSlot(h.db, {
      tenantId: s.shop.tenantId,
      botId: s.shop.replyoBotId,
      chat: other,
      label: await offer(s, other, startsAt),
    });
    expect(theirs.status).toBe('held');
    // Hidden from the calendar like any hold that ran out: no money moved.
    const range = { from: addHours(startsAt, -1), to: addHours(startsAt, 2) };
    const listed = await listBookings(h.db, s.shop.tenantId, s.shop.replyoBotId, range);
    expect(listed.map((b) => b.id)).not.toContain(booking.id);
  });

  it('a late payment books the slot again while it is free, and is refunded once it is taken', async () => {
    const s = await turf('Turf Late');
    // Free: the payment was on its way when the link ran out.
    const a = await chatOf(s.shop);
    const freeSlot = slotAt(4, 10);
    const first = await waiting(s, a, freeSlot);
    await fake().expireLink(first.paymentLinkId!);
    await holdRunsOut(s, first.id);
    await sweep(s);
    expect((await bookingOf(s, first.id)).status).toBe('expired');
    await fake().payLink(first.paymentLinkId!, { late: true });
    const late = await sweep(s);
    expect(await bookingOf(s, first.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });
    expect(await textOf(s, late.sends[0]!.messageId)).toContain('Paid ₹500. Booked!');

    // Taken: the team booked the slot by phone meanwhile.
    const b = await chatOf(s.shop);
    const takenSlot = slotAt(4, 12);
    const second = await waiting(s, b, takenSlot);
    await fake().expireLink(second.paymentLinkId!);
    await holdRunsOut(s, second.id);
    await sweep(s);
    await createTeamBooking(
      h.db,
      s.shop.tenantId,
      s.shop.replyoBotId,
      {
        serviceId: s.serviceId,
        resourceId: s.resourceId,
        startsAt: takenSlot.toISOString(),
        customerName: 'Walk-in',
      },
      null,
    );
    await fake().payLink(second.paymentLinkId!, { late: true });
    const refunded = await sweep(s);
    expect(refunded.refunds.refunded).toBe(1);
    expect(await bookingOf(s, second.id)).toMatchObject({
      status: 'expired',
      paymentStatus: 'refunded',
    });
    const [payment] = await s.shop.query((tx) => paymentsOf(tx, second.id));
    expect(payment).toMatchObject({
      status: 'refunded',
      refundReason: 'slot_taken',
      refundedPaise: 50_000,
    });
    expect([...fake().refunds.values()].map((r) => r.payment_id)).toContain(
      payment!.providerPaymentId,
    );
    const told = await textOf(s, refunded.sends[0]!.messageId);
    expect(told).toContain('came after the slot had gone to someone else');
    expect(told).toContain('Free times:');
    // Money moved on it: the calendar shows it, though it expired.
    const range = { from: addHours(takenSlot, -1), to: addHours(takenSlot, 2) };
    const listed = await listBookings(h.db, s.shop.tenantId, s.shop.replyoBotId, range);
    expect(listed.find((x) => x.id === second.id)).toMatchObject({
      status: 'expired',
      paymentStatus: 'refunded',
    });
  });

  it('a second payment for a booking already paid is refunded in full', async () => {
    const s = await turf('Turf Twice');
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, slotAt(5, 10));
    expect(booking.paymentStatus).toBe('paid');
    await fake().payLink(booking.paymentLinkId!, { again: true });
    const swept = await sweep(s);
    expect(swept.refunds.refunded).toBe(1);
    const payments = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    expect(payments.map((p) => [p.status, p.refundReason])).toEqual([
      ['captured', null],
      ['refunded', 'double_payment'],
    ]);
    // Still booked and paid, once.
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });
    expect(await textOf(s, swept.sends[0]!.messageId)).toContain(
      'was already paid, so your second payment of ₹500 is being refunded in full',
    );
  });

  it('watches for late money for half an hour after the payment, not after later edits', async () => {
    const s = await turf('Turf Half Hour');
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, slotAt(5, 12));
    const lateChecks = async () =>
      (
        await pool.query<{ id: string }>(
          `SELECT id FROM booking_payments_work(200, $1::uuid[]) WHERE kind = 'check_late'`,
          [[s.shop.tenantId]],
        )
      ).rows.map((row) => row.id);
    const paidAgo = (minutes: number) =>
      s.shop.query((tx) =>
        tx
          .update(schema.bookings)
          .set({ paidAt: new Date(Date.now() - minutes * 60_000) })
          .where(eq(schema.bookings.id, booking.id)),
      );
    // Paid 10 minutes ago: still watched.
    await paidAgo(10);
    expect(await lateChecks()).toContain(booking.id);
    // Paid 40 minutes ago, though the row changed just now (as a reminder changes it): not.
    await paidAgo(40);
    expect(await lateChecks()).not.toContain(booking.id);
  });
});

describe('refunds by the rules of §11', () => {
  it('a customer cancelling before the refund deadline gets the advance back', async () => {
    const s = await turf('Turf Early Cancel');
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, slotAt(4, 15));
    const done = await cancelByCustomer(h.db, input(s, chat, booking.reference!));
    expect(done).toMatchObject({ status: 'cancelled', refundPaise: 50_000 });
    if (done.status !== 'cancelled') return;
    expect(done.booking.paymentStatus).toBe('refund_pending');
    await settlePaymentWork(h.db, s.shop.tenantId, done.payments ?? [], services);
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'customer',
      paymentStatus: 'refunded',
    });
    const [payment] = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    expect(payment).toMatchObject({ status: 'refunded', refundReason: 'customer_cancelled' });
  });

  it('after the refund deadline: warned first, then cancelled with the advance kept', async () => {
    const s = await turf('Turf Late Cancel');
    const chat = await chatOf(s.shop);
    // Inside the day: past the 24-hour refund deadline, before the 2-hour cancel deadline.
    const booking = await paid(s, chat, hoursAhead(4));
    const warned = await cancelByCustomer(h.db, input(s, chat, booking.reference!));
    expect(warned).toMatchObject({ status: 'keeps_advance', advancePaise: 50_000 });
    expect((await bookingOf(s, booking.id)).status).toBe('confirmed');
    // Asked again in the same breath: still only a warning.
    expect((await cancelByCustomer(h.db, input(s, chat, booking.reference!))).status).toBe(
      'keeps_advance',
    );
    await says(s, chat, 'yes, cancel it anyway');
    const done = await cancelByCustomer(h.db, input(s, chat, booking.reference!));
    expect(done).toMatchObject({ status: 'cancelled', keptPaise: 50_000 });
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'kept',
    });
    const [payment] = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    expect(payment!.status).toBe('captured');
  });

  it('the team cancelling refunds in full, and the customer is told', async () => {
    const s = await turf('Turf Team Refund');
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, hoursAhead(3));
    const done = await cancelByTeam(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id, {
      reason: 'Floodlights broken',
    });
    expect(done.payments).toEqual([{ kind: 'refund', paymentId: expect.any(String) as string }]);
    expect(await textOf(s, done.sends[0]!)).toContain(
      'Your advance of ₹500 is being refunded in full',
    );
    await settlePaymentWork(h.db, s.shop.tenantId, done.payments, services);
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'refunded',
    });
  });

  it('a refund that keeps failing is retried, then the owners are emailed; the team can try again', async () => {
    const s = await turf('Turf Refund Fails');
    const email = `owner-${randomBytes(4).toString('hex')}@example.com`;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id',
      ['Meera', email],
    );
    await s.shop.query((tx) => addMember(tx, s.shop.tenantId, rows[0]!.id, 'owner'));
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, slotAt(6, 11));
    fake().accounts.get(s.keyId!)!.failRefunds = 99;
    const done = await cancelByTeam(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id, {});
    await settlePaymentWork(h.db, s.shop.tenantId, done.payments, services);
    expect((await bookingOf(s, booking.id)).paymentStatus).toBe('refund_pending');
    // Four more tries, each once its wait has passed.
    for (let i = 0; i < 4; i += 1) {
      await s.shop.query((tx) =>
        tx
          .update(schema.bookingPayments)
          .set({ nextRefundAt: new Date(Date.now() - 1_000) })
          .where(eq(schema.bookingPayments.bookingId, booking.id)),
      );
      await sweep(s);
    }
    const [payment] = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    expect(payment).toMatchObject({ status: 'refund_failed', refundAttempts: 5 });
    expect(payment!.lastError).toContain('not have enough balance');
    expect((await bookingOf(s, booking.id)).paymentStatus).toBe('refund_failed');

    // The owners hear, once.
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
    await run();
    const failed = sent.filter((m) => m.subject.includes('refund'));
    expect(failed.map((m) => [m.to, m.subject])).toEqual([
      [email, `Turf Refund Fails: a refund for booking ${booking.reference} failed`],
    ]);
    expect(failed[0]!.text).toContain('refund ₹500');

    // Razorpay takes it now: "Refund advance" in the dashboard tries again.
    fake().accounts.get(s.keyId!)!.failRefunds = 0;
    const again = await refundBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id);
    await settlePaymentWork(h.db, s.shop.tenantId, again.payments, services);
    expect((await bookingOf(s, booking.id)).paymentStatus).toBe('refunded');
    const [after] = await s.shop.query((tx) => paymentsOf(tx, booking.id));
    // The reason it was owed stays: the team cancelled.
    expect(after).toMatchObject({ status: 'refunded', refundReason: 'team_cancelled' });
  });

  it('the team refunds a kept advance (a no-show, a late cancellation) on purpose', async () => {
    const s = await turf('Turf Goodwill');
    const chat = await chatOf(s.shop);
    const booking = await paid(s, chat, slotAt(6, 15));
    const done = await refundBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id);
    await settlePaymentWork(h.db, s.shop.tenantId, done.payments, services);
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'refunded',
    });
    const nothingLeft = refundBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id);
    await expect(nothingLeft).rejects.toMatchObject({ code: 'nothing_to_refund' });
  });
});

describe('approval, then payment (§12)', () => {
  it('the link goes when the team approves, living until the start minus the notice', async () => {
    const s = await turf('Turf Approve Pay', { rules: { approvalRequired: true } });
    const chat = await chatOf(s.shop);
    const startsAt = hoursAhead(5);
    const booking = await waiting(s, chat, startsAt);
    // Waiting for the owner first: no link yet.
    expect(booking).toMatchObject({ status: 'pending_approval', paymentLinkId: null });
    const approved = await approveBooking(
      h.db,
      s.shop.tenantId,
      s.shop.replyoBotId,
      booking.id,
      services,
    );
    expect(approved.result).toMatchObject({
      status: 'pending_payment',
      paymentStatus: 'awaiting',
      customerNotified: true,
    });
    const now = await bookingOf(s, booking.id);
    // Until the start minus the minimum notice (60 minutes).
    expect(now.holdExpiresAt!.getTime()).toBe(startsAt.getTime() - 60 * 60_000);
    const told = await textOf(s, approved.sends[0]!);
    expect(told).toContain('accepted your booking');
    expect(told).toContain(now.paymentLinkUrl!);
    // A second tap changes nothing.
    const again = await approveBooking(
      h.db,
      s.shop.tenantId,
      s.shop.replyoBotId,
      booking.id,
      services,
    );
    expect(again.sends).toEqual([]);

    await fake().payLink(now.paymentLinkId!);
    await sweep(s);
    expect(await bookingOf(s, booking.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });
  });

  it('without Razorpay connected, approving a booking that takes an advance is refused', async () => {
    const s = await turf('Turf Approve No Pay', { rules: { approvalRequired: true } });
    const chat = await chatOf(s.shop);
    const booking = await waiting(s, chat, slotAt(3, 12));
    await disconnectPaymentAccount(h.db, s.shop.tenantId, 'https://api.replyo.example');
    await expect(
      approveBooking(h.db, s.shop.tenantId, s.shop.replyoBotId, booking.id, services),
    ).rejects.toMatchObject({ code: 'payments_unavailable' });
    expect((await bookingOf(s, booking.id)).status).toBe('pending_approval');
  });
});

describe('moving a booking with an advance', () => {
  it('waiting for its payment it can’t move; paid, the advance goes with it', async () => {
    const s = await turf('Turf Move Paid');
    const chat = await chatOf(s.shop);
    const pending = await waiting(s, chat, slotAt(7, 10));
    const move = (reference: string, startsAt: Date) =>
      offer(s, chat, startsAt).then((label) =>
        moveBooking(h.db, { ...input(s, chat, reference), label }),
      );
    expect((await move(pending.reference!, slotAt(7, 12))).status).toBe('payment_pending');

    await fake().payLink(pending.paymentLinkId!);
    await sweep(s);
    const moved = await move(pending.reference!, slotAt(7, 14));
    expect(moved.status).toBe('moved');
    if (moved.status !== 'moved') return;
    expect(moved.booking).toMatchObject({
      status: 'confirmed',
      advancePaise: 50_000,
      paymentStatus: 'paid',
      movedFrom: pending.id,
    });
    expect(moved.old).toMatchObject({ status: 'cancelled', paymentStatus: 'none' });
    expect(await s.shop.query((tx) => paymentsOf(tx, moved.booking.id))).toHaveLength(1);
    // Cancelled from its new time (well before the deadline): the one payment comes back.
    const done = await cancelByCustomer(h.db, input(s, chat, moved.booking.reference!));
    expect(done).toMatchObject({ status: 'cancelled', refundPaise: 50_000 });
  });
});

describe('the fake Razorpay keeps Razorpay’s limits', () => {
  it('refuses a link under ₹1, one living less than 15 minutes, a reference used twice, and another account’s link', async () => {
    const keyId = newKeyId();
    const client = createRazorpayPaymentsClient({
      baseUrl: `${h.telegram.root}/razorpay`,
      keyId,
      keySecret: newSecret(),
    });
    const link = (amountPaise: number, minutes: number, referenceId: string) =>
      client.createPaymentLink({
        amountPaise,
        description: 'Test',
        referenceId,
        expireBy: new Date(Date.now() + minutes * 60_000),
        notes: {},
      });
    const refusal = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (err) {
        if (err instanceof RazorpayError) return err.message;
        throw err;
      }
      return 'accepted';
    };
    expect(await refusal(link(99, 20, 'BK-AAAA'))).toContain('amount should be minimum 100');
    expect(await refusal(link(100, 10, 'BK-AAAA'))).toContain('atleast 15 minutes in future');
    const made = await link(100, 16, 'BK-AAAA');
    expect(made).toMatchObject({ status: 'created', amount: 100 });
    expect(await refusal(link(100, 16, 'BK-AAAA'))).toContain('reference ID already attempted');
    const other = createRazorpayPaymentsClient({
      baseUrl: `${h.telegram.root}/razorpay`,
      keyId: newKeyId(),
      keySecret: newSecret(),
    });
    expect(await refusal(other.fetchPaymentLink(made.id))).toContain('does not exist');
    expect((await client.findPaymentLinks('BK-AAAA')).map((l) => l.id)).toEqual([made.id]);
  });
});

function addHours(at: Date, hours: number) {
  return new Date(at.getTime() + hours * 3_600_000);
}
