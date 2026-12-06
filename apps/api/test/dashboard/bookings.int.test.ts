/**
 * Bookings through the dashboard's API (docs/BOOKINGS.md §7): the setup, the calendar, the
 * team's bookings and blocks, approving, declining and cancelling (the customer told when the
 * app allows), the error codes, who may do what, and the audit log. The rules themselves are
 * tested in the core's bookings.int.test.ts.
 */
import { addDays, instantOf, localTime, newReference, setOpeningHours } from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

const TZ = 'Asia/Kolkata';
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const hours = (from: string, to: string) => ({
  timezone: TZ,
  weekly: Object.fromEntries(DAYS.map((d) => [d, [[from, to]]])),
});

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let agent: TestMember;
let botId: string;

const base = () => `/api/bots/${botId}`;
const today = () => localTime(new Date(), TZ).date;
const at = (days: number, hour: number) =>
  instantOf(addDays(today(), days), hour * 60, TZ).toISOString();

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Bookings Account');
  owner = await h.member(tenantId, 'owner');
  agent = await h.member(tenantId, 'agent', 'Ela Agent');
  botId = (
    await owner.client.post<{ id: string }>('/api/bots', { name: 'Kick Off Turf', template: 'qa' })
  ).body.id;
  await setOpeningHours(h.db, tenantId, botId, hours('06:00', '22:00'));
});
afterAll(() => h.close());

const SETTINGS = {
  enabled: true,
  windowDays: 14,
  minNoticeMinutes: 60,
  holdMinutes: 10,
  cancelDeadlineMinutes: 120,
  maxActivePerCustomer: 2,
  approvalRequired: false,
};
/** Milestone 3's reminders (§15), as a bot that never set them has them. */
const REMINDERS = { remindDayBefore: true, remindHoursBefore: 2 };

interface Setup {
  settings: Record<string, unknown>;
  resources: { id: string; name: string }[];
  services: { id: string; name: string; resourceIds: string[] }[];
}

interface BookingBody {
  id: string;
  status: string;
  [key: string]: unknown;
}

/** A court and a service the tests below book. */
async function courtAndService(name: string) {
  const court = await owner.client.post<{ id: string }>(`${base()}/booking-resources`, {
    name,
    hours: null,
  });
  const service = await owner.client.post<{ id: string }>(`${base()}/booking-services`, {
    name: `${name} game`,
    durationMinutes: 60,
    stepMinutes: 60,
    bufferMinutes: 0,
    pricePaise: 120_000,
    resourceIds: [court.body.id],
  });
  return { courtId: court.body.id, serviceId: service.body.id };
}

/** A chat on a channel of this type, and a booking from it waiting for approval. */
async function chatBooking(
  type: 'web' | 'whatsapp',
  lastInboundAt: Date,
  courtId: string,
  start: string,
) {
  return withTenant(h.db, tenantId, async (tx) => {
    const [existing] = await tx
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.type, type));
    const channelId =
      existing?.id ??
      (
        await tx
          .insert(schema.channels)
          .values({
            tenantId,
            botId,
            type,
            displayName: type === 'web' ? 'Web chat' : '+91 98000 00000',
            connectedAt: new Date(),
          })
          .returning()
      )[0]!.id;
    const [contact] = await tx
      .insert(schema.contacts)
      .values({
        tenantId,
        channelId,
        externalId: type === 'web' ? `visitor:${h.unique()}` : `9198${Date.now() % 100_000_000}`,
        displayName: 'Kiran',
      })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId,
        channelId,
        botId,
        contactId: contact!.id,
        externalChatId: contact!.externalId,
        lastInboundAt,
        lastMessageAt: lastInboundAt,
      })
      .returning();
    const startsAt = new Date(start);
    const [booking] = await tx
      .insert(schema.bookings)
      .values({
        tenantId,
        botId,
        kind: 'booking',
        status: 'pending_approval',
        reference: newReference(),
        serviceName: 'Turf game',
        resourceId: courtId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
        busyUntil: new Date(startsAt.getTime() + 3_600_000),
        pricePaise: 120_000,
        conversationId: conversation!.id,
        contactId: contact!.id,
        customerName: 'Kiran',
        source: 'chat',
      })
      .returning();
    return { bookingId: booking!.id, conversationId: conversation!.id };
  });
}

const BOOKING_KEYS = [
  // Milestone 2 (§14): the advance and its payment.
  'advancePaise',
  'blockReason',
  'cancelReason',
  'cancelledAt',
  'cancelledBy',
  'conversationId',
  'createdAt',
  'customerName',
  'customerPhone',
  'endsAt',
  'holdExpiresAt',
  'id',
  'kind',
  'note',
  'paidAt',
  'paymentStatus',
  'phoneVerified',
  'pricePaise',
  'reference',
  'resourceId',
  'resourceName',
  'serviceId',
  'serviceName',
  'source',
  'startsAt',
  'status',
];

describe('the booking setup', () => {
  it('starts from the defaults; saving the settings turns the bot’s bookings skill on', async () => {
    const setup = await owner.client.get<Setup>(`${base()}/booking-setup`);
    expect(setup.status).toBe(200);
    expect(setup.body).toEqual({
      // Milestone 2: a cancellation a day ahead gets the advance back, by default; milestone 3:
      // reminders a day and 2 hours before.
      settings: {
        ...SETTINGS,
        ...REMINDERS,
        enabled: false,
        timezone: TZ,
        refundDeadlineMinutes: 1_440,
      },
      // The bot's own hours: a resource without its own uses them.
      botHours: { ...hours('06:00', '22:00'), holidays: [], special: [] },
      resources: [],
      services: [],
    });

    for (const bad of [
      { ...SETTINGS, windowDays: 0 },
      { ...SETTINGS, holdMinutes: 31 },
      { ...SETTINGS, minNoticeMinutes: -1 },
      { enabled: true },
      { ...SETTINGS, tenantId },
      { ...SETTINGS, remindHoursBefore: 13 },
      { ...SETTINGS, remindDayBefore: 'yes' },
    ]) {
      const reply = await owner.client.put(`${base()}/booking-setup/settings`, bad);
      expect(reply.status, JSON.stringify(bad)).toBe(400);
      expect(reply.body.error).toBe('invalid_input');
    }
    // An agent works bookings but doesn't set them up.
    expect((await agent.client.put(`${base()}/booking-setup/settings`, SETTINGS)).status).toBe(403);

    // The form may send back the time zone it was given; it isn't saved from here.
    const saved = await owner.client.put(`${base()}/booking-setup/settings`, {
      ...SETTINGS,
      timezone: 'Europe/London',
    });
    expect(saved.status).toBe(200);
    // A form from before milestones 2 and 3 leaves the refund deadline and the reminders as they
    // were.
    expect(saved.body).toEqual({
      ...SETTINGS,
      ...REMINDERS,
      timezone: TZ,
      refundDeadlineMinutes: 1_440,
    });
    // Reminders set; a form that leaves them out (milestone 1's) keeps them as they are.
    const reminders = await owner.client.put(`${base()}/booking-setup/settings`, {
      ...SETTINGS,
      remindDayBefore: false,
      remindHoursBefore: 4,
    });
    expect(reminders.body).toMatchObject({ remindDayBefore: false, remindHoursBefore: 4 });
    const kept = await owner.client.put(`${base()}/booking-setup/settings`, SETTINGS);
    expect(kept.body).toMatchObject({ remindDayBefore: false, remindHoursBefore: 4 });
    await owner.client.put(`${base()}/booking-setup/settings`, { ...SETTINGS, ...REMINDERS });
    const bot = await owner.client.get<{ skills: Record<string, boolean> }>(base());
    expect(bot.body.skills.bookings).toBe(true);
  });

  it('adds, changes and removes resources and services, strictly', async () => {
    expect((await owner.client.post(`${base()}/booking-resources`, {})).status).toBe(400);
    const own = await owner.client.post<{ id: string; hours: Record<string, unknown> }>(
      `${base()}/booking-resources`,
      { name: 'Morning court', hours: hours('05:00', '09:00') },
    );
    expect(own.status).toBe(201);
    // A resource's hours are read in the bot's time zone: one given here is dropped.
    expect(own.body).toMatchObject({ name: 'Morning court', active: true });
    expect(own.body.hours).not.toHaveProperty('timezone');
    const off = await owner.client.patch(`${base()}/booking-resources/${own.body.id}`, {
      active: false,
    });
    expect(off.body).toMatchObject({ active: false });
    expect(
      (await owner.client.patch(`${base()}/booking-resources/${own.body.id}`, {})).status,
    ).toBe(400);

    const other = await h.newAccount('Other Turf');
    const theirs = await h.member(other, 'owner');
    const theirBot = (
      await theirs.client.post<{ id: string }>('/api/bots', { name: 'Theirs', template: 'qa' })
    ).body.id;
    const theirCourt = (
      await theirs.client.post<{ id: string }>(`/api/bots/${theirBot}/booking-resources`, {
        name: 'Their court',
        hours: null,
      })
    ).body.id;
    const service = {
      name: 'Coaching',
      description: 'One hour with a coach',
      durationMinutes: 60,
      stepMinutes: 30,
      bufferMinutes: 15,
      pricePaise: 50_000,
      resourceIds: [own.body.id],
    };
    for (const bad of [
      { ...service, resourceIds: [theirCourt] },
      { ...service, resourceIds: [] },
      { ...service, durationMinutes: 2 },
      { ...service, pricePaise: 12.5 },
      { ...service, pricePaise: undefined },
    ]) {
      const reply = await owner.client.post(`${base()}/booking-services`, bad);
      expect(reply.status, JSON.stringify(bad)).toBe(400);
    }
    const made = await owner.client.post<{ id: string }>(`${base()}/booking-services`, service);
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      id: made.body.id,
      ...service,
      active: true,
      // Milestone 2: no advance unless the owner picks one.
      advance: { kind: 'none', value: null },
      advancePaise: 0,
    });
    const changed = await owner.client.patch(`${base()}/booking-services/${made.body.id}`, {
      pricePaise: 60_000,
      description: '',
    });
    expect(changed.body).toMatchObject({ pricePaise: 60_000, description: null });

    const setup = await owner.client.get<Setup>(`${base()}/booking-setup`);
    expect(setup.body.services.map((s) => s.id)).toContain(made.body.id);
    expect((await owner.client.delete(`${base()}/booking-services/${made.body.id}`)).body).toEqual({
      ok: true,
    });
    // Removed: switched off, still listed, and switched on again with PATCH.
    const after = await owner.client.get<Setup>(`${base()}/booking-setup`);
    expect(after.body.services.find((s) => s.id === made.body.id)).toMatchObject({
      active: false,
    });
    const back = await owner.client.patch(`${base()}/booking-services/${made.body.id}`, {
      active: true,
    });
    expect(back.body).toMatchObject({ active: true, resourceIds: [own.body.id] });
    // Another account's setup is nothing at all.
    expect((await owner.client.get(`/api/bots/${theirBot}/booking-setup`)).status).toBe(404);
    expect(
      (await owner.client.delete(`/api/bots/${theirBot}/booking-resources/${theirCourt}`)).status,
    ).toBe(404);
  });
});

describe('the calendar and the team’s bookings', () => {
  it('lists free slots, books by phone, refuses clashes, and keeps the customer out of the audit', async () => {
    const { courtId, serviceId } = await courtAndService('Court A');
    const date = addDays(today(), 2);
    const slots = await agent.client.get<{
      slots: { resourceId: string; startsAt: string; endsAt: string }[];
    }>(`${base()}/booking-slots?serviceId=${serviceId}&date=${date}`);
    expect(slots.status).toBe(200);
    expect(slots.body.slots).toHaveLength(16);
    expect(slots.body.slots[0]).toEqual({
      resourceId: courtId,
      startsAt: at(2, 6),
      endsAt: at(2, 7),
    });
    expect((await agent.client.get(`${base()}/booking-slots?date=${date}`)).status).toBe(400);
    expect(
      (await agent.client.get(`${base()}/booking-slots?serviceId=${serviceId}&date=soon`)).status,
    ).toBe(400);

    const booking = {
      serviceId,
      resourceId: courtId,
      startsAt: at(2, 10),
      customerName: 'Walk-in Ravi',
      customerPhone: '98765 43210',
      note: 'Pays at the counter',
    };
    const made = await agent.client.post<BookingBody>(`${base()}/bookings`, booking);
    expect(made.status).toBe(201);
    expect(Object.keys(made.body).sort()).toEqual(BOOKING_KEYS);
    expect(made.body).toMatchObject({
      kind: 'booking',
      status: 'confirmed',
      source: 'dashboard',
      serviceName: 'Court A game',
      resourceName: 'Court A',
      customerPhone: '+919876543210',
      phoneVerified: false,
      pricePaise: 120_000,
      startsAt: at(2, 10),
      endsAt: at(2, 11),
    });
    expect(made.body.reference).toMatch(/^BK-[2-9A-HJ-NP-Z]{4}$/);

    const clash = await agent.client.post(`${base()}/bookings`, {
      ...booking,
      startsAt: new Date(new Date(at(2, 10)).getTime() + 30 * 60_000).toISOString(),
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe('slot_taken');
    const late = await agent.client.post(`${base()}/bookings`, { ...booking, startsAt: at(2, 22) });
    expect([late.status, late.body.error]).toEqual([422, 'outside_hours']);
    const anyway = await agent.client.post(`${base()}/bookings`, {
      ...booking,
      startsAt: at(2, 22),
      ignoreHours: true,
    });
    expect(anyway.status).toBe(201);
    // A phone booking for the next half hour: the chat's minimum notice isn't the team's.
    const soon = await agent.client.post(`${base()}/bookings`, {
      ...booking,
      startsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      ignoreHours: true,
    });
    expect(soon.status).toBe(201);
    const sneaky = await agent.client.post(`${base()}/bookings`, {
      ...booking,
      status: 'completed',
    });
    expect([sneaky.status, sneaky.body.error]).toEqual([400, 'invalid_input']);
    // Only after it started can it be marked.
    const early = await agent.client.post(`${base()}/bookings/${made.body.id}/status`, {
      status: 'completed',
    });
    expect([early.status, early.body.error]).toEqual([422, 'too_soon']);

    const calendar = await agent.client.get<{ bookings: BookingBody[] }>(
      `${base()}/bookings?from=${date}&to=${date}`,
    );
    expect(calendar.body.bookings.map((b) => b.id)).toEqual([made.body.id, anyway.body.id]);
    const instants = await agent.client.get<{ bookings: BookingBody[] }>(
      `${base()}/bookings?from=${at(2, 9)}&to=${at(2, 11)}`,
    );
    expect(instants.body.bookings.map((b) => b.id)).toEqual([made.body.id]);
    for (const bad of [
      `from=${date}&to=${addDays(date, 40)}`,
      `from=${date}&to=${addDays(date, -1)}`,
      `from=${date}`,
      `from=${date}&to=${at(2, 9)}`,
    ]) {
      expect((await agent.client.get(`${base()}/bookings?${bad}`)).status, bad).toBe(400);
    }
    // A week from today when nothing is asked for.
    expect((await agent.client.get(`${base()}/bookings`)).status).toBe(200);

    const audit = await owner.client.get<{ entries: { action: string; details: object }[] }>(
      '/api/audit',
    );
    const entry = audit.body.entries.find((e) => e.action === 'booking.created');
    expect(entry?.details).toMatchObject({ botId, resourceId: courtId, serviceId });
    expect(JSON.stringify(audit.body.entries)).not.toContain('Ravi');
    expect(JSON.stringify(audit.body.entries)).not.toContain('98765');
  });

  it('a block over bookings is has_bookings (with them), unless cancelOverlapping', async () => {
    const { courtId, serviceId } = await courtAndService('Court B');
    const made = await agent.client.post<BookingBody>(`${base()}/bookings`, {
      serviceId,
      resourceId: courtId,
      startsAt: at(3, 18),
      customerName: 'Meera',
    });
    const block = {
      resourceId: courtId,
      startsAt: at(3, 16),
      endsAt: at(3, 21),
      reason: 'Rain: the turf is flooded',
    };
    const refused = await agent.client.post<{ error: string; bookings: BookingBody[] }>(
      `${base()}/booking-blocks`,
      block,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('has_bookings');
    expect(refused.body.bookings.map((b) => b.id)).toEqual([made.body.id]);

    const done = await agent.client.post<BookingBody>(`${base()}/booking-blocks`, {
      ...block,
      cancelOverlapping: true,
    });
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({
      kind: 'block',
      status: 'confirmed',
      reference: null,
      blockReason: block.reason,
      resourceName: 'Court B',
    });
    const calendar = await agent.client.get<{ bookings: BookingBody[] }>(
      `${base()}/bookings?from=${addDays(today(), 3)}&to=${addDays(today(), 3)}`,
    );
    expect(calendar.body.bookings.find((b) => b.id === made.body.id)).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'team',
      cancelReason: block.reason,
    });
    // A booking taken by phone has no chat to tell it in: the team calls them.
    expect(calendar.body.bookings.find((b) => b.id === made.body.id)).toMatchObject({
      customerNotified: false,
    });
    const wrong = await agent.client.post(`${base()}/booking-blocks`, {
      ...block,
      endsAt: block.startsAt,
    });
    expect(wrong.status).toBe(400);
  });

  it('removing a resource with bookings ahead is has_bookings', async () => {
    const { courtId, serviceId } = await courtAndService('Court C');
    const made = await agent.client.post<BookingBody>(`${base()}/bookings`, {
      serviceId,
      resourceId: courtId,
      startsAt: at(4, 9),
      customerName: 'Arjun',
    });
    const refused = await owner.client.delete<{ error: string; bookings: BookingBody[] }>(
      `${base()}/booking-resources/${courtId}`,
    );
    expect([refused.status, refused.body.error]).toEqual([409, 'has_bookings']);
    expect(refused.body.bookings.map((b) => b.id)).toEqual([made.body.id]);
    await agent.client.post(`${base()}/bookings/${made.body.id}/cancel`, {});
    expect((await owner.client.delete(`${base()}/booking-resources/${courtId}`)).status).toBe(200);
    const setup = await owner.client.get<Setup & { resources: { active: boolean }[] }>(
      `${base()}/booking-setup`,
    );
    expect(setup.body.resources.find((r) => r.id === courtId)).toMatchObject({ active: false });
    const date = addDays(today(), 4);
    const none = await agent.client.get<{ slots: unknown[] }>(
      `${base()}/booking-slots?serviceId=${serviceId}&date=${date}`,
    );
    expect(none.body.slots).toEqual([]);
    // Switched on again, with the services it was part of.
    await owner.client.patch(`${base()}/booking-resources/${courtId}`, { active: true });
    const again = await agent.client.get<{ slots: unknown[] }>(
      `${base()}/booking-slots?serviceId=${serviceId}&date=${date}`,
    );
    expect(again.body.slots).toHaveLength(16);
  });
});

describe('approving, declining and cancelling', () => {
  it('tells the customer in their chat when the app allows it, and says so when it can’t', async () => {
    const { courtId } = await courtAndService('Court D');
    const web = await chatBooking('web', new Date(), courtId, at(5, 10));
    const approved = await agent.client.post<BookingBody>(
      `${base()}/bookings/${web.bookingId}/approve`,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'confirmed', customerNotified: true });
    const told = await withTenant(h.db, tenantId, (tx) =>
      tx
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.conversationId, web.conversationId)),
    );
    expect(told).toEqual([
      expect.objectContaining({ direction: 'outbound', author: 'system', status: 'queued' }),
    ]);
    expect(told[0]!.text).toContain('Kick Off Turf accepted your booking');

    // WhatsApp, two days after they last wrote: no free-form message allowed.
    const quiet = await chatBooking(
      'whatsapp',
      new Date(Date.now() - 2 * 86_400_000),
      courtId,
      at(5, 12),
    );
    const declined = await agent.client.post<BookingBody>(
      `${base()}/bookings/${quiet.bookingId}/decline`,
    );
    expect(declined.body).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'team',
      customerNotified: false,
    });
    const again = await agent.client.post(`${base()}/bookings/${quiet.bookingId}/approve`);
    expect([again.status, again.body.error]).toEqual([400, 'invalid_input']);

    const cancelled = await agent.client.post<BookingBody>(
      `${base()}/bookings/${web.bookingId}/cancel`,
      { reason: 'The coach is ill' },
    );
    expect(cancelled.body).toMatchObject({
      status: 'cancelled',
      cancelReason: 'The coach is ill',
      customerNotified: true,
    });
    expect(
      (await agent.client.post(`${base()}/bookings/${web.bookingId}/cancel`, { note: 'x' })).status,
    ).toBe(400);
    const actions = (
      await owner.client.get<{ entries: { action: string }[] }>('/api/audit')
    ).body.entries.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['booking.approved', 'booking.declined', 'booking.cancelled']),
    );
  });

  it('marks a booking that started as completed or a no-show', async () => {
    const { courtId } = await courtAndService('Court E');
    const started = await chatBooking('web', new Date(), courtId, at(0, 0));
    await withTenant(h.db, tenantId, (tx) =>
      tx
        .update(schema.bookings)
        .set({
          status: 'confirmed',
          startsAt: new Date(Date.now() - 600_000),
          endsAt: new Date(Date.now() + 600_000),
          busyUntil: new Date(Date.now() + 600_000),
        })
        .where(eq(schema.bookings.id, started.bookingId)),
    );
    const marked = await agent.client.post<BookingBody>(
      `${base()}/bookings/${started.bookingId}/status`,
      { status: 'no_show' },
    );
    expect(marked.body).toMatchObject({ status: 'no_show' });
    const wrong = await agent.client.post(`${base()}/bookings/${started.bookingId}/status`, {
      status: 'cancelled',
    });
    expect(wrong.status).toBe(400);
  });
});
