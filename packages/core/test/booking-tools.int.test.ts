/**
 * Booking in the chat (docs/BOOKINGS.md §6): the six tools through the real AI turn, with a
 * scripted mock AI and the fake Telegram and WhatsApp. The AI asks; code decides, and the texts
 * the person says yes to are code's own.
 */
import { MockLlmProvider, type LlmProvider, type LlmRequest } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate, type Person } from '../../../test/telegram-updates.js';
import {
  addDays,
  createResource,
  createService,
  localTime,
  saveBookingSettings,
  setOpeningHours,
} from '../src/index.js';

const { bookings, notifications } = schema;
const TZ = 'Asia/Kolkata';
const ALL_DAY = {
  timezone: TZ,
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '24:00']]]),
  ),
};

let h: Harness;
let personCounter = 880_000_000;
const newPerson = (): Person => ({ userId: (personCounter += 1), languageCode: 'en' });

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const tomorrow = () => addDays(localTime(new Date(), TZ).date, 1);

/** A bot that takes bookings: one court, open all day, a 60-minute game at ₹1,200. */
async function turf(name: string, rules: Record<string, unknown> = {}) {
  const shop = await h.business(name);
  await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, ALL_DAY);
  await saveBookingSettings(h.db, shop.tenantId, shop.replyoBotId, {
    enabled: true,
    windowDays: 14,
    minNoticeMinutes: 60,
    holdMinutes: 10,
    cancelDeadlineMinutes: 120,
    maxActivePerCustomer: 2,
    approvalRequired: false,
    ...rules,
  });
  const court = await createResource(h.db, shop.tenantId, shop.replyoBotId, {
    name: 'Turf A',
    hours: null,
  });
  await createService(h.db, shop.tenantId, shop.replyoBotId, {
    name: '5-a-side',
    durationMinutes: 60,
    stepMinutes: 60,
    bufferMinutes: 0,
    pricePaise: 120_000,
    resourceIds: [court.id],
  });
  return shop;
}

async function consented(business: TestBusiness, person: Person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}

const lastTo = (business: TestBusiness, person: Person) =>
  business
    .sent()
    .filter((s) => String(s.params.chat_id) === String(person.userId))
    .at(-1)!;

const reply = (text: string) => ({
  reply: text,
  no_reply: false,
  needs_human: false,
  not_sure: false,
  sources: [],
});

/** The person's latest message, and the tool results since it. */
function turnOf(request: LlmRequest) {
  let at = request.messages.length - 1;
  while (at >= 0 && request.messages[at]!.role !== 'user') at -= 1;
  const results = request.messages
    .slice(at + 1)
    .flatMap((m) => (m.role === 'tool' ? [JSON.parse(m.content) as Record<string, unknown>] : []));
  const history = request.messages
    .slice(0, at)
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
  return { said: request.messages[at]?.content ?? '', results, history };
}

type Step = (turn: ReturnType<typeof turnOf>) => unknown;

/** A scripted AI: the first rule whose words match the person's message answers. */
const scripted = (rules: [RegExp, Step][]) =>
  new MockLlmProvider({
    respond: (request) => {
      const turn = turnOf(request);
      const rule = rules.find(([words]) => words.test(turn.said));
      return rule ? rule[1](turn) : reply('(mock AI) Hello!');
    },
  });

async function withAi<T>(llm: LlmProvider, work: () => Promise<T>): Promise<T> {
  const original = h.deps.llm;
  h.deps.llm = llm;
  try {
    return await work();
  } finally {
    h.deps.llm = original;
  }
}

/** The AI a real model would be: search, hold the picked label, confirm on yes, cancel. */
const bookingAi = () =>
  scripted([
    [
      // "book", not "cancel my booking".
      /\bbook\b/i,
      ({ results }) =>
        results.length === 0
          ? {
              toolCalls: [
                {
                  name: 'find_booking_slots',
                  arguments: { service: '5-a-side', date_from: tomorrow(), time_of_day: 'evening' },
                },
              ],
            }
          : reply(
              `(mock AI) Free: ${(results[0]!.slots as { label: string; time: string }[])
                .slice(0, 3)
                .map((s) => `${s.label} ${s.time}`)
                .join(', ')}`,
            ),
    ],
    [
      /^S\d+/i,
      ({ said, results }) =>
        results.length === 0
          ? { toolCalls: [{ name: 'hold_booking_slot', arguments: { slot: said.trim() } }] }
          : reply(
              results[0]!.status === 'held'
                ? '(mock AI) Here it is:'
                : '(mock AI) Sorry, that one is gone.',
            ),
    ],
    [
      /^yes/i,
      ({ results, history }) =>
        results.length === 0
          ? {
              toolCalls: [
                {
                  name: 'confirm_booking',
                  arguments: { reference: /BK-[2-9A-HJ-NP-Z]{4}/.exec(history)?.[0] ?? 'BK-2222' },
                },
              ],
            }
          : reply(''),
    ],
    [
      /cancel/i,
      ({ results }) => {
        if (results.length === 0)
          return { toolCalls: [{ name: 'list_my_bookings', arguments: {} }] };
        if (results.length === 1) {
          const mine = results[0]!.bookings as { reference: string }[];
          return {
            toolCalls: [
              {
                name: 'cancel_my_booking',
                arguments: { reference: mine[0]?.reference ?? 'BK-2222' },
              },
            ],
          };
        }
        return reply(`(mock AI) ${String(results[1]!.status)}`);
      },
    ],
  ]);

const bookingsOf = (business: TestBusiness) =>
  business.query((tx) => tx.select().from(bookings).orderBy(bookings.createdAt));

describe('booking in a chat, start to end', () => {
  it('finds, holds (with code’s summary), confirms on yes, and cancels', async () => {
    const shop = await turf('Kick Off Turf');
    const asha = await consented(shop);
    const llm = bookingAi();
    await withAi(llm, async () => {
      await shop.receive(textUpdate('I want to book the turf tomorrow evening', asha));
      expect(lastTo(shop, asha).text).toMatch(
        /^\(mock AI\) Free: S1 5–6 pm, S2 6–7 pm, S3 7–8 pm$/,
      );
      // The AI was told the time and the booking rules.
      const system = llm.requests[0]!.system;
      expect(system).toContain('It is now ');
      expect(system).toContain(`(${localTime(new Date(), TZ).date})`);
      expect(system).toContain('never offer, promise or confirm a time it did not return');

      await shop.receive(textUpdate('S2', asha));
      const summary = lastTo(shop, asha).text;
      const [booking] = await bookingsOf(shop);
      expect(booking).toMatchObject({ status: 'held', customerName: 'Asha', source: 'chat' });
      // The AI's words, then code's summary: the time and the price are never the AI's.
      const lines = summary.split('\n');
      expect(lines.slice(0, 3)).toEqual(['(mock AI) Here it is:', '', '<b>5-a-side</b>']);
      expect(lines[3]).toMatch(/^\w{3} \d{1,2} \w{3}, 6–7 pm · Turf A$/);
      expect(lines.slice(4)).toEqual([
        '₹1,200',
        'For: Asha',
        `Ref: ${booking!.reference}`,
        'Reply YES to confirm (held for 10 minutes).',
      ]);

      await shop.receive(textUpdate('yes', asha));
      const confirmed = lastTo(shop, asha).text;
      expect(confirmed).toMatch(
        new RegExp(
          `^<b>Booked!</b> 5-a-side, .*6–7 pm · Turf A\\. Ref: ${booking!.reference}\\nYou can cancel or move it here until .*4 pm\\.$`,
        ),
      );
      expect((await bookingsOf(shop))[0]).toMatchObject({ status: 'confirmed' });
      const owners = await shop.query((tx) =>
        tx.select().from(notifications).where(eq(notifications.subjectId, booking!.id)),
      );
      expect(owners.map((n) => n.kind)).toEqual(['booking_new']);

      await shop.receive(textUpdate('please cancel my booking', asha));
      expect(lastTo(shop, asha).text).toBe('(mock AI) cancelled');
      expect((await bookingsOf(shop))[0]).toMatchObject({
        status: 'cancelled',
        cancelledBy: 'customer',
      });
    });
  });

  it('waits for the owner when the bot asks for approval', async () => {
    const shop = await turf('Approval Turf', { approvalRequired: true });
    const ravi = await consented(shop);
    await withAi(bookingAi(), async () => {
      await shop.receive(textUpdate('book tomorrow evening', ravi));
      await shop.receive(textUpdate('S1', ravi));
      await shop.receive(textUpdate('YES', ravi));
    });
    expect(lastTo(shop, ravi).text).toMatch(
      /^<b>Request sent\.<\/b> 5-a-side, .* · Turf A\. Approval Turf will confirm it here\. Ref: BK-/,
    );
    expect((await bookingsOf(shop))[0]).toMatchObject({ status: 'pending_approval' });
  });

  it('never holds a slot the chat wasn’t shown, and confirms nothing without a yes after the summary', async () => {
    const shop = await turf('Careful Turf');
    const meera = await consented(shop);
    const llm = scripted([
      [
        /S7/,
        ({ results }) =>
          results.length === 0
            ? { toolCalls: [{ name: 'hold_booking_slot', arguments: { slot: 'S7' } }] }
            : reply(`(mock AI) ${String(results[0]!.status)}`),
      ],
      [
        /hurry/i,
        ({ results }) => {
          if (results.length === 0) {
            return {
              toolCalls: [
                {
                  name: 'find_booking_slots',
                  arguments: { service: '5-a-side', date_from: tomorrow() },
                },
              ],
            };
          }
          if (results.length === 1) {
            const first = (results[0]!.slots as { label: string }[])[0]!.label;
            return { toolCalls: [{ name: 'hold_booking_slot', arguments: { slot: first } }] };
          }
          if (results.length === 2) {
            // Confirming in the same turn as the hold: the summary hasn't been answered.
            return {
              toolCalls: [
                {
                  name: 'confirm_booking',
                  arguments: { reference: String(results[1]!.reference) },
                },
              ],
            };
          }
          return reply(`(mock AI) ${String(results[2]!.status)}`);
        },
      ],
    ]);
    await withAi(llm, async () => {
      await shop.receive(textUpdate('S7 please', meera));
      expect(lastTo(shop, meera).text).toBe('(mock AI) slot_unknown');
      expect(await bookingsOf(shop)).toEqual([]);

      await shop.receive(textUpdate('hurry, book me anything tomorrow', meera));
    });
    const text = lastTo(shop, meera).text;
    expect(text.split('\n\n')[0]).toBe('(mock AI) waiting_for_yes');
    expect(text).toContain('Reply YES to confirm');
    expect((await bookingsOf(shop))[0]).toMatchObject({ status: 'held' });
  });

  it('keeps everyone to their own bookings', async () => {
    const shop = await turf('Private Turf');
    const [owner, stranger] = [await consented(shop), await consented(shop)];
    await withAi(bookingAi(), async () => {
      await shop.receive(textUpdate('book tomorrow evening', owner));
      await shop.receive(textUpdate('S1', owner));
      await shop.receive(textUpdate('yes', owner));
    });
    const [booking] = await bookingsOf(shop);
    const llm = scripted([
      [
        /cancel/i,
        ({ results }) =>
          results.length === 0
            ? {
                toolCalls: [
                  { name: 'cancel_my_booking', arguments: { reference: booking!.reference! } },
                ],
              }
            : reply(`(mock AI) ${String(results[0]!.status)}`),
      ],
      [
        /mine/i,
        ({ results }) =>
          results.length === 0
            ? { toolCalls: [{ name: 'list_my_bookings', arguments: {} }] }
            : reply(`(mock AI) ${(results[0]!.bookings as unknown[]).length} bookings`),
      ],
    ]);
    await withAi(llm, async () => {
      await shop.receive(textUpdate(`cancel ${booking!.reference}`, stranger));
      expect(lastTo(shop, stranger).text).toBe('(mock AI) not_found');
      await shop.receive(textUpdate('show me mine', stranger));
      expect(lastTo(shop, stranger).text).toBe('(mock AI) 0 bookings');
    });
    expect((await bookingsOf(shop))[0]).toMatchObject({ status: 'confirmed' });
  });
});

describe('the mock AI (keyless demos)', () => {
  it('books too: asks for slots, holds the picked label, confirms on yes, cancels', async () => {
    const shop = await turf('Demo Turf');
    const zoya = await consented(shop);
    // The harness's own mock AI, unscripted.
    await shop.receive(textUpdate('Can I book a slot tomorrow evening?', zoya));
    expect(lastTo(shop, zoya).text).toContain('label: S1');
    await shop.receive(textUpdate('S1', zoya));
    expect(lastTo(shop, zoya).text).toContain('Reply YES to confirm (held for 10 minutes).');
    await shop.receive(textUpdate('yes', zoya));
    expect(lastTo(shop, zoya).text).toContain('<b>Booked!</b> 5-a-side');
    const [booking] = await bookingsOf(shop);
    expect(booking).toMatchObject({ status: 'confirmed' });
    await shop.receive(textUpdate(`please cancel ${booking!.reference}`, zoya));
    expect((await bookingsOf(shop))[0]).toMatchObject({ status: 'cancelled' });
  });
});

describe('who the booking is for', () => {
  it('on WhatsApp, the sender’s number, verified', async () => {
    const business = await h.whatsappBusiness('WhatsApp Turf');
    await setOpeningHours(h.db, business.tenantId, business.tenantId, ALL_DAY);
    await saveBookingSettings(h.db, business.tenantId, business.tenantId, {
      enabled: true,
      windowDays: 14,
      minNoticeMinutes: 60,
      holdMinutes: 10,
      cancelDeadlineMinutes: 120,
      maxActivePerCustomer: 2,
      approvalRequired: false,
    });
    const court = await createResource(h.db, business.tenantId, business.tenantId, {
      name: 'Court 1',
      hours: null,
    });
    await createService(h.db, business.tenantId, business.tenantId, {
      name: '5-a-side',
      durationMinutes: 60,
      stepMinutes: 60,
      bufferMinutes: 0,
      pricePaise: 0,
      resourceIds: [court.id],
    });
    const from = '919812345678';
    await withAi(bookingAi(), async () => {
      await business.receive({ from, name: 'Kiran', text: 'book tomorrow evening' });
      await business.receive({ from, name: 'Kiran', text: 'S1' });
    });
    const sent = business.sent().filter((m) => m.to === from);
    // A free game: no price line; the verified number isn't repeated back.
    expect(sent.at(-1)!.text).not.toContain('₹');
    expect(sent.at(-1)!.text).toContain('For: Kiran');
    const [booking] = await business.query((tx) => tx.select().from(bookings));
    expect(booking).toMatchObject({
      status: 'held',
      customerName: 'Kiran',
      customerPhone: '+919812345678',
      phoneVerified: true,
      pricePaise: 0,
    });
  });
});
