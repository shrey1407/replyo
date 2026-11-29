import type { schema } from '@replyo/db';
import { OpeningHours } from '../skills/hours.js';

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
}

export function bookingView(row: Booking, resourceName: string): BookingView {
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
}

export function serviceView(row: BookingService, resourceIds: string[]): ServiceView {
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
  };
}
