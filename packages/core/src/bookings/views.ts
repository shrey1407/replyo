import type { schema } from '@replyo/db';
import { OpeningHours } from '../skills/hours.js';
import { advanceOf, advancePaise, type Advance } from './advance.js';

/**
 * What the dashboard's API answers with (docs/BOOKINGS.md §7, "Shapes"): the contract the
 * dashboard is built against, so field names here never change without the doc.
 */

export type Booking = typeof schema.bookings.$inferSelect;
export type BookingResource = typeof schema.bookingResources.$inferSelect;
export type BookingService = typeof schema.bookingServices.$inferSelect;

export interface BookingView {
  id: string;
  /** BK-XXXX; null for a block. */
  reference: string | null;
  kind: Booking['kind'];
  status: Booking['status'];
  serviceId: string | null;
  serviceName: string | null;
  resourceId: string;
  resourceName: string;
  startsAt: Date;
  endsAt: Date;
  holdExpiresAt: Date | null;
  customerName: string | null;
  customerPhone: string | null;
  phoneVerified: boolean;
  note: string | null;
  blockReason: string | null;
  source: Booking['source'];
  conversationId: string | null;
  pricePaise: number | null;
  createdAt: Date;
  cancelledAt: Date | null;
  cancelReason: string | null;
  cancelledBy: Booking['cancelledBy'];
  /**
   * After the team approved, declined or cancelled it: whether the customer was told in their
   * chat. False: the app didn't allow a message then ("customer not told — call them").
   */
  customerNotified?: boolean;
  /** Milestone 2 (§13, §14): the advance worked out when it was held; 0 for none. */
  advancePaise: number;
  paymentStatus: Booking['paymentStatus'];
  paidAt: Date | null;
  /** Milestone 3 (§15): the reminders before it dealt with so far, once there is one. */
  reminders?: ReminderView[];
}

/** A reminder before a booking, dealt with (sent, or why it couldn't be). */
export interface ReminderView {
  /** day: 24 hours before; hours: the bot's hours before. */
  kind: 'day' | 'hours';
  at: Date;
  /** sent: a message in their chat; no_template, not_allowed: why there wasn't one. */
  outcome: NonNullable<Booking['dayReminder']>;
  /**
   * A sent one's message as it is now (queued, sent, delivered, read; failed or cancelled with
   * the send queue's reason), when it was looked up and still exists.
   */
  delivery?: { status: string; error: string | null; template: boolean };
}

type Deliveries = ReadonlyMap<string, NonNullable<ReminderView['delivery']>>;

function remindersOf(row: Booking, deliveries?: Deliveries): ReminderView[] {
  const out: ReminderView[] = [];
  const add = (
    kind: ReminderView['kind'],
    at: Date | null,
    outcome: Booking['dayReminder'],
    id: string | null,
  ) => {
    if (!at || !outcome) return;
    const delivery = id ? deliveries?.get(id) : undefined;
    out.push({ kind, at, outcome, ...(delivery ? { delivery } : {}) });
  };
  add('day', row.dayReminderAt, row.dayReminder, row.dayReminderMessageId);
  add('hours', row.hoursReminderAt, row.hoursReminder, row.hoursReminderMessageId);
  return out;
}

export function bookingView(
  row: Booking,
  resourceName: string,
  /** The reminders' messages (reminders.ts reminderDeliveries), when the caller looked them up. */
  deliveries?: Deliveries,
): BookingView {
  const reminders = remindersOf(row, deliveries);
  return {
    id: row.id,
    reference: row.reference,
    kind: row.kind,
    status: row.status,
    serviceId: row.serviceId,
    serviceName: row.serviceName,
    resourceId: row.resourceId,
    resourceName,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    holdExpiresAt: row.holdExpiresAt,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    phoneVerified: row.phoneVerified,
    note: row.note,
    blockReason: row.blockReason,
    source: row.source,
    conversationId: row.conversationId,
    pricePaise: row.pricePaise,
    createdAt: row.createdAt,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    cancelledBy: row.cancelledBy,
    ...(row.customerNotified === null ? {} : { customerNotified: row.customerNotified }),
    advancePaise: row.advancePaise,
    paymentStatus: row.paymentStatus,
    paidAt: row.paidAt,
    ...(reminders.length > 0 ? { reminders } : {}),
  };
}

export interface ResourceView {
  id: string;
  name: string;
  /** Its own opening hours; null: the bot's. */
  hours: OpeningHours | null;
  active: boolean;
  createdAt: Date;
}

/** Stored hours that no longer parse count as none (like the bot's own, skills/settings.ts). */
export function resourceHours(row: Pick<BookingResource, 'hours'>): OpeningHours | null {
  if (!row.hours) return null;
  const parsed = OpeningHours.safeParse(row.hours);
  return parsed.success ? parsed.data : null;
}

export function resourceView(row: BookingResource): ResourceView {
  return {
    id: row.id,
    name: row.name,
    hours: resourceHours(row),
    active: row.active,
    createdAt: row.createdAt,
  };
}

export interface ServiceView {
  id: string;
  name: string;
  description: string | null;
  durationMinutes: number;
  stepMinutes: number;
  bufferMinutes: number;
  pricePaise: number;
  resourceIds: string[];
  active: boolean;
  /** Milestone 2 (§11): what a chat booking pays online to be confirmed. */
  advance: Advance;
  /** The advance worked out from today's price (read-only: the dashboard shows it). */
  advancePaise: number;
}

export function serviceView(row: BookingService, resourceIds: string[]): ServiceView {
  const advance = advanceOf(row);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    durationMinutes: row.durationMinutes,
    stepMinutes: row.stepMinutes,
    bufferMinutes: row.bufferMinutes,
    pricePaise: row.pricePaise,
    resourceIds,
    active: row.active,
    advance,
    advancePaise: advancePaise(row.pricePaise, advance),
  };
}
