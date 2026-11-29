import type { BookingView } from './views.js';

/**
 * Why a booking change was refused (docs/BOOKINGS.md §7, "Errors"): a stable code for the
 * dashboard and the tools, and a message written for a person. The API maps each code to its
 * status: slot_taken, too_many_bookings, past_deadline and has_bookings are 409; outside_hours,
 * too_soon and too_far 422; not_found 404; invalid_input 400.
 */
export type BookingErrorCode =
  | 'slot_taken'
  | 'outside_hours'
  | 'too_soon'
  | 'too_far'
  | 'too_many_bookings'
  | 'past_deadline'
  | 'has_bookings'
  | 'not_found'
  | 'invalid_input';

export const BOOKING_ERROR_STATUS: Record<BookingErrorCode, number> = {
  slot_taken: 409,
  outside_hours: 422,
  too_soon: 422,
  too_far: 422,
  too_many_bookings: 409,
  past_deadline: 409,
  has_bookings: 409,
  not_found: 404,
  invalid_input: 400,
};

export class BookingError extends Error {
  constructor(
    readonly code: BookingErrorCode,
    message: string,
    /** has_bookings: the bookings in the way, for the owner to see. */
    readonly bookings?: BookingView[],
  ) {
    super(message);
    this.name = 'BookingError';
  }
}
