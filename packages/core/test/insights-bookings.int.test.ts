/**
 * Insights' Bookings section (docs/BOOKINGS.md §16) on a known set of bookings: what was made
 * (in a chat, by the team), cancelled (by whom; moves aside), marked, how full each resource was
 * (open minutes less blocks, booked minutes inside them), by hour of the day, per bot, and the
 * CSV. Everything is placed on days before today on Kolkata's clock, so the time the test runs
 * never matters. The maths on its own: bookings-occupancy.test.ts.
 */
import { addDays, instantOf, localTime } from '@replyo/core';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness } from '../../../test/harness.js';
import { createTestBot } from '../../../test/tenants.js';
import {
  bookingsCsv,
  bookingsReport,
  createResource,
  createService,
  newReference,
  saveBookingSettings,
  setOpeningHours,
} from '../src/index.js';

const { bookingPayments, bookingResources, bookings } = schema;
const TZ = 'Asia/Kolkata';
const daily = (from: string, to: string) => ({
  timezone: TZ,
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [[from, to]]]),
  ),
});

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

const today = () => localTime(new Date(), TZ).date;
/** `days` from today (negative: before), at "HH:MM" on Kolkata's clock. */
const on = (days: number, time: string) =>
  instantOf(addDays(today(), days), Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), TZ);

describe('the Bookings section of Insights (§16)', () => {
  it('counts a known week of bookings, and how full each resource was', async () => {
    const shop = await h.business('Report Turf');
    const { tenantId } = shop;
    const botId = shop.replyoBotId;
    await setOpeningHours(h.db, tenantId, botId, daily('06:00', '22:00'));
    await saveBookingSettings(h.db, tenantId, botId, {
      enabled: true,
      windowDays: 14,
      minNoticeMinutes: 60,
      holdMinutes: 10,
      cancelDeadlineMinutes: 120,
      maxActivePerCustomer: 2,
      approvalRequired: true,
    });
    const court1 = await createResource(h.db, tenantId, botId, { name: 'Court 1', hours: null });
    // Its own hours: mornings only.
    const court2 = await createResource(h.db, tenantId, botId, {
      name: 'Court 2',
      hours: daily('06:00', '10:00'),
    });
    await createService(h.db, tenantId, botId, {
      name: 'Match',
      durationMinutes: 60,
      stepMinutes: 60,
      bufferMinutes: 0,
      pricePaise: 50_000,
      resourceIds: [court1.id, court2.id],
    });
    // Both courts were there long before the period.
    await shop.query((tx) =>
      tx
        .update(bookingResources)
        .set({ createdAt: on(-40, '00:00') })
        .where(inArray(bookingResources.id, [court1.id, court2.id])),
    );

    const add = (
      fields: Partial<typeof bookings.$inferInsert> & { startsAt: Date; endsAt: Date },
    ) =>
      shop.query(async (tx) => {
        const kind = fields.kind ?? 'booking';
        const [row] = await tx
          .insert(bookings)
          .values({
            tenantId,
            botId,
            kind,
            status: 'confirmed',
            resourceId: court1.id,
            busyUntil: fields.endsAt,
            source: 'chat',
            ...(kind === 'booking'
              ? { reference: newReference(), serviceName: 'Match', pricePaise: 50_000 }
              : { blockReason: 'Maintenance', source: 'dashboard' as const }),
            ...fields,
          })
          .returning();
        return row!;
      });
    const cancelled = (by: 'customer' | 'team' | 'system', at: Date) => ({
      status: 'cancelled' as const,
      cancelledAt: at,
      cancelledBy: by,
    });

    // Court 1.
    await add({
      startsAt: on(-1, '18:00'),
      endsAt: on(-1, '19:00'),
      status: 'completed',
      createdAt: on(-3, '10:00'),
    });
    await add({
      startsAt: on(-1, '19:00'),
      endsAt: on(-1, '20:00'),
      status: 'no_show',
      source: 'dashboard',
      createdAt: on(-1, '09:00'),
    });
    // Made before the period, still not marked.
    await add({ startsAt: on(-2, '10:00'), endsAt: on(-2, '11:30'), createdAt: on(-10, '10:00') });
    await add({
      startsAt: on(-3, '12:00'),
      endsAt: on(-3, '13:00'),
      ...cancelled('customer', on(-4, '08:00')),
      createdAt: on(-5, '08:00'),
    });
    // A move: one booking made, no cancellation.
    const old = await add({
      startsAt: on(-2, '15:00'),
      endsAt: on(-2, '16:00'),
      ...cancelled('customer', on(-3, '09:00')),
      cancelReason: 'Moved to BK-ABCD',
      createdAt: on(-4, '09:00'),
    });
    await add({
      startsAt: on(-2, '17:00'),
      endsAt: on(-2, '18:00'),
      movedFrom: old.id,
      createdAt: on(-3, '09:00'),
    });
    // Declined by the team; not approved in time (Replyo).
    await add({
      startsAt: on(2, '10:00'),
      endsAt: on(2, '11:00'),
      ...cancelled('team', on(-1, '12:00')),
      cancelReason: 'Declined',
      createdAt: on(-2, '12:00'),
    });
    await add({
      startsAt: on(-1, '08:00'),
      endsAt: on(-1, '09:00'),
      ...cancelled('system', on(-1, '07:00')),
      createdAt: on(-2, '07:00'),
    });
    // A time someone picked and never confirmed.
    await add({
      startsAt: on(-1, '12:00'),
      endsAt: on(-1, '13:00'),
      status: 'expired',
      holdExpiresAt: on(-1, '11:10'),
      createdAt: on(-1, '11:00'),
    });
    // Before the period; and made today, for later (made, but not this period's time).
    await add({
      startsAt: on(-9, '10:00'),
      endsAt: on(-9, '11:00'),
      status: 'completed',
      createdAt: on(-12, '10:00'),
    });
    await add({
      startsAt: on(3, '10:00'),
      endsAt: on(3, '11:00'),
      createdAt: new Date(Date.now() - 60_000),
    });
    // The owner closed it for two hours one morning.
    await add({ kind: 'block', startsAt: on(-2, '06:00'), endsAt: on(-2, '08:00') });

    // Court 2: a two-hour booking, only one hour of it within the court's own hours.
    await add({
      resourceId: court2.id,
      startsAt: on(-1, '09:00'),
      endsAt: on(-1, '11:00'),
      status: 'completed',
      source: 'dashboard',
      createdAt: on(-2, '09:00'),
    });

    // Another bot of the account, with a booking of its own.
    const other = await createTestBot(h.db, tenantId, { name: 'Other Desk' });
    const room = await createResource(h.db, tenantId, other, { name: 'Room', hours: null });
    await shop.query((tx) =>
      tx.insert(bookings).values({
        tenantId,
        botId: other,
        kind: 'booking',
        status: 'confirmed',
        reference: newReference(),
        serviceName: 'Meeting',
        pricePaise: 0,
        resourceId: room.id,
        startsAt: on(-1, '10:00'),
        endsAt: on(-1, '11:00'),
        busyUntil: on(-1, '11:00'),
        source: 'dashboard',
        createdAt: on(-2, '10:00'),
      }),
    );

    const report = await bookingsReport(h.db, tenantId, { days: 7, botId });
    expect(report).toMatchObject({
      timezone: TZ,
      days: 7,
      from: addDays(today(), -6),
      to: today(),
      made: { chat: 6, team: 2 },
      cancelled: { customer: 1, team: 1, system: 1 },
      noShows: 1,
      completed: 2,
      notMarked: 2,
      advance: null,
    });
    const [one, two] = report.resources;
    expect(one).toMatchObject({
      name: 'Court 1',
      botId,
      openMinutes: 7 * 16 * 60 - 120,
      blockedMinutes: 120,
      bookedMinutes: 60 + 60 + 90 + 60,
      madeInChat: 6,
      madeByTeam: 1,
      cancelledByCustomer: 1,
      cancelledByTeam: 1,
      cancelledBySystem: 1,
      noShows: 1,
      completed: 1,
      notMarked: 2,
    });
    expect(two).toMatchObject({
      name: 'Court 2',
      openMinutes: 7 * 4 * 60,
      bookedMinutes: 60,
      madeByTeam: 1,
      completed: 1,
    });
    expect(report.openMinutes).toBe(one!.openMinutes + two!.openMinutes);
    expect(report.bookedMinutes).toBe(330);
    // Hours of the day, both courts together.
    expect(report.byHour[18]).toEqual({
      hour: 18,
      openMinutes: 7 * 60,
      bookedMinutes: 60,
      bookings: 1,
    });
    expect(report.byHour[9]).toEqual({
      hour: 9,
      openMinutes: 2 * 7 * 60,
      bookedMinutes: 60,
      bookings: 1,
    });
    expect(report.byHour[6]!.openMinutes).toBe(2 * 7 * 60 - 60);
    expect(report.byHour[11]).toMatchObject({ bookedMinutes: 30, bookings: 0 });
    expect(report.byHour[22]!.openMinutes).toBe(0);
    expect(report.definitions.full).toContain('less the blocks');

    // Every bot: the other one's resource and booking too.
    const all = await bookingsReport(h.db, tenantId, { days: 7 });
    expect(all.made).toEqual({ chat: 6, team: 3 });
    expect(all.resources.map((r) => r.name)).toEqual(['Court 1', 'Court 2', 'Room']);

    // The CSV: a row per resource, figures a spreadsheet reads as they are.
    const csv = bookingsCsv(report, (id) => (id === botId ? 'Report Turf' : 'Other'));
    const lines = csv
      .replace(/^\uFEFF/, '')
      .trimEnd()
      .split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      '"bot","resource","open (hours)","booked (hours)","blocked (hours)","how full (%)","made in a chat","made by the team","cancelled by the customer","cancelled by the team","cancelled by Replyo","no-shows","completed","not marked","advance collected (₹)","advance refunded (₹)"',
    );
    expect(lines[1]).toBe(
      '"Report Turf","Court 1","110.0","4.5","2.0","4","6","1","1","1","1","1","1","2","0.00","0.00"',
    );
    expect(lines[2]).toBe(
      '"Report Turf","Court 2","28.0","1.0","0.0","4","0","1","0","0","0","0","1","0","0.00","0.00"',
    );

    // A longer period takes in the older ones too.
    const month = await bookingsReport(h.db, tenantId, { days: 30, botId });
    expect(month.days).toBe(30);
    expect(month.completed).toBe(3);
  });

  it('is empty, not wrong, for a bot that takes no bookings', async () => {
    const shop = await h.business('Report Nothing');
    const report = await bookingsReport(h.db, shop.tenantId, { days: 30, botId: shop.replyoBotId });
    expect(report).toMatchObject({
      made: { chat: 0, team: 0 },
      resources: [],
      openMinutes: 0,
      bookedMinutes: 0,
    });
    expect(report.byHour).toHaveLength(24);
    const unused = await shop.query((tx) =>
      tx.select().from(bookings).where(eq(bookings.botId, shop.replyoBotId)),
    );
    expect(unused).toEqual([]);
  });

  it('counts a booking with an advance once paid, and the advances paid and refunded', async () => {
    const shop = await h.business('Report Advances');
    const { tenantId } = shop;
    const botId = shop.replyoBotId;
    await setOpeningHours(h.db, tenantId, botId, daily('06:00', '22:00'));
    const court = await createResource(h.db, tenantId, botId, { name: 'Court A', hours: null });
    const plain = await createService(h.db, tenantId, botId, {
      name: 'Practice',
      durationMinutes: 60,
      stepMinutes: 60,
      bufferMinutes: 0,
      pricePaise: 50_000,
      resourceIds: [court.id],
    });
    // No service takes an advance yet, and nothing was paid: nothing to say about advances.
    expect((await bookingsReport(h.db, tenantId, { days: 7, botId })).advance).toBeNull();
    await createService(h.db, tenantId, botId, {
      name: 'Match',
      durationMinutes: 60,
      stepMinutes: 60,
      bufferMinutes: 0,
      pricePaise: 120_000,
      resourceIds: [court.id],
      advance: { kind: 'fixed', value: 50_000 },
    });
    expect((await bookingsReport(h.db, tenantId, { days: 7, botId })).advance).toEqual({
      collectedPaise: 0,
      refundedPaise: 0,
    });

    let link = 0;
    const add = (fields: Partial<typeof bookings.$inferInsert> & { startsAt: Date }) =>
      shop.query(async (tx) => {
        const [row] = await tx
          .insert(bookings)
          .values({
            tenantId,
            botId,
            kind: 'booking',
            status: 'confirmed',
            reference: newReference(),
            serviceId: plain.id,
            serviceName: 'Match',
            pricePaise: 120_000,
            advancePaise: 50_000,
            resourceId: court.id,
            endsAt: new Date(fields.startsAt.getTime() + 3_600_000),
            busyUntil: new Date(fields.startsAt.getTime() + 3_600_000),
            source: 'chat',
            createdAt: on(-2, '10:00'),
            ...fields,
          })
          .returning();
        return row!;
      });
    const pay = (
      booking: { id: string },
      fields: Partial<typeof bookingPayments.$inferInsert> = {},
    ) =>
      shop.query((tx) =>
        tx.insert(bookingPayments).values({
          tenantId,
          botId,
          bookingId: booking.id,
          providerPaymentId: `pay_T${(link += 1)}${Date.now()}`,
          amountPaise: 50_000,
          status: 'captured',
          paidAt: on(-2, '10:05'),
          ...fields,
        }),
      );
    // Paid: a booking. Waiting for its payment, or cancelled before paying: not one yet.
    const paid = await add({
      startsAt: on(-1, '10:00'),
      status: 'completed',
      paymentStatus: 'paid',
      paidAt: on(-2, '10:05'),
    });
    await pay(paid);
    await add({
      startsAt: on(3, '10:00'),
      status: 'pending_payment',
      paymentStatus: 'awaiting',
      holdExpiresAt: new Date(Date.now() + 600_000),
      paymentLinkId: `plink_Wait${Date.now()}`,
      paymentLinkUrl: 'https://rzp.example/i/wait',
      createdAt: new Date(Date.now() - 60_000),
    });
    await add({
      startsAt: on(4, '10:00'),
      status: 'cancelled',
      cancelledAt: on(-1, '12:00'),
      cancelledBy: 'customer',
      paymentStatus: 'none',
    });
    // Paid, then cancelled by the team and refunded: made, cancelled, and its advance back.
    const refunded = await add({
      startsAt: on(5, '10:00'),
      status: 'cancelled',
      cancelledAt: on(-1, '13:00'),
      cancelledBy: 'team',
      paymentStatus: 'refunded',
      paidAt: on(-2, '10:05'),
    });
    await pay(refunded, {
      status: 'refunded',
      refundReason: 'team_cancelled',
      refundId: `rfnd_T${Date.now()}`,
      refundedPaise: 50_000,
      refundedAt: on(-1, '13:01'),
    });
    // A team booking needs no advance.
    await add({
      startsAt: on(-1, '12:00'),
      source: 'dashboard',
      advancePaise: 0,
      status: 'completed',
      createdAt: on(-1, '09:00'),
    });

    const report = await bookingsReport(h.db, tenantId, { days: 7, botId });
    expect(report).toMatchObject({
      made: { chat: 2, team: 1 },
      cancelled: { customer: 0, team: 1, system: 0 },
      completed: 2,
      advance: { collectedPaise: 100_000, refundedPaise: 50_000 },
    });
    expect(report.resources[0]).toMatchObject({
      name: 'Court A',
      advanceCollectedPaise: 100_000,
      advanceRefundedPaise: 50_000,
    });
    const csv = bookingsCsv(report, () => 'Report Advances');
    expect(csv).toContain('"1000.00","500.00"');
  });

  it('counts a resource’s open time from when it was added', async () => {
    const shop = await h.business('Report New Court');
    await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, daily('06:00', '22:00'));
    const minute = localTime(new Date(), TZ).minutes;
    await createResource(h.db, shop.tenantId, shop.replyoBotId, { name: 'New', hours: null });
    const report = await bookingsReport(h.db, shop.tenantId, {
      days: 30,
      botId: shop.replyoBotId,
    });
    // Only what is left of today's hours, not 30 days of them.
    const left = Math.max(0, 22 * 60 - Math.max(minute, 6 * 60));
    expect(report.resources[0]!.openMinutes).toBeLessThanOrEqual(left);
    expect(report.resources[0]!.openMinutes).toBeGreaterThanOrEqual(Math.max(0, left - 1));
  });
});
