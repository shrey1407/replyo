import { getBookingTemplates, recordAudit, saveBookingTemplates } from '@replyo/core';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';

/**
 * The account's WhatsApp templates for bookings (docs/BOOKINGS.md §15): the reminder before a
 * booking, and the team's approve / decline / cancel, for customers who last wrote more than 24
 * hours ago (WhatsApp takes nothing else then). Per account — templates belong to the business's
 * WhatsApp account at Meta — and shown in each bot's Bookings tab. Everyone who works bookings
 * sees them (and the words to submit to Meta); owners and admins set them.
 */
export function bookingTemplateRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;
  return [
    {
      method: 'get',
      path: '/api/booking-templates',
      access: 'bookings:read',
      async handler(_req, res) {
        res.json(await getBookingTemplates(db, member(res).tenantId));
      },
    },
    {
      method: 'put',
      path: '/api/booking-templates',
      access: 'bookings:setup',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const saved = await saveBookingTemplates(db, tenantId, req.body);
        // Meta's identifiers only: which templates, under what names and languages.
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'booking_templates.updated',
          targetType: 'account',
          targetId: tenantId,
          details: {
            reminder: saved.reminder ? `${saved.reminder.name} (${saved.reminder.language})` : null,
            update: saved.update ? `${saved.update.name} (${saved.update.language})` : null,
          },
        });
        // Every bot's Bookings tab shows them: every open dashboard of the account fetches again.
        ctx.live.toAccount(tenantId, 'booking.updated', {});
        res.json(saved);
      },
    },
  ];
}
