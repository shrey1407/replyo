/**
 * The dashboard's bookings sums (docs/BOOKINGS.md): rupees from paise, times on the bot's clock
 * ("Sat 28 Nov, 6–7 pm"), opening hours read like packages/core reads them, where each booking
 * sits on the day grid, and (milestone 2) advances: how they're typed, said and shown, and which
 * money actions show. Kolkata is UTC+5:30 all year; 28 Nov 2026 is a Saturday.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import {
  advanceFormOf,
  advanceFrom,
  advanceLabel,
  bookingsIn,
  canRefund,
  closedSpans,
  dayPaymentLookOf,
  FALLBACK_HOURS,
  gridRange,
  LEGEND,
  LOOKS,
  lookOf,
  onDay,
  openSpans,
  paymentLookOf,
  paymentsProblem,
  placeBookings,
  problemText,
  reminderLines,
  waitingOnPayments,
  weeklySummary,
  type AdvanceForm,
} from '../src/bookings';
import {
  actionWords,
  clockLabel,
  dayLabel,
  instantAt,
  isDate,
  longDayLabel,
  minutesInWords,
  minutesIntoDay,
  paiseOf,
  rupees,
  rupeesInput,
  slotLabel,
  timeRangeLabel,
  todayIn,
  wallClock,
} from '../src/format';
import type { Booking, BookingPayments, OpeningHours, PaymentStatus } from '../src/types';

const IST = 'Asia/Kolkata';
/** "2026-11-28T18:00" on Kolkata's clock, as an ISO instant. */
const ist = (local: string) => new Date(`${local}:00+05:30`).toISOString();

let next = 0;
function booking(change: Partial<Booking>): Booking {
  next += 1;
  return {
    id: `b${next}`,
    reference: `BK-${next}`,
    kind: 'booking',
    status: 'confirmed',
    serviceId: 's1',
    serviceName: '5-a-side match',
    resourceId: 'r1',
    resourceName: 'Turf A',
    startsAt: ist('2026-11-28T18:00'),
    endsAt: ist('2026-11-28T19:00'),
    holdExpiresAt: null,
    customerName: 'Asha',
    customerPhone: null,
    phoneVerified: false,
    note: null,
    blockReason: null,
    source: 'dashboard',
    conversationId: null,
    pricePaise: 120_000,
    advancePaise: 0,
    paymentStatus: 'none',
    paidAt: null,
    createdAt: ist('2026-11-27T10:00'),
    cancelledAt: null,
    cancelReason: null,
    cancelledBy: null,
    ...change,
  };
}

describe('money', () => {
  it('writes paise as rupees, with Indian grouping', () => {
    expect(rupees(120_000)).toBe('₹1,200');
    expect(rupees(12_000_000)).toBe('₹1,20,000');
    expect(rupees(9_950)).toBe('₹99.50');
    expect(rupees(0)).toBe('₹0');
  });

  it('reads a typed price as paise, or says it is not one', () => {
    expect(paiseOf('1200')).toBe(120_000);
    expect(paiseOf('₹1,200')).toBe(120_000);
    expect(paiseOf(' Rs. 500 ')).toBe(50_000);
    expect(paiseOf('99.5')).toBe(9_950);
    expect(paiseOf('0')).toBe(0);
    expect(paiseOf('')).toBeNull();
    expect(paiseOf('12.345')).toBeNull();
    expect(paiseOf('twelve')).toBeNull();
    expect(paiseOf('-5')).toBeNull();
  });

  it('puts paise back in a rupee box the way it reads them', () => {
    expect(rupeesInput(120_000)).toBe('1200');
    expect(rupeesInput(9_950)).toBe('99.50');
    expect(rupeesInput(0)).toBe('0');
    for (const paise of [100, 50_050, 1]) expect(paiseOf(rupeesInput(paise))).toBe(paise);
  });
});

describe('the bot’s clock', () => {
  it('says minutes in words', () => {
    expect(minutesInWords(90)).toBe('1 hour 30 minutes');
    expect(minutesInWords(60)).toBe('1 hour');
    expect(minutesInWords(2_880)).toBe('2 days');
    expect(minutesInWords(10_080)).toBe('7 days');
    expect(minutesInWords(0)).toBe('no time');
  });

  it('says times and ranges the way the chat does', () => {
    expect(clockLabel(1_110)).toBe('6:30 pm');
    expect(clockLabel(720)).toBe('12 pm');
    expect(clockLabel(0)).toBe('12 am');
    expect(timeRangeLabel(1_080, 1_140)).toBe('6–7 pm');
    expect(timeRangeLabel(1_110, 1_170)).toBe('6:30–7:30 pm');
    expect(timeRangeLabel(660, 780)).toBe('11 am–1 pm');
    expect(timeRangeLabel(720, 780)).toBe('12–1 pm');
    expect(timeRangeLabel(1_380, 1_500)).toBe('11 pm–1 am');
  });

  it('labels a booking on the bot’s clock, whatever the computer’s', () => {
    expect(slotLabel(ist('2026-11-28T18:00'), ist('2026-11-28T19:00'), IST)).toBe(
      'Sat 28 Nov, 6–7 pm',
    );
    expect(slotLabel(ist('2026-11-28T23:00'), ist('2026-11-29T01:00'), IST)).toBe(
      'Sat 28 Nov, 11 pm–1 am',
    );
    expect(slotLabel(ist('2026-11-28T09:00'), ist('2026-11-30T09:00'), IST)).toBe(
      'Sat 28 Nov, 9 am – Mon 30 Nov, 9 am',
    );
    // The same instant on another bot's clock.
    expect(slotLabel('2026-11-28T12:30:00Z', '2026-11-28T13:30:00Z', 'Europe/London')).toBe(
      'Sat 28 Nov, 12:30–1:30 pm',
    );
  });

  it('turns a day and a time on a zone’s clock into the instant, clock changes included', () => {
    expect(instantAt('2026-11-28', 18 * 60, IST).toISOString()).toBe('2026-11-28T12:30:00.000Z');
    expect(instantAt('2026-07-01', 10 * 60, 'Europe/London').toISOString()).toBe(
      '2026-07-01T09:00:00.000Z',
    );
    expect(instantAt('2026-01-15', 9 * 60, 'America/New_York').toISOString()).toBe(
      '2026-01-15T14:00:00.000Z',
    );
    // London's clocks go forward at 01:00 on 29 March 2026: 02:00 is summer time.
    expect(instantAt('2026-03-29', 2 * 60, 'Europe/London').toISOString()).toBe(
      '2026-03-29T01:00:00.000Z',
    );
    expect(wallClock('2026-11-28T18:30:00Z', IST)).toEqual({ date: '2026-11-29', minutes: 0 });
    expect(todayIn(IST, Date.parse('2026-11-28T19:00:00Z'))).toBe('2026-11-29');
  });

  it('measures from the shown day’s midnight, below 0 for the day before', () => {
    expect(minutesIntoDay(ist('2026-11-28T18:00'), '2026-11-28', IST)).toBe(1_080);
    expect(minutesIntoDay(ist('2026-11-27T23:00'), '2026-11-28', IST)).toBe(-60);
    expect(minutesIntoDay(ist('2026-11-29T01:00'), '2026-11-28', IST)).toBe(1_500);
  });

  it('names days, and knows a real date', () => {
    expect(dayLabel('2026-11-28')).toBe('Sat 28 Nov');
    expect(longDayLabel('2026-11-28', '2026-11-28')).toBe('Saturday 28 November');
    expect(longDayLabel('2027-01-02', '2026-11-28')).toBe('Saturday 2 January 2027');
    expect(isDate('2026-11-28')).toBe(true);
    expect(isDate('2026-02-30')).toBe(false);
    expect(isDate('28-11-2026')).toBe(false);
    expect(isDate(null)).toBe(false);
  });
});

describe('opening hours', () => {
  const hours: OpeningHours = {
    weekly: {
      mon: [['09:00', '21:00']],
      tue: [['09:00', '21:00']],
      wed: [['09:00', '21:00']],
      thu: [['09:00', '21:00']],
      fri: [['18:00', '02:00']],
      sat: [['10:00', '14:00']],
    },
    holidays: [{ date: '2026-12-25', name: 'Christmas' }],
    special: [{ date: '2026-12-31', hours: [['10:00', '24:00']] }],
  };

  it('opens a day with the night before’s spill, then its own spans', () => {
    // Friday 27 Nov runs to 2 am on Saturday.
    expect(openSpans(hours, '2026-11-28')).toEqual([
      [0, 120],
      [600, 840],
    ]);
    expect(openSpans(hours, '2026-11-27')).toEqual([[1_080, 1_440]]);
    expect(openSpans(hours, '2026-11-29')).toEqual([]);
  });

  it('closes on a holiday; a special day wins', () => {
    expect(openSpans(hours, '2026-12-25')).toEqual([]);
    expect(openSpans(hours, '2026-12-31')).toEqual([[600, 1_440]]);
  });

  it('finds the closed time to shade within the grid’s hours', () => {
    expect(closedSpans([[600, 840]], 360, 1_380)).toEqual([
      [360, 600],
      [840, 1_380],
    ]);
    expect(closedSpans([], 360, 1_380)).toEqual([[360, 1_380]]);
    expect(closedSpans([[0, 1_440]], 360, 1_380)).toEqual([]);
  });

  it('sums up a week in a line', () => {
    expect(weeklySummary(hours)).toBe(
      'Mon–Thu 9 am–9 pm · Fri 6 pm–2 am · Sat 10 am–2 pm · Sun closed · 2 special days',
    );
    const daily: OpeningHours = {
      weekly: Object.fromEntries(
        ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['06:00', '23:00']]]),
      ),
    };
    expect(weeklySummary(daily)).toBe('Every day 6 am–11 pm');
    expect(
      weeklySummary({ weekly: { mon: [['09:00', '17:00']], tue: [['09:00', '17:00']] } }),
    ).toBe('Mon, Tue 9 am–5 pm · Wed–Sun closed');
  });
});

describe('the day grid', () => {
  const day = '2026-11-28';

  it('puts overlapping bookings side by side, and the rest full width', () => {
    const gone = booking({ status: 'cancelled' });
    const taken = booking({ customerName: 'Ravi' });
    const later = booking({ startsAt: ist(`${day}T20:00`), endsAt: ist(`${day}T21:00`) });
    const placed = placeBookings([later, taken, gone], day, IST);
    expect(placed.map((p) => [p.booking.id, p.start, p.end, p.lane, p.lanes])).toEqual([
      [gone.id, 1_080, 1_140, 0, 2],
      [taken.id, 1_080, 1_140, 1, 2],
      [later.id, 1_200, 1_260, 0, 1],
    ]);
  });

  it('cuts a booking from the night before to the shown day', () => {
    const late = booking({ startsAt: ist('2026-11-27T23:00'), endsAt: ist(`${day}T01:00`) });
    const [p] = placeBookings([late], day, IST);
    expect(p).toMatchObject({ start: 0, end: 60, cutStart: true, cutEnd: false });
    expect(onDay(late, day, IST)).toBe(true);
    expect(onDay(late, '2026-11-29', IST)).toBe(false);
  });

  it('fits its rows to the open hours and the bookings, in whole hours', () => {
    expect(gridRange([[540, 1_260]], [])).toEqual([540, 1_260]);
    expect(gridRange([[540, 1_260]], [{ start: 1_290, end: 1_350 }])).toEqual([540, 1_380]);
    expect(gridRange([], [])).toEqual(FALLBACK_HOURS);
    // At least four hours, never past midnight.
    expect(gridRange([[600, 660]], [])).toEqual([600, 840]);
    expect(gridRange([[1_320, 1_440]], [])).toEqual([1_200, 1_440]);
  });

  it('shows a block as blocked, and a removed one as removed', () => {
    expect(lookOf(booking({ kind: 'block' })).label).toBe('Blocked');
    expect(lookOf(booking({ kind: 'block', status: 'cancelled' })).label).toBe('Block removed');
    expect(lookOf(booking({ status: 'pending_approval' })).label).toBe('Waiting for approval');
  });
});

describe('refusals', () => {
  it('says a taken slot plainly', () => {
    const taken = new ApiError(409, 'slot_taken', 'slot_taken');
    expect(problemText(taken, { resource: 'Turf A' })).toBe(
      'Turf A is already booked at that time. Pick another time or another resource.',
    );
  });

  it('keeps the bookings a has_bookings refusal came with', () => {
    const inTheWay = [booking({})];
    const refusal = new ApiError(409, 'has_bookings', 'Bookings in the way', {
      error: 'has_bookings',
      bookings: inTheWay,
    });
    expect(bookingsIn(refusal)).toEqual(inTheWay);
    expect(bookingsIn(new ApiError(409, 'slot_taken', 'Taken'))).toEqual([]);
  });

  it('falls back to the API’s own words for what it doesn’t know', () => {
    expect(problemText(new ApiError(400, 'invalid_input', 'Name is too long.'))).toBe(
      'Name is too long.',
    );
  });

  it('says the payment refusals plainly, and keeps the API’s words where they say more', () => {
    expect(problemText(new ApiError(422, 'live_keys', 'live_keys'))).toBe(
      'That is a live key. Replyo takes test-mode keys only (rzp_test_…).',
    );
    expect(problemText(new ApiError(422, 'keys_rejected', 'keys_rejected'))).toBe(
      "Razorpay didn't accept that key id and secret. Copy them again from Razorpay's dashboard (Settings → API keys).",
    );
    for (const code of [
      'nothing_to_refund',
      'payments_unavailable',
      'razorpay_failed',
      'razorpay_unreachable',
    ]) {
      const said = problemText(new ApiError(409, code, code));
      expect(said).not.toBe(code);
      expect(said.length).toBeGreaterThan(20);
    }
    // Which payments or refunds are still open: only the API knows.
    const pending = 'Two bookings are still waiting for payment. Try again once they are settled.';
    expect(problemText(new ApiError(409, 'payments_pending', pending))).toBe(pending);
  });
});

describe('advances', () => {
  const fixed = (amount: string): AdvanceForm => ({ kind: 'fixed', amount, percent: '' });
  const percent = (value: string): AdvanceForm => ({ kind: 'percent', amount: '', percent: value });

  it('reads the advance boxes as the API checks them', () => {
    expect(advanceFrom({ kind: 'none', amount: '', percent: '' }, 120_000)).toEqual({
      advance: { kind: 'none', value: null },
      problem: null,
    });
    expect(advanceFrom({ kind: 'full', amount: '9', percent: '9' }, 120_000).advance).toEqual({
      kind: 'full',
      value: null,
    });
    expect(advanceFrom(fixed('500'), 120_000).advance).toEqual({ kind: 'fixed', value: 50_000 });
    expect(advanceFrom(fixed('₹1,200'), 120_000).advance).toEqual({
      kind: 'fixed',
      value: 120_000,
    });
    expect(advanceFrom(fixed('99.50'), 120_000).advance).toEqual({ kind: 'fixed', value: 9_950 });
    expect(advanceFrom(percent('30'), 120_000).advance).toEqual({ kind: 'percent', value: 30 });
    expect(advanceFrom(percent('100'), 120_000).advance).toEqual({ kind: 'percent', value: 100 });
  });

  it('says what is wrong with a fixed sum or a percentage', () => {
    expect(advanceFrom(fixed(''), 120_000).problem).toBe(
      'Advance amount: rupees, like 500 or 99.50.',
    );
    expect(advanceFrom(fixed('0.50'), 120_000).problem).toBe('Advance amount: at least ₹1.');
    expect(advanceFrom(fixed('1500'), 120_000).problem).toBe(
      'Advance amount: no more than the price (₹1,200).',
    );
    // No price yet: the sum isn't held against one.
    expect(advanceFrom(fixed('1500'), null).advance).toEqual({ kind: 'fixed', value: 150_000 });
    for (const typed of ['0', '101', '12.5', '', 'half']) {
      expect(advanceFrom(percent(typed), 120_000).problem).toBe(
        'Advance (%): a whole number from 1 to 100.',
      );
    }
  });

  it('asks a free service for nothing, whatever was chosen', () => {
    expect(advanceFrom(fixed('500'), 0)).toEqual({
      advance: { kind: 'none', value: null },
      problem: null,
    });
    expect(advanceFrom(percent('abc'), 0).problem).toBeNull();
  });

  it('puts a saved advance back in the boxes', () => {
    expect(advanceFormOf(undefined)).toEqual({ kind: 'none', amount: '', percent: '' });
    expect(advanceFormOf({ kind: 'fixed', value: 50_000 })).toEqual({
      kind: 'fixed',
      amount: '500',
      percent: '',
    });
    expect(advanceFormOf({ kind: 'fixed', value: 9_950 }).amount).toBe('99.50');
    expect(advanceFormOf({ kind: 'percent', value: 30 })).toEqual({
      kind: 'percent',
      amount: '',
      percent: '30',
    });
  });

  it('says the advance from the API’s own sum, never working it out again', () => {
    expect(advanceLabel({ advance: { kind: 'fixed', value: 50_000 }, advancePaise: 50_000 })).toBe(
      'Advance ₹500',
    );
    // 30% of ₹1,199 is ₹359.70: the API rounds it up to ₹360, and that's what is shown.
    expect(advanceLabel({ advance: { kind: 'percent', value: 30 }, advancePaise: 36_000 })).toBe(
      'Advance ₹360 (30%)',
    );
    expect(advanceLabel({ advance: { kind: 'full', value: null }, advancePaise: 120_000 })).toBe(
      'Advance ₹1,200 (full price)',
    );
    expect(advanceLabel({ advance: { kind: 'none', value: null }, advancePaise: 0 })).toBeNull();
  });

  it('shows a booking’s advance in words, and nothing when there is none', () => {
    const said: Record<Exclude<PaymentStatus, 'none'>, string> = {
      awaiting: 'Awaiting payment',
      paid: 'Paid',
      refund_pending: 'Refunding',
      refunded: 'Refunded',
      refund_failed: 'Refund failed',
      kept: 'Advance kept',
    };
    for (const [status, label] of Object.entries(said)) {
      const look = paymentLookOf(
        booking({ advancePaise: 50_000, paymentStatus: status as PaymentStatus }),
      );
      expect(look?.label).toBe(label);
    }
    expect(paymentLookOf(booking({ paymentStatus: 'refund_failed', advancePaise: 1 }))?.tone).toBe(
      'bad',
    );
    expect(paymentLookOf(booking({}))).toBeNull();
    expect(paymentLookOf(booking({ kind: 'block', paymentStatus: 'paid' }))).toBeNull();
    // A status from a newer API shows nothing rather than breaking the page.
    expect(paymentLookOf(booking({ paymentStatus: 'disputed' as PaymentStatus }))).toBeNull();
  });

  it('doesn’t repeat on the day what the status already says', () => {
    const waiting = booking({
      status: 'pending_payment',
      paymentStatus: 'awaiting',
      advancePaise: 50_000,
    });
    expect(dayPaymentLookOf(waiting)).toBeNull();
    // The side panel still says it.
    expect(paymentLookOf(waiting)?.label).toBe('Awaiting payment');
    // Gone from the slot with the link still out: worth saying.
    expect(dayPaymentLookOf({ ...waiting, status: 'expired' })?.label).toBe('Awaiting payment');
    expect(dayPaymentLookOf(booking({ paymentStatus: 'paid', advancePaise: 50_000 }))?.label).toBe(
      'Paid',
    );
  });

  it('waits for payment between approval and confirmation, in the legend too', () => {
    expect(lookOf(booking({ status: 'pending_payment' })).label).toBe('Waiting for payment');
    expect(LEGEND.indexOf(LOOKS.pending_payment)).toBe(LEGEND.indexOf(LOOKS.pending_approval) + 1);
    expect(LEGEND.indexOf(LOOKS.confirmed)).toBe(LEGEND.indexOf(LOOKS.pending_payment) + 1);
  });

  it('offers a refund only for an advance that came in and hasn’t gone back', () => {
    const paid = { advancePaise: 50_000 };
    expect(canRefund(booking({ ...paid, paymentStatus: 'paid' }))).toBe(true);
    expect(canRefund(booking({ ...paid, paymentStatus: 'kept', status: 'cancelled' }))).toBe(true);
    expect(canRefund(booking({ ...paid, paymentStatus: 'refund_failed' }))).toBe(true);
    for (const status of ['none', 'awaiting', 'refund_pending', 'refunded'] as const) {
      expect(canRefund(booking({ ...paid, paymentStatus: status }))).toBe(false);
    }
    expect(canRefund(booking({ advancePaise: 0, paymentStatus: 'paid' }))).toBe(false);
    expect(canRefund(booking({ ...paid, kind: 'block', paymentStatus: 'paid' }))).toBe(false);
  });

  it('keeps asking while money is on its way, and stops once it has landed', () => {
    expect(waitingOnPayments([booking({}), booking({ paymentStatus: 'awaiting' })])).toBe(true);
    expect(waitingOnPayments([booking({ paymentStatus: 'refund_pending' })])).toBe(true);
    expect(
      waitingOnPayments(
        (['paid', 'refunded', 'refund_failed', 'kept', 'none'] as const).map((paymentStatus) =>
          booking({ paymentStatus }),
        ),
      ),
    ).toBe(false);
    expect(waitingOnPayments([])).toBe(false);
  });

  it('knows when advances can’t be taken: no account, or keys Razorpay refuses', () => {
    const account: BookingPayments = {
      connected: true,
      provider: 'razorpay',
      keyId: 'rzp_test_••••7890',
      mode: 'test',
      status: 'ok',
      lastError: null,
      webhookUrl: 'https://replyo.example/webhooks/razorpay/bookings/pa_1',
      connectedAt: '2026-11-27T10:00:00Z',
    };
    expect(paymentsProblem(account)).toBeNull();
    expect(paymentsProblem({ ...account, status: 'failing', lastError: 'Unauthorized' })).toBe(
      'failing',
    );
    expect(
      paymentsProblem({
        ...account,
        connected: false,
        keyId: null,
        status: null,
        webhookUrl: null,
      }),
    ).toBe('not_connected');
    // Not known yet: nothing to warn about.
    expect(paymentsProblem(undefined)).toBeNull();
  });

  it('words the new audit actions', () => {
    expect(actionWords('booking.refunded')).toBe("refunded a booking's advance");
    expect(actionWords('booking_payments.connected')).toBe('connected Razorpay for bookings');
    expect(actionWords('booking_payments.disconnected')).toBe('disconnected Razorpay for bookings');
  });
});

describe('reminders on the side panel (docs/BOOKINGS.md §15)', () => {
  const settings = { remindDayBefore: true, remindHoursBefore: 2, timezone: IST };
  // Mon 30 Nov, 6–7 pm, from a chat, booked on Friday.
  const fromChat = (change: Partial<Booking> = {}) =>
    booking({
      source: 'chat',
      conversationId: 'c1',
      startsAt: ist('2026-11-30T18:00'),
      endsAt: ist('2026-11-30T19:00'),
      createdAt: ist('2026-11-27T10:00'),
      ...change,
    });
  const at = (local: string) => Date.parse(ist(local));
  const states = (lines: ReturnType<typeof reminderLines>) =>
    lines.map((l) => [l.kind, l.state, l.text]);

  it('says when each one will go', () => {
    expect(states(reminderLines(fromChat(), settings, at('2026-11-28T12:00')))).toEqual([
      ['day', 'planned', 'Sun 29 Nov, 6 pm.'],
      ['hours', 'planned', 'Mon 30 Nov, 4 pm.'],
    ]);
    const lines = reminderLines(fromChat(), { ...settings, remindHoursBefore: 1 }, 0);
    expect(lines.map((l) => l.name)).toEqual(['A day before', '1 hour before']);
  });

  it('says how the ones sent went, and why one wasn’t', () => {
    const sent = fromChat({
      reminders: [
        {
          kind: 'day',
          at: ist('2026-11-29T18:02'),
          outcome: 'sent',
          delivery: { status: 'read', error: null, template: true },
        },
      ],
    });
    expect(states(reminderLines(sent, settings, at('2026-11-30T10:00')))).toEqual([
      ['day', 'sent', 'Reminded Sun 29 Nov, 6:02 pm, with the WhatsApp template. Read.'],
      ['hours', 'planned', 'Mon 30 Nov, 4 pm.'],
    ]);
    const refused = fromChat({
      reminders: [
        {
          kind: 'hours',
          at: ist('2026-11-30T16:01'),
          outcome: 'sent',
          delivery: { status: 'failed', error: 'template_error', template: false },
        },
        { kind: 'day', at: ist('2026-11-29T18:01'), outcome: 'no_template' },
      ],
    });
    const lines = reminderLines(refused, settings, at('2026-11-30T17:00'));
    expect(lines.map((l) => [l.kind, l.state])).toEqual([
      ['hours', 'failed'],
      ['day', 'skipped'],
    ]);
    expect(lines[0]!.text).toContain('WhatsApp refused the template');
    expect(lines[1]!.text).toContain('none is set');
  });

  it('says why one won’t come: booked late, the closer one instead, no chat', () => {
    const late = fromChat({ createdAt: ist('2026-11-29T17:30') });
    expect(states(reminderLines(late, settings, at('2026-11-29T17:31')))).toEqual([
      [
        'day',
        'none',
        'None: it was booked less than an hour before then, so the confirmation does.',
      ],
      ['hours', 'planned', 'Mon 30 Nov, 4 pm.'],
    ]);
    // The worker was away the whole day before: only the closer one goes.
    expect(states(reminderLines(fromChat(), settings, at('2026-11-30T16:30')))).toEqual([
      ['day', 'none', 'None: the closer one goes instead.'],
      ['hours', 'planned', 'Going out in the next few minutes.'],
    ]);
    const byPhone = booking({ startsAt: ist('2026-11-30T18:00'), conversationId: null });
    expect(reminderLines(byPhone, settings, at('2026-11-28T12:00'))).toEqual([
      expect.objectContaining({ kind: 'none', state: 'none', name: 'No reminders' }),
    ]);
  });

  it('says nothing for blocks, switched-off reminders, or what is over or cancelled', () => {
    const now = at('2026-11-28T12:00');
    expect(reminderLines(fromChat({ kind: 'block' }), settings, now)).toEqual([]);
    const off = { ...settings, remindDayBefore: false, remindHoursBefore: 0 };
    expect(reminderLines(fromChat(), off, now)).toEqual([]);
    expect(reminderLines(fromChat({ status: 'cancelled' }), settings, now)).toEqual([]);
    expect(reminderLines(fromChat(), settings, at('2026-11-30T18:30'))).toEqual([]);
  });
});
