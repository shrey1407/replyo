/**
 * Who may do what (ARCHITECTURE §11): every dashboard route called by every role, by nobody,
 * and by a member of another account. Maps to EC-I01, EC-I12, EC-G10, EC-G15, T-03, T-13, T-14.
 */
import { randomUUID } from 'node:crypto';
import { createBot, ROLES } from '@replyo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { can } from '../../src/dashboard/access.js';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
let tenantId: string;
let members: Record<(typeof ROLES)[number], TestMember>;

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Matrix Shop');
  members = {
    owner: await h.member(tenantId, 'owner'),
    admin: await h.member(tenantId, 'admin'),
    agent: await h.member(tenantId, 'agent'),
  };
});
afterAll(() => h.close());

/** A request for a route: random IDs (nothing to find) and an empty body. */
function call(member: TestMember, method: string, path: string) {
  const url = path.replace(/:[A-Za-z]+/g, () => randomUUID());
  if (path.endsWith('/sources/file')) {
    return member.client.send(method.toUpperCase(), url, Buffer.from('hello'), {
      'x-file-name': 'a.txt',
    });
  }
  return member.client.send(method.toUpperCase(), url, method === 'get' ? undefined : {});
}

describe('role × route matrix (EC-I12, T-14)', () => {
  it('allows exactly what each role may do, on every route', async () => {
    const guarded = h.dashboard.routes.filter(
      (r) => r.access !== 'public' && r.access !== 'session',
    );
    expect(guarded.length).toBeGreaterThan(25);
    // The inbox's helpers are walked like every other route: saved replies and AI drafts.
    expect(guarded.map((r) => `${r.method} ${r.path} ${r.access}`)).toEqual(
      expect.arrayContaining([
        'get /api/saved-replies inbox:work',
        'post /api/saved-replies replies:manage',
        'patch /api/saved-replies/:savedReplyId replies:manage',
        'delete /api/saved-replies/:savedReplyId replies:manage',
        'post /api/conversations/:conversationId/ai-draft inbox:work',
        // Bookings (docs/BOOKINGS.md §7): setup for owners and admins, the work for everyone.
        'get /api/bots/:botId/booking-setup bookings:read',
        'put /api/bots/:botId/booking-setup/settings bookings:setup',
        'post /api/bots/:botId/booking-resources bookings:setup',
        'patch /api/bots/:botId/booking-resources/:resourceId bookings:setup',
        'delete /api/bots/:botId/booking-resources/:resourceId bookings:setup',
        'post /api/bots/:botId/booking-services bookings:setup',
        'patch /api/bots/:botId/booking-services/:serviceId bookings:setup',
        'delete /api/bots/:botId/booking-services/:serviceId bookings:setup',
        'get /api/bots/:botId/bookings bookings:read',
        'get /api/bots/:botId/booking-slots bookings:read',
        'post /api/bots/:botId/bookings bookings:work',
        'post /api/bots/:botId/booking-blocks bookings:work',
        'post /api/bots/:botId/bookings/:bookingId/cancel bookings:work',
        'post /api/bots/:botId/bookings/:bookingId/approve bookings:work',
        'post /api/bots/:botId/bookings/:bookingId/decline bookings:work',
        'post /api/bots/:botId/bookings/:bookingId/status bookings:work',
        // Advances (§14): the account's own Razorpay and refunds are owners' and admins'.
        'post /api/bots/:botId/bookings/:bookingId/refund bookings:setup',
        'get /api/booking-payments bookings:read',
        'put /api/booking-payments bookings:setup',
        'delete /api/booking-payments bookings:setup',
        // Milestone 3 (§15–§16): the account's WhatsApp templates, and Insights' bookings.
        'get /api/booking-templates bookings:read',
        'put /api/booking-templates bookings:setup',
        'get /api/insights/bookings insights:read',
        'get /api/insights/bookings.csv insights:read',
      ]),
    );
    const mismatches: string[] = [];
    for (const route of guarded) {
      for (const role of ROLES) {
        const reply = await call(members[role], route.method, route.path);
        const allowed = can(role, route.access as Parameters<typeof can>[1]);
        const refused = reply.status === 403 && reply.body.error === 'forbidden';
        if (allowed === refused) {
          mismatches.push(
            `${role} ${route.method} ${route.path} → ${reply.status} ${String(reply.body.error)}`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('turns away everyone who is not signed in, on every route but sign-in', async () => {
    const nobody = h.client();
    for (const route of h.dashboard.routes.filter((r) => r.access !== 'public')) {
      const url = route.path.replace(/:[A-Za-z]+/g, () => randomUUID());
      const reply = await nobody.send(
        route.method.toUpperCase(),
        url,
        route.method === 'get' ? undefined : {},
      );
      expect(reply.status, `${route.method} ${route.path}`).toBe(401);
    }
  });

  it('refuses fields the form does not offer (mass assignment, T-13)', async () => {
    const created = await members.owner.client.post('/api/bots', {
      name: 'Sneaky',
      template: 'qa',
      tenantId: randomUUID(),
    });
    expect(created.status).toBe(400);
    const bot = await members.owner.client.post<{ id: string }>('/api/bots', {
      name: 'Plain',
      template: 'qa',
    });
    const patched = await members.owner.client.patch(`/api/bots/${bot.body.id}`, {
      identitySecretCiphertext: 'x',
    });
    expect(patched.status).toBe(400);
  });
});

describe('another account’s things look like nothing at all (EC-I01, T-03)', () => {
  it('answers 404 for another account’s bot and conversation IDs', async () => {
    const otherTenant = await h.newAccount('Other Shop');
    const otherBot = await createBot(h.db, otherTenant, { name: 'Theirs', template: 'qa' });
    const owner = members.owner.client;
    expect((await owner.get(`/api/bots/${otherBot.id}`)).status).toBe(404);
    expect((await owner.patch(`/api/bots/${otherBot.id}`, { name: 'Mine now' })).status).toBe(404);
    expect((await owner.get(`/api/bots/${otherBot.id}/sources`)).status).toBe(404);
    expect(
      (await owner.post(`/api/bots/${otherBot.id}/sources/text`, { title: 't', text: 'x' })).status,
    ).toBe(404);
    expect((await owner.delete(`/api/bots/${otherBot.id}`)).status).toBe(404);
    expect((await owner.get(`/api/conversations/${randomUUID()}`)).status).toBe(404);
    // And their list stays theirs.
    const list = await owner.get<{ bots: { id: string }[] }>('/api/bots');
    expect(list.body.bots.map((b) => b.id)).not.toContain(otherBot.id);
  });

  it('treats a malformed ID like a missing one', async () => {
    expect((await members.owner.client.get("/api/bots/' OR 1=1 --")).status).toBe(404);
  });
});

describe('the team', () => {
  it('lets admins invite admins and agents, never owners', async () => {
    const admin = members.admin.client;
    const owners = await admin.post('/api/team/invitations', {
      email: `boss-${h.unique()}@example.com`,
      role: 'owner',
    });
    expect(owners.status).toBe(403);
    const agents = await admin.post('/api/team/invitations', {
      email: `helper-${h.unique()}@example.com`,
      role: 'agent',
    });
    expect(agents.status).toBe(201);
    const ownerRow = (
      await members.owner.client.get<{ members: { userId: string; role: string }[] }>('/api/team')
    ).body.members.find((m) => m.role === 'owner')!;
    const demote = await admin.patch(`/api/team/members/${ownerRow.userId}`, { role: 'agent' });
    expect(demote.status).toBe(403);
  });

  it('does not let an admin replace or cancel an owner invitation', async () => {
    const address = `future-owner-${h.unique()}@example.com`;
    expect(
      (
        await members.owner.client.post('/api/team/invitations', {
          email: address,
          role: 'owner',
          confirm: { password: members.owner.password },
        })
      ).status,
    ).toBe(201);
    const replace = await members.admin.client.post('/api/team/invitations', {
      email: address,
      role: 'agent',
    });
    expect(replace.status).toBe(403);
    const team = await members.owner.client.get<{ invitations: { email: string; role: string }[] }>(
      '/api/team',
    );
    expect(team.body.invitations.find((i) => i.email === address)?.role).toBe('owner');
  });

  it('always keeps one owner (EC-G15)', async () => {
    const shop = await h.newAccount('Solo Shop');
    const only = await h.member(shop, 'owner');
    const demote = await only.client.patch(`/api/team/members/${only.userId}`, { role: 'admin' });
    expect(demote.status).toBe(409);
    expect(demote.body.error).toBe('last_owner');
    const leave = await only.client.delete(`/api/team/members/${only.userId}`);
    expect(leave.body.error).toBe('last_owner');
  });

  it('signs a removed member out of the account at once (EC-G10)', async () => {
    const shop = await h.newAccount('Busy Shop');
    const owner = await h.member(shop, 'owner');
    const agent = await h.member(shop, 'agent');
    expect((await agent.client.get('/api/conversations')).status).toBe(200);
    expect((await owner.client.delete(`/api/team/members/${agent.userId}`)).status).toBe(200);
    const after = await agent.client.get('/api/conversations');
    expect([401, 403]).toContain(after.status);
  });

  it('applies a role change on the very next request', async () => {
    const shop = await h.newAccount('Promo Shop');
    const owner = await h.member(shop, 'owner');
    const helper = await h.member(shop, 'agent');
    expect((await helper.client.post('/api/bots', { name: 'B', template: 'qa' })).status).toBe(403);
    await owner.client.patch(`/api/team/members/${helper.userId}`, {
      role: 'admin',
      confirm: { password: owner.password },
    });
    expect((await helper.client.post('/api/bots', { name: 'B', template: 'qa' })).status).toBe(201);
  });
});

describe('the audit log', () => {
  it('records who did what, and the app can never change or delete it', async () => {
    await members.owner.client.patch('/api/account', { retentionMonths: 6 });
    const audit = await members.owner.client.get<{
      entries: { action: string; actor: { name: string } | null; details: object }[];
    }>('/api/audit');
    const entry = audit.body.entries.find((e) => e.action === 'account.updated');
    expect(entry?.actor?.name).toBe('owner person');
    expect(entry?.details).toEqual({ fields: ['retentionMonths'] });

    await expect(h.pool.query('UPDATE audit_logs SET action = action')).rejects.toThrow(
      /permission denied/,
    );
    await expect(h.pool.query('DELETE FROM audit_logs')).rejects.toThrow(/permission denied/);
  });
});
