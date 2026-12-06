/**
 * Bookings' advances through the dashboard's API and the webhook (docs/BOOKINGS.md §11–§14):
 * connecting the account's own Razorpay (test keys only, checked first, never shown again), the
 * advance on services and the refund deadline in the rules, approving into a payment link, the
 * signed webhook (its own account's secret, each event once, webhook-then-fetch), refunds from
 * the dashboard, and who may do what. The flows themselves are tested in the core's
 * booking-payments.int.test.ts.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { addDays, instantOf, localTime, newReference, setOpeningHours } from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

const TZ = 'Asia/Kolkata';
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const ALL_DAY = {
  timezone: TZ,
  weekly: Object.fromEntries(DAYS.map((d) => [d, [['00:00', '24:00']]])),
};

let h: DashboardHarness;

beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

const at = (days: number, hour: number) =>
  instantOf(addDays(localTime(new Date(), TZ).date, days), hour * 60, TZ);
/** A test key id of the fake's shape, built at runtime (no key-shaped literal in the repo). */
const newKeyId = () => `rzp_test_${randomBytes(9).toString('hex')}`;
const newSecret = () => `secret-${randomBytes(8).toString('hex')}`;

interface Payments {
  connected: boolean;
  keyId: string | null;
  status: string | null;
  webhookUrl: string | null;
  [key: string]: unknown;
}
interface BookingBody {
  id: string;
  status: string;
  paymentStatus: string;
  advancePaise: number;
  [key: string]: unknown;
}

/** An account with a bot taking bookings, a court, its members, and its own Razorpay keys. */
async function business(name: string) {
  const tenantId = await h.newAccount(name);
  const owner = await h.member(tenantId, 'owner');
  const admin = await h.member(tenantId, 'admin');
  const agent = await h.member(tenantId, 'agent');
  const botId = (
    await owner.client.post<{ id: string }>('/api/bots', { name: `${name} bot`, template: 'qa' })
  ).body.id;
  await setOpeningHours(h.db, tenantId, botId, ALL_DAY);
  const base = `/api/bots/${botId}`;
  const court = await owner.client.post<{ id: string }>(`${base}/booking-resources`, {
    name: 'Court 1',
    hours: null,
  });
  const keys = { keyId: newKeyId(), keySecret: newSecret(), webhookSecret: newSecret() };
  return { tenantId, owner, admin, agent, botId, base, courtId: court.body.id, keys };
}
type Business = Awaited<ReturnType<typeof business>>;

/** Connects the business's keys; points the fake's webhooks for them at this api. */
async function connect(b: Business, member: TestMember = b.owner): Promise<string> {
  const reply = await member.client.put<Payments>('/api/booking-payments', b.keys);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const path = new URL(reply.body.webhookUrl!).pathname;
  h.telegram.razorpay.accounts.get(b.keys.keyId)!.webhook = {
    url: `${h.baseUrl}${path}`,
    secret: b.keys.webhookSecret,
  };
  return path;
}

/** A chat booking waiting for approval, with a ₹500 advance (as the chat leaves it). */
async function waitingBooking(b: Business, startsAt: Date) {
  return withTenant(h.db, b.tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.type, 'web'));
    const [channel] = existing
      ? [existing]
      : await tx
          .insert(schema.channels)
          .values({
            tenantId: b.tenantId,
            botId: b.botId,
            type: 'web',
            displayName: 'Web chat',
            connectedAt: new Date(),
          })
          .returning();
    const [contact] = await tx
      .insert(schema.contacts)
      .values({
        tenantId: b.tenantId,
        channelId: channel!.id,
        externalId: `visitor:${h.unique()}`,
        displayName: 'Asha',
      })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId: b.tenantId,
        channelId: channel!.id,
        botId: b.botId,
        contactId: contact!.id,
        externalChatId: contact!.externalId,
        lastInboundAt: new Date(),
        lastMessageAt: new Date(),
      })
      .returning();
    const [booking] = await tx
      .insert(schema.bookings)
      .values({
        tenantId: b.tenantId,
        botId: b.botId,
        kind: 'booking',
        status: 'pending_approval',
        reference: newReference(),
        serviceName: 'Court game',
        resourceId: b.courtId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
        busyUntil: new Date(startsAt.getTime() + 3_600_000),
        pricePaise: 120_000,
        advancePaise: 50_000,
        conversationId: conversation!.id,
        contactId: contact!.id,
        customerName: 'Asha',
        source: 'chat',
      })
      .returning();
    return booking!;
  });
}

const bookingOf = async (b: Business, id: string) =>
  (
    await withTenant(h.db, b.tenantId, (tx) =>
      tx.select().from(schema.bookings).where(eq(schema.bookings.id, id)),
    )
  )[0]!;

/** Approved: the customer gets the payment link; the booking waits for the payment. */
async function approved(b: Business, startsAt = at(3, 10)) {
  const booking = await waitingBooking(b, startsAt);
  const reply = await b.agent.client.post<BookingBody>(`${b.base}/bookings/${booking.id}/approve`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body).toMatchObject({ status: 'pending_payment', paymentStatus: 'awaiting' });
  return bookingOf(b, booking.id);
}

/** A webhook as Razorpay sends one: the raw body signed with a webhook secret. */
async function webhook(path: string, body: object, secret: string, eventId = `evt_${h.unique()}`) {
  const raw = JSON.stringify(body);
  return fetch(`${h.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-event-id': eventId,
      'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'),
    },
    body: raw,
  });
}

const paidEvent = (linkId: string) => ({
  entity: 'event',
  event: 'payment_link.paid',
  contains: ['payment_link'],
  payload: { payment_link: { entity: { id: linkId, status: 'paid' } } },
});

describe('the account’s own Razorpay (§14)', () => {
  it('connects test keys only, checked with Razorpay first; the secrets are never shown again', async () => {
    const b = await business('Pay Connect');
    const view = await b.agent.client.get<Payments>('/api/booking-payments');
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ connected: false, keyId: null, webhookUrl: null });
    // Agents work bookings; only owners and admins connect money.
    expect((await b.agent.client.put('/api/booking-payments', b.keys)).status).toBe(403);
    expect((await b.agent.client.delete('/api/booking-payments')).status).toBe(403);

    const put = (body: object) => b.admin.client.put<Payments>('/api/booking-payments', body);
    const live = await put({ ...b.keys, keyId: `rzp_live_${randomBytes(8).toString('hex')}` });
    expect([live.status, live.body.error]).toEqual([422, 'live_keys']);
    expect((await put({ keyId: b.keys.keyId })).body.error).toBe('invalid_input');
    expect((await put({ ...b.keys, extra: 1 })).body.error).toBe('invalid_input');
    // The key Razorpay knows, with another secret.
    h.telegram.razorpay.addAccount(b.keys.keyId, b.keys.keySecret);
    const wrong = await put({ ...b.keys, keySecret: newSecret() });
    expect([wrong.status, wrong.body.error]).toEqual([422, 'keys_rejected']);

    const path = await connect(b, b.admin);
    expect(path).toMatch(/^\/webhooks\/razorpay\/bookings\/[A-Za-z0-9_-]{16,}$/);
    const now = await b.agent.client.get<Payments>('/api/booking-payments');
    expect(now.body).toMatchObject({
      connected: true,
      provider: 'razorpay',
      mode: 'test',
      status: 'ok',
      keyId: `rzp_test_••••${b.keys.keyId.slice(-4)}`,
      webhookUrl: `http://127.0.0.1:3201${path}`,
    });
    const shown = JSON.stringify(now.body);
    expect(shown).not.toContain(b.keys.keySecret);
    expect(shown).not.toContain(b.keys.webhookSecret);
    // The audit says who connected which key (masked), never a secret.
    const audit = await b.owner.client.get<{ entries: { action: string; details: object }[] }>(
      '/api/audit',
    );
    const entry = audit.body.entries.find((e) => e.action === 'booking_payments.connected');
    expect(entry?.details).toEqual({
      provider: 'razorpay',
      keyId: `rzp_test_••••${b.keys.keyId.slice(-4)}`,
      mode: 'test',
    });
    expect(JSON.stringify(audit.body)).not.toContain(b.keys.keySecret);

    // Disconnecting: services with an advance stop taking chat bookings.
    const off = await b.owner.client.delete<Payments>('/api/booking-payments');
    expect(off.body).toMatchObject({ connected: false });
    const entries = (
      await b.owner.client.get<{ entries: { action: string }[] }>('/api/audit')
    ).body.entries.map((e) => e.action);
    expect(entries).toContain('booking_payments.disconnected');
  });

  it('refuses to disconnect while a customer is paying', async () => {
    const b = await business('Pay Disconnect');
    await connect(b);
    await approved(b);
    const off = await b.owner.client.delete('/api/booking-payments');
    expect([off.status, off.body.error]).toEqual([409, 'payments_pending']);
  });
});

describe('advances on services, the refund deadline in the rules (§11)', () => {
  it('takes none, full, fixed or a percentage, as the price allows', async () => {
    const b = await business('Pay Services');
    const service = {
      name: 'Court game',
      durationMinutes: 60,
      stepMinutes: 60,
      bufferMinutes: 0,
      pricePaise: 119_900,
      resourceIds: [b.courtId],
    };
    const post = (body: object) =>
      b.owner.client.post<{ id: string; advance: object; advancePaise: number; error?: string }>(
        `${b.base}/booking-services`,
        body,
      );
    const percent = await post({ ...service, advance: { kind: 'percent', value: 30 } });
    expect(percent.status).toBe(201);
    // 30% of ₹1,199 is ₹359.70: asked as ₹360.
    expect(percent.body).toMatchObject({
      advance: { kind: 'percent', value: 30 },
      advancePaise: 36_000,
    });
    for (const bad of [
      { ...service, advance: { kind: 'fixed', value: 200_000 } },
      { ...service, pricePaise: 0, advance: { kind: 'full' } },
      { ...service, advance: { kind: 'percent', value: 0 } },
      { ...service, advance: { kind: 'deposit', value: 5 } },
    ]) {
      const reply = await post(bad);
      expect([reply.status, reply.body.error], JSON.stringify(bad)).toEqual([400, 'invalid_input']);
    }
    const fixed = await post({ ...service, advance: { kind: 'fixed', value: 50_000 } });
    // A price below the advance it already has is refused, not saved.
    const cheaper = await b.owner.client.patch(`${b.base}/booking-services/${fixed.body.id}`, {
      pricePaise: 40_000,
    });
    expect([cheaper.status, cheaper.body.error]).toEqual([400, 'invalid_input']);
    const none = await b.owner.client.patch(`${b.base}/booking-services/${fixed.body.id}`, {
      pricePaise: 40_000,
      advance: { kind: 'none' },
    });
    expect(none.body).toMatchObject({ advance: { kind: 'none', value: null }, advancePaise: 0 });
    // Agents don't set services up.
    expect((await b.agent.client.post(`${b.base}/booking-services`, service)).status).toBe(403);
  });

  it('keeps the refund deadline with the rules', async () => {
    const b = await business('Pay Rules');
    const rules = {
      enabled: true,
      windowDays: 14,
      minNoticeMinutes: 60,
      holdMinutes: 10,
      cancelDeadlineMinutes: 120,
      maxActivePerCustomer: 2,
      approvalRequired: false,
    };
    const saved = await b.owner.client.put(`${b.base}/booking-setup/settings`, {
      ...rules,
      refundDeadlineMinutes: 600,
    });
    expect(saved.body).toMatchObject({ refundDeadlineMinutes: 600 });
    const bad = await b.owner.client.put(`${b.base}/booking-setup/settings`, {
      ...rules,
      refundDeadlineMinutes: 20_000,
    });
    expect([bad.status, bad.body.error]).toEqual([400, 'invalid_input']);
  });
});

describe('approval, the payment link and the webhook (§12)', () => {
  it('approving sends the link; paid on Razorpay’s page, the webhook confirms it', async () => {
    const b = await business('Pay Webhook');
    const path = await connect(b);
    const booking = await approved(b);
    expect(booking.paymentLinkUrl).toMatch(/\/razorpay\/pay\/plink_/);
    await h.telegram.razorpay.payLink(booking.paymentLinkId!);
    // The webhook came back here, and Razorpay's API was asked about the link.
    expect(await bookingOf(b, booking.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });
    const delivered = h.telegram.razorpay.delivered.filter((d) => d.event === 'payment_link.paid');
    expect(delivered.at(-1)?.status).toBe(200);
    expect(
      h.telegram.razorpay.calls.filter(
        (c) =>
          c.method === 'GET' && c.path === `/razorpay/v1/payment_links/${booking.paymentLinkId}`,
      ).length,
    ).toBeGreaterThanOrEqual(1);
    // The calendar shows it paid.
    const day = localTime(booking.startsAt, TZ).date;
    const list = await b.agent.client.get<{ bookings: BookingBody[] }>(
      `${b.base}/bookings?from=${day}&to=${day}`,
    );
    expect(list.body.bookings.find((x) => x.id === booking.id)).toMatchObject({
      status: 'confirmed',
      advancePaise: 50_000,
      paymentStatus: 'paid',
      paidAt: expect.any(String) as string,
    });

    // A repeated delivery of one event is acted on once.
    const eventId = `evt_${h.unique()}`;
    for (let i = 0; i < 2; i += 1) {
      const reply = await webhook(
        path,
        paidEvent(booking.paymentLinkId!),
        b.keys.webhookSecret,
        eventId,
      );
      expect(reply.status).toBe(200);
    }
    const events = await withTenant(h.db, b.tenantId, (tx) =>
      tx
        .select()
        .from(schema.bookingPaymentEvents)
        .where(eq(schema.bookingPaymentEvents.eventId, eventId)),
    );
    expect(events).toHaveLength(1);
  });

  it('refuses a bad signature, an unknown address, and believes nothing without Razorpay’s API', async () => {
    const b = await business('Pay Forged');
    const path = await connect(b);
    const booking = await approved(b);
    // Unsigned, signed with another secret, or to an address nobody has: 401, nothing read.
    expect((await webhook(path, paidEvent(booking.paymentLinkId!), newSecret())).status).toBe(401);
    const unsigned = await fetch(`${h.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-event-id': 'evt_1234' },
      body: JSON.stringify(paidEvent(booking.paymentLinkId!)),
    });
    expect(unsigned.status).toBe(401);
    expect(
      (
        await webhook(
          `/webhooks/razorpay/bookings/${randomBytes(18).toString('base64url')}`,
          paidEvent(booking.paymentLinkId!),
          b.keys.webhookSecret,
        )
      ).status,
    ).toBe(401);
    // Correctly signed, but Razorpay's own API says the link isn't paid: nothing changes.
    expect(
      (await webhook(path, paidEvent(booking.paymentLinkId!), b.keys.webhookSecret)).status,
    ).toBe(200);
    expect(await bookingOf(b, booking.id)).toMatchObject({
      status: 'pending_payment',
      paymentStatus: 'awaiting',
    });
  });

  it('another account’s webhook can’t touch this account’s bookings', async () => {
    const mine = await business('Pay Mine');
    const theirs = await business('Pay Theirs');
    await connect(mine);
    const theirPath = await connect(theirs);
    const booking = await approved(mine);
    // Paid at Razorpay, but no webhook for it reaches its own address (none is set).
    h.telegram.razorpay.accounts.get(mine.keys.keyId)!.webhook = undefined;
    await h.telegram.razorpay.payLink(booking.paymentLinkId!);
    // Their address, their secret, naming my link: their account has no such link.
    const reply = await webhook(
      theirPath,
      paidEvent(booking.paymentLinkId!),
      theirs.keys.webhookSecret,
    );
    expect(reply.status).toBe(200);
    expect(await bookingOf(mine, booking.id)).toMatchObject({ status: 'pending_payment' });
    // Their address with my secret: not theirs to sign.
    expect(
      (await webhook(theirPath, paidEvent(booking.paymentLinkId!), mine.keys.webhookSecret)).status,
    ).toBe(401);
  });
});

describe('refunds from the dashboard (§14)', () => {
  it('owners and admins refund what is left of an advance; agents can’t', async () => {
    const b = await business('Pay Refund');
    await connect(b);
    const booking = await approved(b);
    await h.telegram.razorpay.payLink(booking.paymentLinkId!);
    const refund = `${b.base}/bookings/${booking.id}/refund`;
    expect((await b.agent.client.post(refund)).status).toBe(403);
    const done = await b.admin.client.post<BookingBody>(refund);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'confirmed', paymentStatus: 'refunded' });
    expect(
      [...h.telegram.razorpay.refunds.values()].filter((r) => r.amount === 50_000).length,
    ).toBeGreaterThanOrEqual(1);
    const again = await b.owner.client.post(refund);
    expect([again.status, again.body.error]).toEqual([409, 'nothing_to_refund']);
    const audit = await b.owner.client.get<{ entries: { action: string; details: object }[] }>(
      '/api/audit',
    );
    expect(audit.body.entries.find((e) => e.action === 'booking.refunded')?.details).toMatchObject({
      paymentStatus: 'refunded',
    });
  });

  it('the team cancelling a paid booking refunds it in full', async () => {
    const b = await business('Pay Team Cancel');
    await connect(b);
    const booking = await approved(b);
    await h.telegram.razorpay.payLink(booking.paymentLinkId!);
    const cancelled = await b.agent.client.post<BookingBody>(
      `${b.base}/bookings/${booking.id}/cancel`,
      { reason: 'Court closed' },
    );
    expect(cancelled.body).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded' });
  });

  it('approving a booking with an advance needs Razorpay connected', async () => {
    const b = await business('Pay No Account');
    const booking = await waitingBooking(b, at(4, 9));
    const reply = await b.owner.client.post(`${b.base}/bookings/${booking.id}/approve`);
    expect([reply.status, reply.body.error]).toEqual([409, 'payments_unavailable']);
  });
});
