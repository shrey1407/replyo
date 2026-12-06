/**
 * The reminder windows (docs/BOOKINGS.md §15), on their own: which reminder a confirmed booking
 * is due for at a given moment. The SQL that finds candidates (migration 0031) follows the same
 * rules; bookings-reminders.int.test.ts runs the two together.
 */
import { describe, expect, it } from 'vitest';
import { dueReminder, reminderTime, type ReminderRules, type ReminderState } from '../src/index.js';

const HOUR = 3_600_000;
/** Mon 30 Nov 2026, 6 pm in Kolkata. */
const START = new Date('2026-11-30T12:30:00Z');
const at = (hoursBefore: number) => new Date(START.getTime() - hoursBefore * HOUR);
const BOTH: ReminderRules = { remindDayBefore: true, remindHoursBefore: 2 };

const booking = (change: Partial<ReminderState> = {}): ReminderState => ({
  startsAt: START,
  // Made three days before.
  createdAt: at(72),
  dayReminderAt: null,
  hoursReminderAt: null,
  ...change,
});

describe('reminderTime', () => {
  it('is 24 hours before for the day before, and the bot’s hours before for the other', () => {
    expect(reminderTime(START, 'day', BOTH)).toEqual(at(24));
    expect(reminderTime(START, 'hours', BOTH)).toEqual(at(2));
    expect(reminderTime(START, 'hours', { ...BOTH, remindHoursBefore: 12 })).toEqual(at(12));
  });

  it('is none when switched off', () => {
    expect(reminderTime(START, 'day', { ...BOTH, remindDayBefore: false })).toBeNull();
    expect(reminderTime(START, 'hours', { ...BOTH, remindHoursBefore: 0 })).toBeNull();
  });
});

describe('dueReminder', () => {
  it('nothing before the first window opens', () => {
    expect(dueReminder(booking(), BOTH, at(30))).toBeNull();
    expect(dueReminder(booking(), BOTH, new Date(at(24).getTime() - 1))).toBeNull();
  });

  it('the day-before one from 24 hours before, until the second one’s time', () => {
    expect(dueReminder(booking(), BOTH, at(24))).toBe('day');
    expect(dueReminder(booking(), BOTH, at(3))).toBe('day');
    // From 2 hours before, only the closer one: one reminder after an outage, not two.
    expect(dueReminder(booking(), BOTH, at(2))).toBe('hours');
    expect(dueReminder(booking(), BOTH, at(1))).toBe('hours');
  });

  it('each one once', () => {
    expect(dueReminder(booking({ dayReminderAt: at(23) }), BOTH, at(20))).toBeNull();
    expect(dueReminder(booking({ dayReminderAt: at(23) }), BOTH, at(2))).toBe('hours');
    expect(
      dueReminder(booking({ dayReminderAt: at(23), hoursReminderAt: at(2) }), BOTH, at(1)),
    ).toBeNull();
  });

  it('never at or after the start', () => {
    expect(dueReminder(booking(), BOTH, START)).toBeNull();
    expect(dueReminder(booking(), BOTH, new Date(START.getTime() + 60_000))).toBeNull();
    expect(dueReminder(booking(), BOTH, new Date(START.getTime() - 60_000))).toBe('hours');
  });

  it('not for a booking made less than an hour before the reminder’s time', () => {
    // Made at 5:30 pm the day before: the confirmation is a reminder enough.
    const late = booking({ createdAt: at(24.5) });
    expect(dueReminder(late, BOTH, at(24))).toBeNull();
    expect(dueReminder(late, BOTH, at(10))).toBeNull();
    // …but its 2-hours-before one still comes.
    expect(dueReminder(late, BOTH, at(2))).toBe('hours');
    // An hour before exactly is early enough.
    expect(dueReminder(booking({ createdAt: at(25) }), BOTH, at(24))).toBe('day');
    // Made 2.5 hours before the start: no reminder at all.
    const sameDay = booking({ createdAt: at(2.5) });
    expect(dueReminder(sameDay, BOTH, at(2))).toBeNull();
    expect(dueReminder(sameDay, BOTH, at(1))).toBeNull();
  });

  it('a second reminder that doesn’t apply still stops a late first one', () => {
    // Made 2.5 hours before, after the day-before window opened: neither goes.
    expect(dueReminder(booking({ createdAt: at(2.5) }), BOTH, at(1.5))).toBeNull();
  });

  it('follows the bot’s choices', () => {
    const dayOnly: ReminderRules = { remindDayBefore: true, remindHoursBefore: 0 };
    expect(dueReminder(booking(), dayOnly, at(1))).toBe('day');
    const hoursOnly: ReminderRules = { remindDayBefore: false, remindHoursBefore: 3 };
    expect(dueReminder(booking(), hoursOnly, at(20))).toBeNull();
    expect(dueReminder(booking(), hoursOnly, at(3))).toBe('hours');
    const none: ReminderRules = { remindDayBefore: false, remindHoursBefore: 0 };
    expect(dueReminder(booking(), none, at(1))).toBeNull();
  });
});
