/**
 * How full a resource was (docs/BOOKINGS.md §16): the pure occupancy maths on its own. Open time
 * from the opening hours (overnight spans, holidays), less blocks; booked time inside it; both by
 * hour of the day. Kolkata is UTC+5:30 all year; 2026-11-28 is a Saturday.
 */
import { describe, expect, it } from 'vitest';
import { instantOf, occupancy, OpeningHours, type OccupancyInput } from '../src/index.js';

const TZ = 'Asia/Kolkata';
const SAT = '2026-11-28';
const SUN = '2026-11-29';
const MON = '2026-11-30';

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const at = (date: string, time: string) => instantOf(date, minutesOf(time), TZ);
const range = (date: string, from: string, to: string, toDate = date) => ({
  startsAt: at(date, from),
  endsAt: at(toDate, to),
});

const daily = (from: string, to: string, extra: Record<string, unknown> = {}) =>
  OpeningHours.parse({
    weekly: Object.fromEntries(
      ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [[from, to]]]),
    ),
    ...extra,
  });

/** Saturday and Sunday, open 6 am to 10 pm. */
const input = (fields: Partial<OccupancyInput> = {}): OccupancyInput => ({
  timeZone: TZ,
  hours: daily('06:00', '22:00'),
  from: at(SAT, '00:00'),
  to: at(MON, '00:00'),
  booked: [],
  blocked: [],
  ...fields,
});

const hour = (result: ReturnType<typeof occupancy>, h: number) => result.byHour[h]!;

describe('occupancy', () => {
  it('counts the open minutes of the period, and nothing booked yet', () => {
    const result = occupancy(input());
    expect(result).toMatchObject({ openMinutes: 2 * 16 * 60, bookedMinutes: 0, blockedMinutes: 0 });
    expect(result.byHour).toHaveLength(24);
    expect(hour(result, 5).openMinutes).toBe(0);
    expect(hour(result, 6).openMinutes).toBe(120);
    expect(hour(result, 21).openMinutes).toBe(120);
    expect(hour(result, 22).openMinutes).toBe(0);
  });

  it('counts booked minutes inside the open time only, back-to-back bookings once each', () => {
    const result = occupancy(
      input({
        booked: [
          range(SAT, '18:00', '19:00'),
          range(SAT, '19:00', '20:30'),
          // Runs past closing (the team booked it anyway): only 9:30–10 pm is open time.
          range(SUN, '21:30', '23:00'),
        ],
      }),
    );
    expect(result.bookedMinutes).toBe(60 + 90 + 30);
    expect(hour(result, 18)).toEqual({
      hour: 18,
      openMinutes: 120,
      bookedMinutes: 60,
      bookings: 1,
    });
    expect(hour(result, 19)).toMatchObject({ bookedMinutes: 60, bookings: 1 });
    expect(hour(result, 20)).toMatchObject({ bookedMinutes: 30, bookings: 0 });
    expect(hour(result, 21)).toMatchObject({ bookedMinutes: 30, bookings: 1 });
    expect(hour(result, 22)).toMatchObject({ openMinutes: 0, bookedMinutes: 0 });
  });

  it('takes the blocks out of the open time', () => {
    const result = occupancy(
      input({
        blocked: [range(SUN, '05:00', '08:00')],
        booked: [range(SUN, '09:00', '10:00')],
      }),
    );
    // 5–6 am was closed anyway: two hours of open time went.
    expect(result).toMatchObject({
      openMinutes: 2 * 16 * 60 - 120,
      blockedMinutes: 120,
      bookedMinutes: 60,
    });
    expect(hour(result, 6).openMinutes).toBe(60);
    expect(hour(result, 9)).toMatchObject({ openMinutes: 120, bookedMinutes: 60 });
  });

  it('never counts a booking twice, even when two overlap (one marked, one made later)', () => {
    const result = occupancy(
      input({ booked: [range(SAT, '10:00', '12:00'), range(SAT, '11:00', '13:00')] }),
    );
    expect(result.bookedMinutes).toBe(180);
    expect(hour(result, 11).bookedMinutes).toBe(60);
  });

  it('keeps to the period: time and bookings outside it don’t count', () => {
    const result = occupancy(
      input({
        from: at(SAT, '00:00'),
        to: at(SUN, '00:00'),
        booked: [range(SAT, '21:00', '22:00'), range(SUN, '10:00', '11:00')],
      }),
    );
    expect(result).toMatchObject({ openMinutes: 16 * 60, bookedMinutes: 60 });
    expect(hour(result, 10).bookings).toBe(0);
  });

  it('follows overnight hours and holidays, like the slots do', () => {
    // A turf open 6 pm to 2 am: Saturday has Friday night's last two hours, and its own evening.
    const turf = daily('18:00', '02:00');
    const saturday = occupancy(
      input({
        hours: turf,
        to: at(SUN, '00:00'),
        booked: [range(SAT, '23:00', '01:00', SUN)],
      }),
    );
    expect(saturday).toMatchObject({ openMinutes: 120 + 360, bookedMinutes: 60 });
    expect(hour(saturday, 1).openMinutes).toBe(60);
    expect(hour(saturday, 23)).toMatchObject({ openMinutes: 60, bookedMinutes: 60, bookings: 1 });

    const holiday = occupancy(
      input({ hours: daily('06:00', '22:00', { holidays: [{ date: SUN, name: 'Diwali' }] }) }),
    );
    expect(holiday.openMinutes).toBe(16 * 60);
  });

  it('a resource without hours is never open', () => {
    const result = occupancy(input({ hours: undefined, booked: [range(SAT, '10:00', '11:00')] }));
    expect(result).toMatchObject({ openMinutes: 0, bookedMinutes: 0 });
    expect(hour(result, 10).bookings).toBe(1);
  });

  it('an empty period is empty', () => {
    expect(occupancy(input({ to: at(SAT, '00:00') })).openMinutes).toBe(0);
  });
});
