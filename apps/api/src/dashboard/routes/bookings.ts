import {
  addDays,
  approveBooking,
  archiveResource,
  archiveService,
  bookingDayRange,
  bookingToday,
  cancelByTeam,
  connectPaymentAccount,
  createBlock,
  createResource,
  createService,
  createTeamBooking,
  declineBooking,
  disconnectPaymentAccount,
  getBooking,
  getBookingSetup,
  getLiveBot,
  listBookings,
  markBookingStatus,
  paymentAccountView,
  recordAudit,
  refundBooking,
  saveBookingSettings,
  settlePaymentWork,
  teamSlots,
  updateResource,
  updateService,
  type AuditAction,
  type AuditDetails,
  type PaymentServices,
  type PaymentWork,
} from '@replyo/core';
import { isUuid } from '@replyo/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, queryString } from '../http.js';
import { idParam, readBody } from '../input.js';

/**
 * Bookings in the dashboard (docs/BOOKINGS.md §7, §14): a bot's booking setup (owners and
 * admins), its calendar, and the team's work on it — a booking taken by phone, a block, approving,
 * declining, cancelling (the customer is told in their chat when the app allows), marking what
 * happened; and the account's own Razorpay for advances, and refunds. The rules all live in
 * core/bookings; here are the routes, who may call them, the audit log (IDs and statuses only,
 * never the customer or a key) and the live hint `booking.updated`.
 */

const BASE = '/api/bots/:botId';
/** The calendar reads at most a month at a time. */
const MAX_RANGE_DAYS = 31;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const CancelBody = z.object({ reason: z.string().trim().max(300).optional() }).strict();
const StatusBody = z.object({ status: z.enum(['completed', 'no_show']) }).strict();
/** Nothing to choose: what is left of the advance goes back (§14). */
const RefundBody = z.object({}).strict();

const realDate = (value: string) =>
  DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

export function bookingRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;
  /** The business's own Razorpay, at the real API or the fake (RAZORPAY_API_BASE_URL). */
  const payments: PaymentServices = {
    keyring: ctx.keyring,
    razorpayBaseUrl: ctx.config.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com',
  };
  /** Where Razorpay's webhooks reach the api: the account's webhook address starts here. */
  const apiBaseUrl = ctx.config.APP_BASE_URL;

  /** Refunds owed and links to close, once the change has committed (the worker keeps at it). */
  async function settle(tenantId: string, work: PaymentWork[]) {
    try {
      await settlePaymentWork(db, tenantId, work, payments);
    } catch (err) {
      // Written down already: the worker's minute check tries again.
      ctx.logger.warn({ err }, 'booking payment work failed; the worker will retry');
    }
  }

  /** The bot in the URL: a live bot of the session's account, else a 404. */
  async function botOf(req: Request, res: Response) {
    const { tenantId, user } = member(res);
    const bot = await getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
    return { tenantId, userId: user.id, botId: bot.id };
  }

  /** Written down, and every open dashboard of the account told to fetch again. */
  async function changed(
    who: { tenantId: string; userId: string; botId: string },
    action: AuditAction,
    target: { type: string; id: string },
    details: AuditDetails = {},
  ) {
    await recordAudit(db, {
      tenantId: who.tenantId,
      actorUserId: who.userId,
      action,
      targetType: target.type,
      targetId: target.id,
      details: { botId: who.botId, ...details },
    });
    ctx.live.toAccount(who.tenantId, 'booking.updated', { botId: who.botId });
  }

  /** Customers' messages are saved with the change; the send queue takes them after it. */
  async function send(tenantId: string, messageIds: string[]) {
    for (const messageId of messageIds) await ctx.queueSend(tenantId, messageId);
  }

  const invalid = (message: string) => new HttpError(400, 'invalid_input', message);

  return [
    {
      method: 'get',
      path: `${BASE}/booking-setup`,
      access: 'bookings:read',
      async handler(req, res) {
        const { tenantId, botId } = await botOf(req, res);
        res.json(await getBookingSetup(db, tenantId, botId));
      },
    },
    {
      method: 'put',
      path: `${BASE}/booking-setup/settings`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const settings = await saveBookingSettings(db, who.tenantId, who.botId, req.body);
        await changed(
          who,
          'booking_settings.updated',
          { type: 'bot', id: who.botId },
          {
            fields: Object.keys((req.body ?? {}) as object).filter((key) => key !== 'timezone'),
            enabled: settings.enabled,
          },
        );
        // Turning bookings on or off changes the bot's skills too.
        ctx.live.toAccount(who.tenantId, 'bot.updated', { botId: who.botId });
        res.json(settings);
      },
    },
    {
      method: 'post',
      path: `${BASE}/booking-resources`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const resource = await createResource(db, who.tenantId, who.botId, req.body);
        await changed(who, 'booking_resource.created', {
          type: 'booking_resource',
          id: resource.id,
        });
        res.status(201).json(resource);
      },
    },
    {
      method: 'patch',
      path: `${BASE}/booking-resources/:resourceId`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'resourceId', 'That resource');
        const resource = await updateResource(db, who.tenantId, who.botId, id, req.body);
        await changed(
          who,
          'booking_resource.updated',
          { type: 'booking_resource', id },
          { fields: Object.keys((req.body ?? {}) as object) },
        );
        res.json(resource);
      },
    },
    {
      method: 'delete',
      path: `${BASE}/booking-resources/:resourceId`,
      access: 'bookings:setup',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'resourceId', 'That resource');
        await archiveResource(db, who.tenantId, who.botId, id);
        await changed(who, 'booking_resource.archived', { type: 'booking_resource', id });
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: `${BASE}/booking-services`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const service = await createService(db, who.tenantId, who.botId, req.body);
        await changed(who, 'booking_service.created', { type: 'booking_service', id: service.id });
        res.status(201).json(service);
      },
    },
    {
      method: 'patch',
      path: `${BASE}/booking-services/:serviceId`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'serviceId', 'That service');
        const service = await updateService(db, who.tenantId, who.botId, id, req.body);
        await changed(
          who,
          'booking_service.updated',
          { type: 'booking_service', id },
          { fields: Object.keys((req.body ?? {}) as object) },
        );
        res.json(service);
      },
    },
    {
      method: 'delete',
      path: `${BASE}/booking-services/:serviceId`,
      access: 'bookings:setup',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'serviceId', 'That service');
        await archiveService(db, who.tenantId, who.botId, id);
        await changed(who, 'booking_service.archived', { type: 'booking_service', id });
        res.json({ ok: true });
      },
    },
    {
      // The calendar: `from` and `to` are dates on the bot's clock (YYYY-MM-DD, both included),
      // or instants (ISO 8601, `to` not included); a week from today when left out.
      method: 'get',
      path: `${BASE}/bookings`,
      access: 'bookings:read',
      async handler(req, res) {
        const { tenantId, botId } = await botOf(req, res);
        const from = queryString(req.query.from);
        const to = queryString(req.query.to);
        let range: { from: Date; to: Date };
        if (!from && !to) {
          const { today } = await bookingToday(db, tenantId, botId);
          range = await bookingDayRange(db, tenantId, botId, today, addDays(today, 6));
        } else if (from && to && realDate(from) && realDate(to)) {
          range = await bookingDayRange(db, tenantId, botId, from, to);
        } else if (from && to && !DATE.test(from) && !DATE.test(to)) {
          range = { from: new Date(from), to: new Date(to) };
          if (Number.isNaN(range.from.getTime()) || Number.isNaN(range.to.getTime())) {
            throw invalid(
              'from and to: dates like 2026-11-30, or times like 2026-11-30T00:00:00Z.',
            );
          }
        } else {
          throw invalid('from and to: both dates like 2026-11-30, or both times.');
        }
        if (range.to <= range.from) throw invalid('to: after from.');
        // A day longer than 24 hours (a clock change) still fits.
        if (range.to.getTime() - range.from.getTime() > (MAX_RANGE_DAYS * 24 + 2) * 3_600_000) {
          throw invalid(`At most ${MAX_RANGE_DAYS} days at a time.`);
        }
        res.json({ bookings: await listBookings(db, tenantId, botId, range) });
      },
    },
    {
      // Free starts on one date, per resource, for "add booking" (no minimum notice: the team
      // takes bookings by phone).
      method: 'get',
      path: `${BASE}/booking-slots`,
      access: 'bookings:read',
      async handler(req, res) {
        const { tenantId, botId } = await botOf(req, res);
        const serviceId = queryString(req.query.serviceId);
        const date = queryString(req.query.date);
        if (!serviceId || !isUuid(serviceId)) throw invalid('serviceId: a service of this bot.');
        if (!date || !realDate(date)) throw invalid('date: a date like 2026-11-30.');
        res.json({ slots: await teamSlots(db, tenantId, botId, serviceId, date) });
      },
    },
    {
      method: 'post',
      path: `${BASE}/bookings`,
      access: 'bookings:work',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const booking = await createTeamBooking(db, who.tenantId, who.botId, req.body, who.userId);
        await changed(
          who,
          'booking.created',
          { type: 'booking', id: booking.id },
          {
            resourceId: booking.resourceId,
            serviceId: booking.serviceId,
            ignoreHours: (req.body as { ignoreHours?: unknown }).ignoreHours === true,
          },
        );
        res.status(201).json(booking);
      },
    },
    {
      method: 'post',
      path: `${BASE}/booking-blocks`,
      access: 'bookings:work',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const {
          result,
          sends,
          payments: work,
        } = await createBlock(db, who.tenantId, who.botId, req.body, who.userId);
        await send(who.tenantId, sends);
        // A block cancelling a paid booking refunds its advance in full (§11).
        await settle(who.tenantId, work);
        await changed(
          who,
          'booking_block.created',
          { type: 'booking', id: result.block.id },
          {
            resourceId: result.block.resourceId,
            cancelled: result.cancelled.map((b) => b.id),
            customersTold: result.cancelled.filter((b) => b.customerNotified === true).length,
          },
        );
        res.status(201).json(result.block);
      },
    },
    {
      method: 'post',
      path: `${BASE}/bookings/:bookingId/cancel`,
      access: 'bookings:work',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'bookingId', 'That booking');
        const { reason } = readBody(req, CancelBody);
        const {
          result,
          sends,
          payments: work,
        } = await cancelByTeam(db, who.tenantId, who.botId, id, {
          ...(reason ? { reason } : {}),
        });
        await send(who.tenantId, sends);
        // The team cancelling refunds the advance in full (§11).
        await settle(who.tenantId, work);
        await changed(
          who,
          'booking.cancelled',
          { type: 'booking', id },
          {
            kind: result.kind,
            customerNotified: result.customerNotified ?? null,
            refunds: work.filter((w) => w.kind === 'refund').length,
          },
        );
        res.json(work.length > 0 ? await getBooking(db, who.tenantId, who.botId, id) : result);
      },
    },
    {
      method: 'post',
      path: `${BASE}/bookings/:bookingId/approve`,
      access: 'bookings:work',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'bookingId', 'That booking');
        // With an advance not paid yet, approving sends the payment link (§12).
        const { result, sends } = await approveBooking(db, who.tenantId, who.botId, id, payments);
        await send(who.tenantId, sends);
        await changed(
          who,
          'booking.approved',
          { type: 'booking', id },
          { customerNotified: result.customerNotified ?? null, status: result.status },
        );
        res.json(result);
      },
    },
    {
      method: 'post',
      path: `${BASE}/bookings/:bookingId/decline`,
      access: 'bookings:work',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'bookingId', 'That booking');
        const {
          result,
          sends,
          payments: work,
        } = await declineBooking(db, who.tenantId, who.botId, id);
        await send(who.tenantId, sends);
        await settle(who.tenantId, work);
        await changed(
          who,
          'booking.declined',
          { type: 'booking', id },
          { customerNotified: result.customerNotified ?? null },
        );
        res.json(work.length > 0 ? await getBooking(db, who.tenantId, who.botId, id) : result);
      },
    },
    {
      method: 'post',
      path: `${BASE}/bookings/:bookingId/status`,
      access: 'bookings:work',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'bookingId', 'That booking');
        const { status } = readBody(req, StatusBody);
        const booking = await markBookingStatus(db, who.tenantId, who.botId, id, status);
        await changed(who, 'booking.marked', { type: 'booking', id }, { status });
        res.json(booking);
      },
    },
    {
      // What is left of its advance, back through Razorpay (§14): a kept advance (a late
      // cancellation, a no-show, a goodwill refund), or a refund that failed, tried again.
      method: 'post',
      path: `${BASE}/bookings/:bookingId/refund`,
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const who = await botOf(req, res);
        const id = idParam(req, 'bookingId', 'That booking');
        readBody(req, RefundBody);
        const { payments: work } = await refundBooking(db, who.tenantId, who.botId, id);
        await settle(who.tenantId, work);
        const booking = await getBooking(db, who.tenantId, who.botId, id);
        await changed(
          who,
          'booking.refunded',
          { type: 'booking', id },
          { paymentStatus: booking.paymentStatus },
        );
        res.json(booking);
      },
    },
    // ---- The account's own Razorpay, for advances (§11, §14): one per account ----
    {
      method: 'get',
      path: '/api/booking-payments',
      access: 'bookings:read',
      async handler(_req, res) {
        const { tenantId } = member(res);
        res.json(await paymentAccountView(db, tenantId, apiBaseUrl));
      },
    },
    {
      // Checked with Razorpay before it is saved; the secrets are sealed and never shown again.
      method: 'put',
      path: '/api/booking-payments',
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const view = await connectPaymentAccount(db, tenantId, req.body, {
          services: payments,
          userId: user.id,
          apiBaseUrl,
        });
        // The masked key id only: never a secret in the audit log.
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'booking_payments.connected',
          targetType: 'booking_payment_account',
          details: { provider: 'razorpay', keyId: view.keyId, mode: view.mode },
        });
        ctx.live.toAccount(tenantId, 'booking.updated', {});
        res.json(view);
      },
    },
    {
      method: 'delete',
      path: '/api/booking-payments',
      access: 'bookings:setup',
      async handler(_req, res) {
        const { tenantId, user } = member(res);
        const before = await paymentAccountView(db, tenantId, apiBaseUrl);
        const view = await disconnectPaymentAccount(db, tenantId, apiBaseUrl);
        if (before.connected) {
          await recordAudit(db, {
            tenantId,
            actorUserId: user.id,
            action: 'booking_payments.disconnected',
            targetType: 'booking_payment_account',
            details: { provider: 'razorpay', keyId: before.keyId },
          });
          ctx.live.toAccount(tenantId, 'booking.updated', {});
        }
        res.json(view);
      },
    },
  ];
}
