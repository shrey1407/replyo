/**
 * Which slots are free (docs/BOOKINGS.md §4): the pure function, on its own. Overnight spans,
 * holidays and special days, buffers, the start step, the minimum notice, the window, holds that
 * ran out, several resources — and the clock it all runs on.
 */
import { describe, expect, it } from 'vitest';
import {
  freeSlots,
  freeSlotsByResource,
  instantOf,
  keepsBusy,
  OpeningHours,
  partOfDay,
  withinHours,
  type AvailabilityInput,
  type BusyBooking,
} from '../src/index.js';

const TZ = 'Asia/Kolkata';
/** 2026-11-28 is a Saturday. */
const SAT = '2026-11-28';
const SUN = '2026-11-29';
const MON = '2026-11-30';

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
/** An instant on the business's clock. */
const at = (date: string, time: string, timeZone = TZ) =>
  instantOf(date, minutesOf(time), timeZone);
/** "HH:MM" of each slot's start, on the business's clock. */
const times = (slots: { minutes: number }[]) =>
  slots.map(
    (s) =>
      `${String(Math.floor(s.minutes / 60)).padStart(2, '0')}:${String(s.minutes % 60).padStart(2, '0')}`,
  );

const daily = (from: string, to: string) =>
  OpeningHours.parse({
    weekly: Object.fromEntries(
      ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [[from, to]]]),
    ),
  });

const court = (id: string, name: string, hours = daily('10:00', '14:00')) => ({ id, name, hours });

function input(fields: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    // Friday evening: Saturday is all ahead.
    now: at('2026-11-27', '20:00'),
    timeZone: TZ,
    service: { durationMinutes: 60, stepMinutes: 60, bufferMinutes: 0 },
    resources: [court('a', 'Court 1')],
    from: SAT,
    to: SAT,
    minNoticeMinutes: 60,
    windowDays: 14,
    busy: [],
    ...fields,
  };
}

const booked = (
  resourceId: string,
  date: string,
  from: string,
  to: string,
  fields: Partial<BusyBooking> = {},
): BusyBooking => ({
  resourceId,
  kind: 'booking',
  status: 'confirmed',
  startsAt: at(date, from),
  busyUntil: at(date, to),
  holdExpiresAt: null,
  ...fields,
});

describe('the slot grid', () => {
  it('starts every step from the opening, and only where the whole booking fits', () => {
    expect(times(freeSlots(input()))).toEqual(['10:00', '11:00', '12:00', '13:00']);
    const quarter = freeSlots(
      input({ service: { durationMinutes: 60, stepMinutes: 15, bufferMinutes: 0 } }),
    );
    expect(times(quarter)[0]).toBe('10:00');
    expect(times(quarter).at(-1)).toBe('13:00');
    expect(quarter).toHaveLength(13);
  });

  it('fits a longer service (several hours) only where the span is long enough', () => {
    const three = input({ service: { durationMinutes: 180, stepMinutes: 60, bufferMinutes: 0 } });
    expect(times(freeSlots(three))).toEqual(['10:00', '11:00']);
    const five = input({ service: { durationMinutes: 300, stepMinutes: 60, bufferMinutes: 0 } });
    expect(freeSlots(five)).toEqual([]);
  });

  it('lets the buffer run past closing (cleaning up after the last slot is fine)', () => {
    const slots = freeSlots(
      input({ service: { durationMinutes: 60, stepMinutes: 60, bufferMinutes: 30 } }),
    );
    expect(times(slots).at(-1)).toBe('13:00');
    expect(slots.at(-1)!.endsAt).toEqual(at(SAT, '14:00'));
    expect(slots.at(-1)!.busyUntil).toEqual(at(SAT, '14:30'));
  });

  it('starts again from each opening on a day with a break', () => {
    const split = OpeningHours.parse({
      weekly: {
        sat: [
          ['10:00', '12:00'],
          ['16:30', '18:30'],
        ],
      },
    });
    expect(times(freeSlots(input({ resources: [court('a', 'Court 1', split)] })))).toEqual([
      '10:00',
      '11:00',
      '16:30',
      '17:30',
    ]);
  });

  it('gives each slot its business date and an end of start + duration', () => {
    const [first] = freeSlots(input());
    expect(first).toMatchObject({
      date: SAT,
      minutes: 600,
      startsAt: new Date('2026-11-28T04:30:00Z'),
      endsAt: new Date('2026-11-28T05:30:00Z'),
      resourceIds: ['a'],
    });
  });
});

describe('opening hours (planFor): overnight spans, holidays, special days', () => {
  const turf = OpeningHours.parse({
    weekly: { fri: [['18:00', '02:00']], sat: [['18:00', '02:00']] },
  });

  it('reads overnight hours: after midnight belongs to the next date, from the night before', () => {
    const resources = [court('t', 'Turf A', turf)];
    // Saturday: Friday night's last hours (00:00, 01:00), then Saturday evening until midnight.
    expect(times(freeSlots(input({ resources })))).toEqual([
      '00:00',
      '01:00',
      '18:00',
      '19:00',
      '20:00',
      '21:00',
      '22:00',
      '23:00',
    ]);
    // Sunday has no hours of its own: only Saturday night's, past midnight.
    expect(times(freeSlots(input({ resources, from: SUN, to: SUN })))).toEqual(['00:00', '01:00']);
    // A Saturday-night slot after midnight is Sunday's: it isn't shown for Saturday.
    expect(freeSlots(input({ resources })).every((slot) => slot.date === SAT)).toBe(true);
  });

  it('lets one booking run through midnight when the hours do', () => {
    const resources = [court('t', 'Turf A', turf)];
    const twoHours = freeSlots(
      input({ resources, service: { durationMinutes: 120, stepMinutes: 60, bufferMinutes: 0 } }),
    );
    expect(times(twoHours)).toContain('23:00');
    const last = twoHours.find((s) => s.minutes === 23 * 60)!;
    expect(last.endsAt).toEqual(at(SUN, '01:00'));
  });

  it('treats touching spans as one, across midnight too (open all day, every day)', () => {
    const always = daily('00:00', '24:00');
    const slots = freeSlots(
      input({
        resources: [court('h', 'Hall', always)],
        service: { durationMinutes: 120, stepMinutes: 60, bufferMinutes: 0 },
      }),
    );
    // 23:00 on Saturday runs into Sunday's hours, and is offered.
    expect(times(slots).at(-1)).toBe('23:00');
    expect(slots).toHaveLength(24);
  });

  it('closes on holidays, and a special day wins over the weekly hours and holidays', () => {
    const hours = OpeningHours.parse({
      weekly: { sat: [['10:00', '14:00']], sun: [['10:00', '14:00']] },
      holidays: [{ date: SAT, name: 'Festival' }],
      special: [{ date: SUN, hours: [['12:00', '13:00']], name: 'Half day' }],
    });
    const resources = [court('a', 'Court 1', hours)];
    expect(freeSlots(input({ resources }))).toEqual([]);
    expect(times(freeSlots(input({ resources, from: SUN, to: SUN })))).toEqual(['12:00']);
    const closedSpecial = OpeningHours.parse({
      weekly: { sat: [['10:00', '14:00']] },
      special: [{ date: SAT, hours: [] }],
    });
    expect(freeSlots(input({ resources: [court('a', 'Court 1', closedSpecial)] }))).toEqual([]);
  });

  it('a resource with no hours at all is never open', () => {
    expect(
      freeSlots(input({ resources: [{ id: 'x', name: 'Nobody', hours: undefined }] })),
    ).toEqual([]);
  });
});

describe('now, the minimum notice and the window', () => {
  it('drops starts sooner than the minimum notice (a start exactly at it stays)', () => {
    const now = at(SAT, '10:00');
    expect(times(freeSlots(input({ now, minNoticeMinutes: 60 })))).toEqual([
      '11:00',
      '12:00',
      '13:00',
    ]);
    expect(times(freeSlots(input({ now, minNoticeMinutes: 0 })))).toEqual([
      '10:00',
      '11:00',
      '12:00',
      '13:00',
    ]);
    expect(times(freeSlots(input({ now: at(SAT, '10:01'), minNoticeMinutes: 0 })))).toEqual([
      '11:00',
      '12:00',
      '13:00',
    ]);
    // Never anything in the past.
    expect(freeSlots(input({ now: at(SAT, '18:00'), minNoticeMinutes: 0 }))).toEqual([]);
  });

  it('offers today and the days after it up to the window, and nothing beyond', () => {
    const now = at(SAT, '08:00');
    const week = (windowDays: number | null) => [
      ...new Set(
        freeSlots(input({ now, from: SAT, to: '2026-12-05', windowDays })).map((s) => s.date),
      ),
    ];
    expect(week(1)).toEqual([SAT]);
    expect(week(3)).toEqual([SAT, SUN, MON]);
    expect(week(null)).toHaveLength(8);
  });

  it('gives nothing for a range that ends before it starts', () => {
    expect(freeSlots(input({ from: SUN, to: SAT }))).toEqual([]);
  });
});

describe('what keeps a resource busy', () => {
  it('drops starts whose busy range overlaps a booking; back to back is fine', () => {
    const slots = freeSlots(input({ busy: [booked('a', SAT, '11:00', '12:00')] }));
    expect(times(slots)).toEqual(['10:00', '12:00', '13:00']);
  });

  it('counts the buffer after each booking, its own and the one in the way', () => {
    const service = { durationMinutes: 60, stepMinutes: 60, bufferMinutes: 15 };
    // Booked 11:00–12:00, busy until 12:15: 12:00 can't start, and 10:00's cleaning would run
    // into 11:00.
    const slots = freeSlots(input({ service, busy: [booked('a', SAT, '11:00', '12:15')] }));
    expect(times(slots)).toEqual(['13:00']);
  });

  it('keeps different durations from overlapping', () => {
    // A 90-minute session from 10:30 blocks both 10:00 and 11:00 hour-long slots.
    const slots = freeSlots(input({ busy: [booked('a', SAT, '10:30', '12:00')] }));
    expect(times(slots)).toEqual(['12:00', '13:00']);
  });

  it('ignores holds that ran out, and bookings that no longer keep anything busy', () => {
    const now = at('2026-11-27', '20:00');
    const ranOut = booked('a', SAT, '10:00', '11:00', {
      status: 'held',
      holdExpiresAt: new Date(now.getTime() - 1),
    });
    const stillHeld = booked('a', SAT, '11:00', '12:00', {
      status: 'held',
      holdExpiresAt: new Date(now.getTime() + 60_000),
    });
    const gone = (['cancelled', 'expired', 'completed', 'no_show'] as const).map((status) =>
      booked('a', SAT, '12:00', '13:00', { status }),
    );
    const waiting = booked('a', SAT, '13:00', '14:00', { status: 'pending_approval' });
    const slots = freeSlots(input({ now, busy: [ranOut, stillHeld, ...gone, waiting] }));
    expect(times(slots)).toEqual(['10:00', '12:00']);
    expect(keepsBusy(ranOut, now)).toBe(false);
    expect(keepsBusy(stillHeld, now)).toBe(true);
  });

  it('keeps bookings off a block', () => {
    const block = booked('a', SAT, '09:00', '12:30', { kind: 'block' });
    expect(times(freeSlots(input({ busy: [block] })))).toEqual(['13:00']);
  });

  it('can leave bookings out, to tell "taken" from "closed"', () => {
    const busy = [booked('a', SAT, '10:00', '14:00')];
    expect(freeSlots(input({ busy }))).toEqual([]);
    expect(freeSlots(input({ busy, ignoreBusy: true }))).toHaveLength(4);
  });
});

describe('several resources', () => {
  const resources = [court('c2', 'Court 2'), court('c10', 'Court 10'), court('c1', 'Court 1')];

  it('shows one slot per time, with every resource free then', () => {
    const slots = freeSlots(input({ resources, busy: [booked('c2', SAT, '11:00', '12:00')] }));
    expect(times(slots)).toEqual(['10:00', '11:00', '12:00', '13:00']);
    expect(slots[1]!.resourceIds.sort()).toEqual(['c1', 'c10']);
    // The dashboard sees each resource on its own.
    expect(freeSlotsByResource(input({ resources }))).toHaveLength(12);
  });

  it('takes the resource with the fewest bookings that day, then by name (Court 2 before 10)', () => {
    const busy = [
      booked('c1', SAT, '10:00', '11:00'),
      booked('c1', SAT, '12:00', '13:00'),
      booked('c10', SAT, '13:00', '14:00'),
      // Another day's, and a block, count for nothing.
      booked('c2', SUN, '10:00', '11:00'),
      booked('c2', SAT, '12:00', '13:00', { kind: 'block' }),
    ];
    const slots = freeSlots(input({ resources, busy }));
    const at11 = slots.find((s) => s.minutes === 11 * 60)!;
    expect(at11.resourceIds).toEqual(['c2', 'c10', 'c1']);
    const atTen = slots.find((s) => s.minutes === 10 * 60)!;
    expect(atTen.resourceIds).toEqual(['c2', 'c10']);
  });

  it('uses each resource’s own hours', () => {
    const morning = court('m', 'Morning court', daily('06:00', '08:00'));
    const slots = freeSlots(
      input({ resources: [morning, court('a', 'Court 1')], now: at('2026-11-27', '12:00') }),
    );
    expect(times(slots)).toEqual(['06:00', '07:00', '10:00', '11:00', '12:00', '13:00']);
    expect(slots[0]!.resourceIds).toEqual(['m']);
  });
});

describe('the clock', () => {
  it('is the business’s own time zone', () => {
    expect(at(SAT, '18:00')).toEqual(new Date('2026-11-28T12:30:00Z'));
    expect(instantOf(SAT, 24 * 60 + 30, TZ)).toEqual(new Date('2026-11-28T19:00:00Z'));
    const london = freeSlots(
      input({ timeZone: 'Europe/London', now: new Date('2026-11-27T12:00:00Z') }),
    );
    expect(london[0]!.startsAt).toEqual(new Date('2026-11-28T10:00:00Z'));
  });

  it('never offers one start twice when summer time skips an hour', () => {
    const ny = 'America/New_York';
    const slots = freeSlotsByResource(
      input({
        timeZone: ny,
        resources: [court('a', 'Court 1', daily('00:00', '24:00'))],
        from: '2026-03-08',
        to: '2026-03-08',
        now: new Date('2026-03-01T00:00:00Z'),
        windowDays: null,
      }),
    );
    const starts = slots.map((s) => s.startsAt.getTime());
    expect(new Set(starts).size).toBe(starts.length);
    expect(slots).toHaveLength(23);
  });
});

describe('a booking typed in by the team (withinHours)', () => {
  const hours = daily('10:00', '14:00');

  it('fits inside one open span, at any minute', () => {
    expect(withinHours(hours, TZ, at(SAT, '12:20'), 60)).toBe(true);
    expect(withinHours(hours, TZ, at(SAT, '13:30'), 60)).toBe(false);
    expect(withinHours(hours, TZ, at(SAT, '09:30'), 60)).toBe(false);
    expect(withinHours(undefined, TZ, at(SAT, '12:00'), 60)).toBe(false);
  });

  it('follows overnight hours', () => {
    const turf = OpeningHours.parse({ weekly: { sat: [['18:00', '02:00']] } });
    expect(withinHours(turf, TZ, at(SUN, '01:00'), 60)).toBe(true);
    expect(withinHours(turf, TZ, at(SUN, '01:30'), 60)).toBe(false);
    expect(withinHours(turf, TZ, at(SAT, '23:30'), 120)).toBe(true);
  });
});

describe('the part of the day', () => {
  it('reads morning, afternoon and evening; after midnight is the night before', () => {
    expect(partOfDay(minutesOf('04:00'))).toBe('morning');
    expect(partOfDay(minutesOf('09:00'))).toBe('morning');
    expect(partOfDay(minutesOf('12:00'))).toBe('afternoon');
    expect(partOfDay(minutesOf('16:59'))).toBe('afternoon');
    expect(partOfDay(minutesOf('18:00'))).toBe('evening');
    expect(partOfDay(minutesOf('23:30'))).toBe('evening');
    expect(partOfDay(minutesOf('01:00'))).toBe('night');
  });
});
