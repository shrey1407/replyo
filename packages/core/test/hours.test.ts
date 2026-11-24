/**
 * Opening hours (EC-F09): weekly hours, overnight hours, holidays, special days and time zones,
 * computed by code. Instants are written in UTC; Kolkata is UTC+5:30 all year.
 */
import { describe, expect, it } from 'vitest';
import {
  hoursReport,
  OpeningHours,
  openMinutesSince,
  openState,
  parseWeeklyHours,
  wallClock,
} from '../src/index.js';

const IST = 'Asia/Kolkata';
/** 24 Nov 2026 is a Tuesday. "2026-11-24T14:05" in Kolkata. */
const ist = (local: string) => new Date(Date.parse(`${local}:00+05:30`));

const shop = OpeningHours.parse({
  weekly: {
    mon: [['10:00', '19:00']],
    tue: [['10:00', '19:00']],
    wed: [['10:00', '19:00']],
    thu: [['10:00', '19:00']],
    fri: [
      ['10:00', '13:00'],
      ['14:00', '19:00'],
    ],
    sat: [['10:00', '16:00']],
  },
  holidays: [{ date: '2026-11-26', name: 'Founders Day' }],
  special: [{ date: '2026-11-28', hours: [['12:00', '14:00']], name: 'Stock-taking' }],
});

describe('opening hours', () => {
  it('reads the clock in the business time zone', () => {
    expect(wallClock(new Date('2026-11-24T08:35:00Z'), IST)).toEqual({
      date: '2026-11-24',
      minutes: 14 * 60 + 5,
    });
    // The same instant is still Monday evening in New York.
    expect(wallClock(new Date('2026-11-24T03:00:00Z'), 'America/New_York').date).toBe('2026-11-23');
  });

  it('is open inside the weekly hours and says when it closes', () => {
    const state = openState(shop, ist('2026-11-24T14:05'), IST);
    expect(state).toMatchObject({ open: true, closesAt: { date: '2026-11-24', minutes: 19 * 60 } });
    expect(openState(shop, ist('2026-11-24T19:00'), IST).open).toBe(false);
    expect(openState(shop, ist('2026-11-24T09:59'), IST)).toMatchObject({
      open: false,
      nextOpening: { date: '2026-11-24', minutes: 600 },
    });
  });

  it('handles a lunch break', () => {
    expect(openState(shop, ist('2026-11-27T13:30'), IST)).toMatchObject({
      open: false,
      nextOpening: { date: '2026-11-27', minutes: 14 * 60 },
    });
  });

  it('closes on a holiday and uses a special day’s hours', () => {
    expect(openState(shop, ist('2026-11-26T12:00'), IST)).toMatchObject({
      open: false,
      nextOpening: { date: '2026-11-27', minutes: 600 },
    });
    // Saturday's 10:00–16:00 is replaced by 12:00–14:00.
    expect(openState(shop, ist('2026-11-28T11:00'), IST).open).toBe(false);
    expect(openState(shop, ist('2026-11-28T13:00'), IST).open).toBe(true);
  });

  it('skips a closed Sunday to Monday’s opening', () => {
    expect(openState(shop, ist('2026-11-29T11:00'), IST)).toMatchObject({
      open: false,
      nextOpening: { date: '2026-11-30', minutes: 600 },
    });
  });

  it('runs overnight hours past midnight (18:00–02:00)', () => {
    const bar = OpeningHours.parse({ weekly: { fri: [['18:00', '02:00']] } });
    // Friday 27 Nov, then 01:30 on Saturday is still Friday's opening.
    expect(openState(bar, ist('2026-11-27T23:00'), IST).open).toBe(true);
    expect(openState(bar, ist('2026-11-28T01:30'), IST)).toMatchObject({
      open: true,
      since: { date: '2026-11-27', minutes: 18 * 60 },
      closesAt: { date: '2026-11-28', minutes: 120 },
    });
    expect(openState(bar, ist('2026-11-28T02:30'), IST).open).toBe(false);
    expect(hoursReport(bar, ist('2026-11-28T01:30'), IST).closes_at).toBe('02:00');
    expect(hoursReport(bar, ist('2026-11-27T23:00'), IST).closes_at).toBe('02:00 (Saturday)');
    expect(hoursReport(bar, ist('2026-11-27T23:00'), IST).weekly.Friday).toBe(
      '18:00–02:00 (overnight)',
    );
  });

  it('counts only open minutes towards a wait', () => {
    // Asked for a person at 21:00 on Monday; the shop opens at 10:00 on Tuesday.
    const asked = ist('2026-11-23T21:00');
    expect(openMinutesSince(shop, asked, ist('2026-11-24T09:00'), IST)).toBe(0);
    expect(openMinutesSince(shop, asked, ist('2026-11-24T10:14'), IST)).toBe(14);
    // Asked while open: the whole wait counts.
    expect(openMinutesSince(shop, ist('2026-11-24T11:00'), ist('2026-11-24T11:20'), IST)).toBe(20);
  });

  it('reports facts for the AI: now, today, the week and coming closures', () => {
    const report = hoursReport(shop, ist('2026-11-24T14:05'), IST, '2026-11-26');
    expect(report).toMatchObject({
      timezone: IST,
      now: { date: '2026-11-24', day: 'Tuesday', time: '14:05' },
      open_now: true,
      today: '10:00–19:00',
      requested: { date: '2026-11-26', day: 'Thursday', hours: 'closed (Founders Day)' },
    });
    expect(report.weekly).toMatchObject({ Friday: '10:00–13:00, 14:00–19:00', Sunday: 'closed' });
    expect(report.coming_up).toEqual([
      { date: '2026-11-26', name: 'Founders Day', hours: 'closed' },
      { date: '2026-11-28', name: 'Stock-taking', hours: '12:00–14:00' },
    ]);
  });

  it('refuses hours that make no sense', () => {
    const bad = (input: unknown) => OpeningHours.safeParse(input).success;
    expect(bad({ weekly: { mon: [['10:00', '10:00']] } })).toBe(false);
    expect(bad({ weekly: { mon: [['25:00', '10:00']] } })).toBe(false);
    expect(bad({ weekly: { funday: [['10:00', '11:00']] } })).toBe(false);
    expect(bad({ weekly: {}, timezone: 'Mars/Olympus' })).toBe(false);
    expect(bad({ weekly: {}, holidays: [{ date: '2026-13-01' }] })).toBe(false);
    expect(bad({ weekly: { mon: [['00:00', '24:00']] }, timezone: 'Asia/Kolkata' })).toBe(true);
  });
});

describe('weekly hours typed as a line', () => {
  it('reads day ranges, lists, breaks and closed days', () => {
    expect(
      parseWeeklyHours('mon-fri 10:00-19:00; sat 10:00-13:00 14:00-17:00; sun closed'),
    ).toEqual({
      mon: [['10:00', '19:00']],
      tue: [['10:00', '19:00']],
      wed: [['10:00', '19:00']],
      thu: [['10:00', '19:00']],
      fri: [['10:00', '19:00']],
      sat: [
        ['10:00', '13:00'],
        ['14:00', '17:00'],
      ],
      sun: [],
    });
    expect(parseWeeklyHours('fri-mon 18:00-2:00')).toEqual({
      fri: [['18:00', '02:00']],
      sat: [['18:00', '02:00']],
      sun: [['18:00', '02:00']],
      mon: [['18:00', '02:00']],
    });
    expect(Object.keys(parseWeeklyHours('daily 9:00-21:00'))).toHaveLength(7);
    expect(() => parseWeeklyHours('funday 10:00-12:00')).toThrow(/isn't a day/);
    expect(() => parseWeeklyHours('mon 10-12')).toThrow(/time range/);
    expect(() => parseWeeklyHours('mon')).toThrow(/needs hours/);
  });
});
