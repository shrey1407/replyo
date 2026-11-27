import {
  assertRoomFor,
  cachedPlans,
  changeRole,
  createInvitation,
  dashboardLinks,
  getAccountSettings,
  invitationEmail,
  listAudit,
  listMembers,
  listOpenInvitations,
  recordAudit,
  removeMember,
  revokeInvitation,
  roleIn,
  ROLES,
  updateAccountSettings,
  type Role,
} from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { member } from '../access.js';
import { Confirm, type ConfirmInput } from '../confirm.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, queryString } from '../http.js';
import { Email, idParam, readBody } from '../input.js';
import type { SignInLimiter } from './session.js';

/** The team (invitations, roles, removal), the account's settings and its audit log. */
export function teamRoutes(
  ctx: DashboardContext,
  emails: Pick<SignInLimiter, 'allowEmailTo'>,
): RouteSpec[] {
  const { db, access } = ctx;
  const links = dashboardLinks(ctx.config.DASHBOARD_URL);

  /**
   * Owners and admins run the team, so they can let anyone in and keep them there: making
   * someone either asks "confirm it's you" first (D-107). A stolen session can't quietly add
   * an owner or admin of its own and keep access after it is found.
   */
  const confirmGrant = async (
    req: Parameters<RouteSpec['handler']>[0],
    user: Parameters<DashboardContext['confirm']>[1],
    role: Exclude<Role, 'agent'>,
    confirm: ConfirmInput | undefined,
  ) => {
    if (!confirm) {
      throw new HttpError(
        400,
        'confirm_needed',
        `Making someone an ${role} needs your password: confirm it's you.`,
      );
    }
    await ctx.confirm(req, user, confirm);
  };

  return [
    {
      method: 'get',
      path: '/api/team',
      access: 'team:read',
      async handler(_req, res) {
        const { tenantId } = member(res);
        const [members, invitations] = await Promise.all([
          listMembers(db, tenantId),
          listOpenInvitations(db, tenantId),
        ]);
        res.json({
          members,
          invitations: invitations.map((i) => ({
            id: i.id,
            email: i.email,
            role: i.role,
            expiresAt: i.expiresAt,
            createdAt: i.createdAt,
          })),
        });
      },
    },
    {
      method: 'post',
      path: '/api/team/invitations',
      access: 'team:manage',
      body: 'json',
      limit: { bucket: 'invite-send', by: 'user', rule: { max: 30, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { tenantId, role: actorRole, user } = member(res);
        const input = readBody(
          req,
          z.object({ email: Email, role: z.enum(ROLES), confirm: Confirm.optional() }).strict(),
        );
        if (input.role === 'owner' && actorRole !== 'owner') {
          throw new HttpError(403, 'forbidden', 'Only an owner can invite owners.');
        }
        if (input.role !== 'agent') await confirmGrant(req, user, input.role, input.confirm);
        const plans = await cachedPlans(db);
        const { invitation, token, replaced } = await createInvitation(db, {
          tenantId,
          email: input.email,
          role: input.role,
          invitedBy: user.id,
          actorRole,
          // Room on the plan for one more person, counting open invitations (D-111).
          guard: (tx) => assertRoomFor(tx, plans, 'member'),
        });
        for (const id of replaced) {
          await recordAudit(db, {
            tenantId,
            actorUserId: user.id,
            action: 'invitation.revoked',
            targetType: 'invitation',
            targetId: id,
            details: { replaced: true },
          });
        }
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'member.invited',
          targetType: 'invitation',
          targetId: invitation.id,
          details: { role: input.role },
        });
        const account = await getAccountSettings(db, tenantId);
        // A few invitations an hour per address, from every account together: inviting again
        // and again can't flood an inbox. Past that the invitation is saved but not emailed,
        // and the answer is the same.
        if (await emails.allowEmailTo('invitation', invitation.email)) {
          try {
            await ctx.mailer.send(
              invitationEmail({
                to: invitation.email,
                accountName: account.name,
                role: invitation.role,
                inviterName: user.name,
                link: links.invitation(token),
                expiresAt: invitation.expiresAt,
              }),
            );
          } catch (err) {
            res.locals.log?.warn({ err }, 'invitation email failed');
            throw new HttpError(
              502,
              'email_failed',
              "The invitation was saved, but the email couldn't be sent. Try again in a minute.",
            );
          }
        } else {
          res.locals.log?.info({}, 'invitation not emailed: enough to this address this hour');
        }
        res.status(201).json({
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
        });
      },
    },
    {
      method: 'delete',
      path: '/api/team/invitations/:invitationId',
      access: 'team:manage',
      async handler(req, res) {
        const { tenantId, role, user } = member(res);
        const id = idParam(req, 'invitationId', 'That invitation');
        const [found] = await withTenant(db, tenantId, (tx) =>
          tx
            .select({ role: schema.invitations.role })
            .from(schema.invitations)
            .where(eq(schema.invitations.id, id)),
        );
        if (found?.role === 'owner' && role !== 'owner') {
          throw new HttpError(403, 'forbidden', 'Only an owner can cancel an owner invitation.');
        }
        await revokeInvitation(db, tenantId, id);
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'invitation.revoked',
          targetType: 'invitation',
          targetId: id,
        });
        res.json({ ok: true });
      },
    },
    {
      method: 'patch',
      path: '/api/team/members/:userId',
      access: 'team:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, role: actorRole, user } = member(res);
        const userId = idParam(req, 'userId', 'That person');
        const { role, confirm } = readBody(
          req,
          z.object({ role: z.enum(ROLES), confirm: Confirm.optional() }).strict(),
        );
        if (role === 'owner') {
          if (actorRole !== 'owner') {
            throw new HttpError(403, 'forbidden', 'Only an owner can make someone an owner.');
          }
          await confirmGrant(req, user, role, confirm);
        } else if (role === 'admin' && (await roleIn(db, tenantId, userId)) === 'agent') {
          // A step up to admin; an owner stepping down to admin is no grant.
          await confirmGrant(req, user, role, confirm);
        }
        const change = await changeRole(db, tenantId, { userId, role, actorRole });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'member.role_changed',
          targetType: 'user',
          targetId: userId,
          details: { from: change.from, to: change.to },
        });
        res.json({ ok: true, role: change.to });
      },
    },
    {
      method: 'delete',
      path: '/api/team/members/:userId',
      access: 'team:manage',
      async handler(req, res) {
        const { tenantId, role: actorRole, user } = member(res);
        const userId = idParam(req, 'userId', 'That person');
        const role = await removeMember(db, tenantId, { userId, actorRole });
        // Out at once: their sessions in this account end, and live updates stop (EC-G10).
        await access.endSessionsIn(userId, tenantId);
        ctx.live.disconnect({ member: [tenantId, userId] });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'member.removed',
          targetType: 'user',
          targetId: userId,
          details: { role },
        });
        res.json({ ok: true });
      },
    },
    {
      method: 'get',
      path: '/api/account',
      access: 'account:read',
      async handler(_req, res) {
        res.json(await getAccountSettings(db, member(res).tenantId));
      },
    },
    {
      method: 'patch',
      path: '/api/account',
      access: 'account:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const body = req.body as Record<string, unknown>;
        const settings = await updateAccountSettings(db, tenantId, body);
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'account.updated',
          details: { fields: Object.keys(body ?? {}) },
        });
        res.json(settings);
      },
    },
    {
      method: 'get',
      path: '/api/audit',
      access: 'audit:read',
      async handler(req, res) {
        const before = queryString(req.query.before);
        const entries = await listAudit(db, member(res).tenantId, {
          ...(before && /^[0-9a-f-]{36}$/.test(before) ? { before } : {}),
        });
        res.json({ entries, nextCursor: entries.length === 50 ? entries.at(-1)!.id : null });
      },
    },
  ];
}
