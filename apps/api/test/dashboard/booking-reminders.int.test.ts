/**
 * Milestone 3 through the dashboard's API (docs/BOOKINGS.md §15–§16): the account's WhatsApp
 * templates for bookings (everyone who works bookings sees them, owners and admins set them,
 * strictly, audited), reminders on the calendar's bookings, and Insights' Bookings section with
 * its CSV (owners and admins). The rules themselves are tested in the core.
 */
import { addDays, instantOf, localTime, newReference, setOpeningHours } from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

const TZ = 'Asia/Kolkata';
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let admin: TestMember;
let agent: TestMember;
let botId: string;

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Reminders Account');
  owner = await h.member(tenantId, 'owner');
  admin = await h.member(tenantId, 'admin');
  agent = await h.member(tenantId, 'agent');
  botId = (
    await owner.client.post<{ id: string }>('/api/bots', { name: 'Smash Courts', template: 'qa' })
  ).body.id;
  await setOpeningHours(h.db, tenantId, botId, {
    timezone: TZ,
    weekly: Object.fromEntries(DAYS.map((d) => [d, [['06:00', '22:00']]])),
  });
});
afterAll(() => h.close());

interface Templates {
  reminder: { name: string; language: string } | null;
  update: { name: string; language: string } | null;
  guide: Record<
    'reminder' | 'update',
    {
      suggestedName: string;
      category: string;
      body: Record<string, string>;
      samples: Record<string, string[]>;
    }
  >;
}

describe('the account’s WhatsApp templates for bookings (§15)', () => {
  it('starts with none, and shows what to create in WhatsApp Manager', async () => {
    const reply = await agent.client.get<Templates>('/api/booking-templates');
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ reminder: null, update: null });
    expect(reply.body.guide.reminder).toEqual({
      suggestedName: 'booking_reminder',
      category: 'Utility',
      body: {
        en: 'Reminder: {{1}} {{2}} · {{3}} ({{4}}). To cancel or move it, reply here.',
        hi: expect.stringContaining('{{4}}') as unknown,
      },
      samples: {
        en: ['5-a-side match', 'tomorrow, Mon 30 Nov, 6–7 pm', 'Turf A', 'BK-UCAZ'],
        hi: ['5-a-side match', 'कल, सोम 30 नवंबर, शाम 6–7 बजे', 'Turf A', 'BK-UCAZ'],
      },
    });
    expect(reply.body.guide.update.samples.en).toEqual([
      'BK-UCAZ',
      '5-a-side match',
      'Mon 30 Nov, 6–7 pm',
      'confirmed',
    ]);
  });

  it('owners and admins set them, strictly; agents only look', async () => {
    for (const bad of [
      {},
      { reminder: { name: 'Booking Reminder', language: 'en' } },
      { reminder: { name: 'booking_reminder', language: 'english' } },
      { reminder: { name: 'booking_reminder' } },
      { reminder: { name: 'booking_reminder', language: 'en', extra: 1 } },
      { other: null },
    ]) {
      const reply = await owner.client.put('/api/booking-templates', bad);
      expect(reply.status, JSON.stringify(bad)).toBe(400);
      expect(reply.body.error).toBe('invalid_input');
    }
    const refused = await agent.client.put('/api/booking-templates', { reminder: null });
    expect(refused.status).toBe(403);

    const saved = await owner.client.put<Templates>('/api/booking-templates', {
      reminder: { name: ' booking_reminder ', language: 'en' },
      update: { name: 'booking_update', language: 'en_US' },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      reminder: { name: 'booking_reminder', language: 'en' },
      update: { name: 'booking_update', language: 'en_US' },
    });
    // One at a time: the other stays; null takes one away.
    const changed = await admin.client.put<Templates>('/api/booking-templates', {
      reminder: { name: 'turf_reminder', language: 'hi' },
    });
    expect(changed.body).toMatchObject({
      reminder: { name: 'turf_reminder', language: 'hi' },
      update: { name: 'booking_update', language: 'en_US' },
    });
    const removed = await owner.client.put<Templates>('/api/booking-templates', { update: null });
    expect(removed.body).toMatchObject({ update: null });
    expect((await agent.client.get<Templates>('/api/booking-templates')).body.reminder).toEqual({
      name: 'turf_reminder',
      language: 'hi',
    });

    const audit = await owner.client.get<{
      entries: { action: string; details: Record<string, unknown> }[];
    }>('/api/audit');
    const entries = audit.body.entries.filter((e) => e.action === 'booking_templates.updated');
    expect(entries).toHaveLength(3);
    expect(entries[0]!.details).toEqual({ reminder: 'turf_reminder (hi)', update: null });
  });

  it('belong to the account: another account sees its own', async () => {
    const elsewhere = await h.newAccount('Other Account');
    const theirOwner = await h.member(elsewhere, 'owner');
    expect((await theirOwner.client.get<Templates>('/api/booking-templates')).body).toMatchObject({
      reminder: null,
      update: null,
    });
  });
});

describe('reminders on the calendar (§15)', () => {
  it('shows each reminder dealt with, and nothing for one not yet due', async () => {
    const court = await owner.client.post<{ id: string }>(`/api/bots/${botId}/booking-resources`, {
      name: 'Court R',
      hours: null,
    });
    const today = localTime(new Date(), TZ).date;
    const startsAt = instantOf(addDays(today, 2), 18 * 60, TZ);
    const ids = await withTenant(h.db, tenantId, async (tx) => {
      const base = {
        tenantId,
        botId,
        kind: 'booking' as const,
        status: 'confirmed' as const,
        serviceName: 'Court game',
        resourceId: court.body.id,
        pricePaise: 0,
        customerName: 'Ravi',
        source: 'dashboard' as const,
      };
      const [reminded] = await tx
        .insert(schema.bookings)
        .values({
          ...base,
          reference: newReference(),
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3_600_000),
          busyUntil: new Date(startsAt.getTime() + 3_600_000),
          dayReminderAt: new Date(),
          dayReminder: 'no_template',
        })
        .returning();
      const later = new Date(startsAt.getTime() + 2 * 3_600_000);
      const [plain] = await tx
        .insert(schema.bookings)
        .values({
          ...base,
          reference: newReference(),
          startsAt: later,
          endsAt: new Date(later.getTime() + 3_600_000),
          busyUntil: new Date(later.getTime() + 3_600_000),
        })
        .returning();
      return { reminded: reminded!.id, plain: plain!.id };
    });
    const day = addDays(today, 2);
    const listed = await agent.client.get<{ bookings: Record<string, unknown>[] }>(
      `/api/bots/${botId}/bookings?from=${day}&to=${day}`,
    );
    const byId = new Map(listed.body.bookings.map((b) => [b.id, b]));
    expect(byId.get(ids.reminded)!.reminders).toEqual([
      { kind: 'day', at: expect.any(String) as unknown, outcome: 'no_template' },
    ]);
    expect(byId.get(ids.plain)).not.toHaveProperty('reminders');
  });
});

describe('Insights: bookings (§16)', () => {
  it('are for owners and admins, per bot and period, with a CSV a spreadsheet can’t run', async () => {
    expect((await agent.client.get('/api/insights/bookings')).status).toBe(403);
    expect((await agent.client.get('/api/insights/bookings.csv')).status).toBe(403);
    const reply = await admin.client.get<{
      days: number;
      made: { chat: number; team: number };
      resources: { name: string }[];
      byHour: unknown[];
      advance: unknown;
      definitions: Record<string, string>;
    }>(`/api/insights/bookings?days=7&botId=${botId}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ days: 7, made: { chat: 0, team: 2 }, advance: null });
    expect(reply.body.resources.map((r) => r.name)).toContain('Court R');
    expect(reply.body.byHour).toHaveLength(24);
    expect(Object.keys(reply.body.definitions)).toEqual(
      expect.arrayContaining(['made', 'cancelled', 'noShows', 'completed', 'full', 'busiestHours']),
    );
    // Odd filters fall back to the defaults, as for the rest of Insights.
    expect((await owner.client.get('/api/insights/bookings?days=13&botId=nope')).status).toBe(200);

    // A resource named like a formula.
    await owner.client.post(`/api/bots/${botId}/booking-resources`, {
      name: '=SUM(A1:A9)',
      hours: null,
    });
    const csv = await owner.client.get<{ raw: string }>(
      `/api/insights/bookings.csv?botId=${botId}`,
    );
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="bookings-/);
    expect(csv.body.raw.startsWith('"bot","resource","open (hours)"')).toBe(true);
    expect(csv.body.raw).toContain(`"Smash Courts","'=SUM(A1:A9)"`);
  });
});
