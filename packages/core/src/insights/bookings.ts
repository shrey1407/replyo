import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { occupancy, type HourOccupancy } from '../bookings/occupancy.js';
import { resourceHours } from '../bookings/views.js';
import { csvCell } from '../skills/leads.js';
import { getSkillSettings } from '../skills/settings.js';
import { accountDays, addDays, startOf } from './rollups.js';

const { bookingResources, bookingServices, bookings, bots } = schema;

/**
 * Insights' Bookings section (docs/BOOKINGS.md §16), per bot and period like the rest of the
 * page: the period's days are the account's (midnight in its time zone), each bot's hours of the
 * day are on its own clock (its opening hours' time zone). Worked out live: bookings are few
 * next to messages, and a period is at most 90 days. Every figure has a definition on the page,
 * and the per-resource numbers download as a CSV.
 *
 * - Made: bookings made in the period (created): confirmed in a chat — a request waiting for
 *   approval too — or added by the team. One with an advance (milestone 2) counts once the
 *   advance is paid: waiting for the payment, or never paid, it isn't a booking yet. A move isn't
 *   a new booking; a hold nobody confirmed isn't one at all.
 * - Cancelled: cancelled in the period, by who did it: the customer, the team (a decline too),
 *   or Replyo (a request nobody approved in time) — of bookings that counted as made. A move
 *   isn't a cancellation.
 * - No-shows, completed: bookings in the period (by their start) the team marked so; "not marked"
 *   the ones that started and nobody marked yet.
 * - How full: occupancy.ts, per resource and by hour.
 * - Advance (milestone 2): the payments Replyo believed in the period, and the refunds Razorpay
 *   took in it (booking_payments), by the resource of the booking each pays for. Null when no
 *   service in view takes an advance and nothing was paid.
 */

export interface BookingsReportQuery {
  /** The last n days, today included: 7, 30 or 90. */
  days: number;
  botId?: string;
}

export const BOOKING_INSIGHT_DEFINITIONS = {
  made: 'Bookings made in the period: confirmed by a customer in a chat (requests waiting for approval too), or added by your team. One that takes an advance counts once the advance is paid. A move is not a new booking, and a time someone picked but never confirmed is not one at all.',
  cancelled:
    'Bookings cancelled in the period, by who cancelled: the customer in the chat, your team (declined requests too), or Replyo (requests nobody approved in time). Moves are not cancellations, nor is a booking whose advance was never paid.',
  noShows: 'Bookings in the period (by their start) your team marked as a no-show.',
  completed:
    'Bookings in the period (by their start) your team marked as completed. Not marked: confirmed bookings that have started and nobody marked yet.',
  full: "Booked time over open time, for each resource: its opening hours in the period (from when it was added, until it was removed) less the blocks, and the confirmed, completed and no-show bookings inside them. A booking outside the hours doesn't count; the buffer after a booking isn't booked time.",
  busiestHours:
    "The same by the hour of the day, on each bot's clock, across resources; and how many bookings started in each hour.",
  advance:
    'Advances paid through your Razorpay in the period, and the refunds Razorpay made in it (a refund still being tried is not counted yet).',
} as const;

interface Counts {
  madeInChat: number;
  madeByTeam: number;
  cancelledByCustomer: number;
  cancelledByTeam: number;
  cancelledBySystem: number;
  noShows: number;
  completed: number;
  notMarked: number;
  /** Milestone 2: advances paid in the period, and refunds made in it, in paise. */
  advanceCollectedPaise: number;
  advanceRefundedPaise: number;
}

export interface ResourceReport extends Counts {
  resourceId: string;
  name: string;
  botId: string;
  openMinutes: number;
  bookedMinutes: number;
  blockedMinutes: number;
}

const ZERO: Counts = {
  madeInChat: 0,
  madeByTeam: 0,
  cancelledByCustomer: 0,
  cancelledByTeam: 0,
  cancelledBySystem: 0,
  noShows: 0,
  completed: 0,
  notMarked: 0,
  advanceCollectedPaise: 0,
  advanceRefundedPaise: 0,
};

const clampDays = (days: number) => (days === 7 || days === 90 ? days : 30);

type CountRow = { resource_id: string } & {
  made_chat: number;
  made_team: number;
  cancelled_customer: number;
  cancelled_team: number;
  cancelled_system: number;
  no_shows: number;
  completed: number;
  not_marked: number;
};

export async function bookingsReport(
  db: Db,
  tenantId: string,
  q: BookingsReportQuery,
  now: Date = new Date(),
) {
  return withTenant(db, tenantId, async (tx) => {
    const days = clampDays(q.days);
    const { timezone, today } = await accountDays(tx, now);
    const fromDay = addDays(today, -(days - 1));
    const from = await startOf(tx, fromDay, timezone);
    const end = await startOf(tx, addDays(today, 1), timezone);
    const inPeriod = (column: string) =>
      sql`${sql.raw(column)} >= ${from.toISOString()}::timestamptz AND ${sql.raw(column)} < ${end.toISOString()}::timestamptz`;

    // The bots asked about (a deleted bot's bookings are gone from the dashboard too), and their
    // resources: those not removed before the period started.
    const botRows = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(isNull(bots.deletedAt), q.botId ? eq(bots.id, q.botId) : undefined));
    const botIds = botRows.map((b) => b.id);
    const resources = botIds.length
      ? await tx
          .select()
          .from(bookingResources)
          .where(
            and(
              inArray(bookingResources.botId, botIds),
              or(isNull(bookingResources.archivedAt), gt(bookingResources.archivedAt, from)),
            ),
          )
          .orderBy(bookingResources.createdAt, bookingResources.id)
      : [];

    const counted = botIds.length
      ? await tx.execute<CountRow>(sql`
          SELECT b.resource_id,
            count(*) FILTER (WHERE ${inPeriod('b.created_at')} AND b.source = 'chat'
                               AND made AND b.moved_from IS NULL)::int AS made_chat,
            count(*) FILTER (WHERE ${inPeriod('b.created_at')} AND b.source = 'dashboard'
                               AND made AND b.moved_from IS NULL)::int AS made_team,
            count(*) FILTER (WHERE b.status = 'cancelled' AND ${inPeriod('b.cancelled_at')}
                               AND made AND b.cancelled_by = 'customer' AND NOT moved)::int AS cancelled_customer,
            count(*) FILTER (WHERE b.status = 'cancelled' AND ${inPeriod('b.cancelled_at')}
                               AND made AND b.cancelled_by = 'team' AND NOT moved)::int AS cancelled_team,
            count(*) FILTER (WHERE b.status = 'cancelled' AND ${inPeriod('b.cancelled_at')}
                               AND made AND b.cancelled_by = 'system' AND NOT moved)::int AS cancelled_system,
            count(*) FILTER (WHERE b.status = 'no_show' AND ${inPeriod('b.starts_at')})::int AS no_shows,
            count(*) FILTER (WHERE b.status = 'completed' AND ${inPeriod('b.starts_at')})::int AS completed,
            count(*) FILTER (WHERE b.status = 'confirmed' AND ${inPeriod('b.starts_at')}
                               AND b.starts_at <= ${now.toISOString()}::timestamptz)::int AS not_marked
          FROM (
            SELECT b.*, EXISTS (SELECT 1 FROM bookings n WHERE n.moved_from = b.id) AS moved,
                   -- Past the customer's yes (or made by the team), and for one that takes an
                   -- advance, paid (milestone 2): waiting for the payment, or never paid, it isn't
                   -- a booking yet.
                   (b.status NOT IN ('held', 'expired', 'pending_payment')
                    AND (b.advance_paise = 0 OR b.paid_at IS NOT NULL)) AS made
              FROM bookings b
             WHERE b.kind = 'booking'
               AND b.bot_id = ANY (${`{${botIds.join(',')}}`}::uuid[])
               AND ((${inPeriod('b.created_at')}) OR (${inPeriod('b.cancelled_at')})
                    OR (${inPeriod('b.starts_at')}))
          ) b
          GROUP BY b.resource_id`)
      : { rows: [] as CountRow[] };
    const counts = new Map(
      counted.rows.map((r): [string, Counts] => [
        r.resource_id,
        {
          madeInChat: r.made_chat,
          madeByTeam: r.made_team,
          cancelledByCustomer: r.cancelled_customer,
          cancelledByTeam: r.cancelled_team,
          cancelledBySystem: r.cancelled_system,
          noShows: r.no_shows,
          completed: r.completed,
          notMarked: r.not_marked,
          advanceCollectedPaise: 0,
          advanceRefundedPaise: 0,
        },
      ]),
    );

    // Milestone 2: advances paid in the period, and refunds made in it, by the resource of the
    // booking each payment is for now (a move takes the payment along).
    const paid = botIds.length
      ? await tx.execute<{ resource_id: string; collected: string; refunded: string }>(sql`
          SELECT b.resource_id,
                 coalesce(sum(p.amount_paise) FILTER (WHERE ${inPeriod('p.paid_at')}), 0) AS collected,
                 coalesce(sum(p.refunded_paise) FILTER (WHERE ${inPeriod('p.refunded_at')}), 0) AS refunded
            FROM booking_payments p
            JOIN bookings b ON b.id = p.booking_id
           WHERE p.bot_id = ANY (${`{${botIds.join(',')}}`}::uuid[])
             AND ((${inPeriod('p.paid_at')}) OR (${inPeriod('p.refunded_at')}))
           GROUP BY b.resource_id`)
      : { rows: [] as { resource_id: string; collected: string; refunded: string }[] };
    for (const row of paid.rows) {
      const entry = counts.get(row.resource_id) ?? { ...ZERO };
      entry.advanceCollectedPaise = Number(row.collected);
      entry.advanceRefundedPaise = Number(row.refunded);
      counts.set(row.resource_id, entry);
    }
    // Whether advances are in use here at all: a service that takes one, or a payment.
    const [advanceService] = botIds.length
      ? await tx
          .select({ id: bookingServices.id })
          .from(bookingServices)
          .where(
            and(inArray(bookingServices.botId, botIds), ne(bookingServices.advanceKind, 'none')),
          )
          .limit(1)
      : [];
    const advanceInUse = advanceService !== undefined || paid.rows.length > 0;

    // What kept each resource busy, or closed, in the period.
    const ids = resources.map((r) => r.id);
    const busy = ids.length
      ? await tx
          .select({
            resourceId: bookings.resourceId,
            kind: bookings.kind,
            startsAt: bookings.startsAt,
            endsAt: bookings.endsAt,
          })
          .from(bookings)
          .where(
            and(
              inArray(bookings.resourceId, ids),
              lt(bookings.startsAt, end),
              gt(bookings.endsAt, from),
              or(
                and(
                  eq(bookings.kind, 'booking'),
                  inArray(bookings.status, ['confirmed', 'completed', 'no_show']),
                ),
                and(eq(bookings.kind, 'block'), eq(bookings.status, 'confirmed')),
              ),
            ),
          )
      : [];

    const clocks = new Map<string, Awaited<ReturnType<typeof getSkillSettings>>>();
    for (const botId of new Set(resources.map((r) => r.botId))) {
      clocks.set(botId, await getSkillSettings(tx, botId));
    }
    const byHour: HourOccupancy[] = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      openMinutes: 0,
      bookedMinutes: 0,
      bookings: 0,
    }));
    const reports: ResourceReport[] = [];
    for (const resource of resources) {
      const clock = clocks.get(resource.botId)!;
      const mine = busy.filter((b) => b.resourceId === resource.id);
      // Added during the period: open from then (it couldn't be booked before it existed).
      // Removed during it: open until then.
      const since = resource.createdAt > from ? resource.createdAt : from;
      const until = resource.archivedAt && resource.archivedAt < end ? resource.archivedAt : end;
      const full = occupancy({
        timeZone: clock.timezone,
        hours: resourceHours(resource) ?? clock.hours,
        from: since,
        to: until,
        booked: mine.filter((b) => b.kind === 'booking'),
        blocked: mine.filter((b) => b.kind === 'block'),
      });
      for (const hour of full.byHour) {
        const sum = byHour[hour.hour]!;
        sum.openMinutes += hour.openMinutes;
        sum.bookedMinutes += hour.bookedMinutes;
        sum.bookings += hour.bookings;
      }
      reports.push({
        resourceId: resource.id,
        name: resource.name,
        botId: resource.botId,
        openMinutes: full.openMinutes,
        bookedMinutes: full.bookedMinutes,
        blockedMinutes: full.blockedMinutes,
        ...(counts.get(resource.id) ?? ZERO),
      });
    }
    // Bookings on a resource removed before the period (a cancellation in it, say) still count.
    const listed = new Set(ids);
    const others = [...counts.keys()].filter((id) => !listed.has(id));
    if (others.length > 0) {
      const gone = await tx
        .select()
        .from(bookingResources)
        .where(inArray(bookingResources.id, others));
      for (const resource of gone) {
        reports.push({
          resourceId: resource.id,
          name: resource.name,
          botId: resource.botId,
          openMinutes: 0,
          bookedMinutes: 0,
          blockedMinutes: 0,
          ...(counts.get(resource.id) ?? ZERO),
        });
      }
    }

    const sum = (key: keyof Counts) => reports.reduce((n, r) => n + r[key], 0);
    return {
      timezone,
      days,
      from: fromDay,
      to: today,
      made: { chat: sum('madeInChat'), team: sum('madeByTeam') },
      cancelled: {
        customer: sum('cancelledByCustomer'),
        team: sum('cancelledByTeam'),
        system: sum('cancelledBySystem'),
      },
      noShows: sum('noShows'),
      completed: sum('completed'),
      notMarked: sum('notMarked'),
      openMinutes: reports.reduce((n, r) => n + r.openMinutes, 0),
      bookedMinutes: reports.reduce((n, r) => n + r.bookedMinutes, 0),
      resources: reports,
      byHour,
      // Milestone 2 (docs/BOOKINGS.md §11–§14): the advances collected and refunded in the
      // period, in paise. Null when no service in view takes an advance and nothing was paid.
      advance: advanceInUse
        ? {
            collectedPaise: sum('advanceCollectedPaise'),
            refundedPaise: sum('advanceRefundedPaise'),
          }
        : null,
      definitions: BOOKING_INSIGHT_DEFINITIONS,
    };
  });
}

export type BookingsReport = Awaited<ReturnType<typeof bookingsReport>>;

/** Rupees with paise, as a spreadsheet reads a number: 50000 paise is 500.00. */
const rupees = (paise: number) => (paise / 100).toFixed(2);

/** Hours with one decimal: 90 minutes is 1.5. */
const hours = (minutes: number) => (Math.round((minutes / 60) * 10) / 10).toFixed(1);

/** A CSV a spreadsheet opens safely (cells that start like formulas defused, T-86): per resource. */
export function bookingsCsv(data: BookingsReport, botName: (id: string | null) => string): string {
  const header = [
    'bot',
    'resource',
    'open (hours)',
    'booked (hours)',
    'blocked (hours)',
    'how full (%)',
    'made in a chat',
    'made by the team',
    'cancelled by the customer',
    'cancelled by the team',
    'cancelled by Replyo',
    'no-shows',
    'completed',
    'not marked',
    'advance collected (₹)',
    'advance refunded (₹)',
  ];
  const rows = data.resources.map((r) => [
    botName(r.botId),
    r.name,
    hours(r.openMinutes),
    hours(r.bookedMinutes),
    hours(r.blockedMinutes),
    r.openMinutes > 0 ? Math.round((r.bookedMinutes / r.openMinutes) * 100) : '',
    r.madeInChat,
    r.madeByTeam,
    r.cancelledByCustomer,
    r.cancelledByTeam,
    r.cancelledBySystem,
    r.noShows,
    r.completed,
    r.notMarked,
    rupees(r.advanceCollectedPaise),
    rupees(r.advanceRefundedPaise),
  ]);
  const lines = rows.map((r) => r.map(csvCell).join(','));
  return `\uFEFF${[header.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`;
}
