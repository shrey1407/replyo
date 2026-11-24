import type { AuthSession, AuthUser } from '@replyo/auth';
import { acceptInvitation, accountsOfUser, findInvitation, recordAudit } from '@replyo/core';
import { z } from 'zod';
import { ROLE_PERMISSIONS, signedIn } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, webHeaders } from '../http.js';
import { Email, readBody } from '../input.js';
import { waitWords } from '../rate-limit.js';

/**
 * Signing in and out, the account switcher, passwords and invitations. Better Auth does the
 * work behind these (packages/auth); these routes are the only way in (D-071).
 */

const Token = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/, 'is not a valid link');

const lockedError = (seconds: number) =>
  new HttpError(
    429,
    'locked',
    `Too many failed attempts. Try again in ${waitWords(seconds)}.`,
    seconds,
  );
const Password = z.string().min(1).max(1_000);

export function sessionRoutes(ctx: DashboardContext, limiter: SignInLimiter): RouteSpec[] {
  const { auth, access, pool, db } = ctx;

  /** Everything the dashboard needs to start: who you are, your accounts, the CSRF token. */
  async function me(user: AuthUser, session: AuthSession) {
    const accounts = await accountsOfUser(pool, user.id);
    let activeId = session.activeTenantId;
    if (activeId && !accounts.some((a) => a.tenantId === activeId)) {
      await access.setActiveAccount(session.id, null);
      activeId = null;
    }
    if (!activeId && accounts.length === 1) {
      // One account: no need to ask.
      activeId = accounts[0]!.tenantId;
      await access.setActiveAccount(session.id, activeId);
    }
    const active = accounts.find((a) => a.tenantId === activeId);
    return {
      user: { id: user.id, name: user.name, email: user.email },
      accounts: accounts.map((a) => ({ id: a.tenantId, name: a.name, role: a.role })),
      account: active
        ? {
            id: active.tenantId,
            name: active.name,
            role: active.role,
            permissions: ROLE_PERMISSIONS[active.role],
          }
        : null,
      csrfToken: access.csrfTokenFor(session.id),
    };
  }

  return [
    {
      method: 'post',
      path: '/api/session/sign-in',
      access: 'public',
      body: 'json',
      limit: { bucket: 'sign-in-ip', by: 'ip', rule: { max: 30, windowSeconds: 60 } },
      async handler(req, res) {
        const { email, password } = readBody(
          req,
          z.object({ email: Email, password: Password }).strict(),
        );
        const attempt = await limiter.begin(email);
        if (!attempt.allowed) throw lockedError(attempt.retryAfter);
        const result = await auth.signIn({ email, password, headers: webHeaders(req) });
        if (!result) {
          await limiter.failed(email, attempt.attempt);
          // One answer for every failure: no hint whether the address has an account.
          throw new HttpError(401, 'invalid_credentials', 'Invalid email or password.');
        }
        await limiter.succeeded(email);
        for (const cookie of result.setCookies) res.append('set-cookie', cookie);
        res.json(await me(result.user, result.session));
      },
    },
    {
      method: 'post',
      path: '/api/session/sign-out',
      access: 'session',
      async handler(req, res) {
        const { session } = signedIn(res);
        for (const cookie of await auth.signOut(webHeaders(req))) res.append('set-cookie', cookie);
        ctx.live.disconnect({ session: session.id });
        res.json({ ok: true });
      },
    },
    {
      method: 'get',
      path: '/api/me',
      access: 'session',
      async handler(_req, res) {
        const { user, session } = signedIn(res);
        res.json(await me(user, session));
      },
    },
    {
      method: 'post',
      path: '/api/me/account',
      access: 'session',
      body: 'json',
      async handler(req, res) {
        const { user, session } = signedIn(res);
        const { accountId } = readBody(req, z.object({ accountId: z.uuid() }).strict());
        const accounts = await accountsOfUser(pool, user.id);
        if (!accounts.some((a) => a.tenantId === accountId)) {
          throw new HttpError(404, 'not_found', 'That account was not found.');
        }
        // EC-I11: the session now works in the other account; its live updates restart there.
        await access.setActiveAccount(session.id, accountId);
        ctx.live.disconnect({ session: session.id });
        res.json(await me(user, { ...session, activeTenantId: accountId }));
      },
    },
    {
      method: 'post',
      path: '/api/password/forgot',
      access: 'public',
      body: 'json',
      limit: { bucket: 'reset-ip', by: 'ip', rule: { max: 10, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { email } = readBody(req, z.object({ email: Email }).strict());
        // At most three emails an hour to one address, so the form can't flood an inbox.
        if (await limiter.allowResetEmail(email)) {
          await auth.requestPasswordReset(email, webHeaders(req));
        }
        // The same answer whether or not the address has an account.
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/password/reset',
      access: 'public',
      body: 'json',
      limit: { bucket: 'reset-use-ip', by: 'ip', rule: { max: 30, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { token, password } = readBody(
          req,
          z.object({ token: Token, password: Password }).strict(),
        );
        const ok = await auth.resetPassword(token, password, webHeaders(req));
        if (!ok) {
          throw new HttpError(
            400,
            'reset_invalid',
            'This link has expired or was already used. Ask for a new one.',
          );
        }
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/password/change',
      access: 'session',
      body: 'json',
      async handler(req, res) {
        const input = readBody(
          req,
          z.object({ currentPassword: Password, newPassword: Password }).strict(),
        );
        const { user, session } = signedIn(res);
        // Guessing the current password counts like guessing it at sign-in (a stolen session
        // must not be able to try passwords freely, then lock the owner out).
        const attempt = await limiter.begin(user.email);
        if (!attempt.allowed) throw lockedError(attempt.retryAfter);
        const result = await auth.changePassword(webHeaders(req), input);
        if (!result.ok) {
          await limiter.failed(user.email, attempt.attempt);
          throw new HttpError(400, 'wrong_password', 'Your current password is wrong.');
        }
        await limiter.succeeded(user.email);
        for (const cookie of result.setCookies) res.append('set-cookie', cookie);
        // Every session ended and this browser got a new one: it keeps working in the same
        // account, with a new CSRF token. Every live connection of the user closes; this
        // browser's reconnects with its new session.
        ctx.live.disconnect({ user: user.id });
        if (!result.session) {
          res.json({ ok: true });
          return;
        }
        await access.setActiveAccount(result.session.id, session.activeTenantId);
        res.json(await me(user, { ...result.session, activeTenantId: session.activeTenantId }));
      },
    },
    {
      method: 'post',
      path: '/api/invitations/lookup',
      access: 'public',
      body: 'json',
      limit: { bucket: 'invite-ip', by: 'ip', rule: { max: 30, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { token } = readBody(req, z.object({ token: Token }).strict());
        const invitation = await findInvitation(pool, token);
        if (!invitation)
          throw new HttpError(404, 'not_found', 'This invitation link is not valid.');
        const { found } = await auth.getSession(webHeaders(req));
        res.json({
          accountName: invitation.accountName,
          email: invitation.email,
          role: invitation.role,
          state: invitation.state,
          // A person who already has a login signs in first (EC-I10).
          hasLogin: (await auth.findUserByEmail(invitation.email)) !== null,
          signedInAs: found?.user.email ?? null,
        });
      },
    },
    {
      method: 'post',
      path: '/api/invitations/accept',
      access: 'public',
      body: 'json',
      limit: { bucket: 'invite-ip', by: 'ip', rule: { max: 30, windowSeconds: 3_600 } },
      async handler(req, res) {
        const input = readBody(
          req,
          z
            .object({
              token: Token,
              name: z.string().trim().min(1).max(100).optional(),
              password: Password.optional(),
            })
            .strict(),
        );
        const invitation = await findInvitation(pool, input.token);
        if (!invitation || invitation.state !== 'open') {
          throw new HttpError(
            400,
            'invitation_invalid',
            invitation?.state === 'used'
              ? 'This invitation was already used. Sign in instead.'
              : 'This invitation has expired. Ask for a new one.',
          );
        }

        const headers = webHeaders(req);
        const { found } = await auth.getSession(headers);
        let user: AuthUser;
        let session: AuthSession;
        if (found) {
          // Signed in: only as the invited address (a forwarded link is no use, EC-I10).
          if (found.user.email !== invitation.email) {
            throw new HttpError(
              403,
              'email_mismatch',
              `This invitation is for ${invitation.email}. Sign out, then open the link again.`,
            );
          }
          ({ user, session } = found);
        } else {
          if (await auth.findUserByEmail(invitation.email)) {
            throw new HttpError(
              409,
              'sign_in_required',
              `You already have a Replyo login as ${invitation.email}. Sign in, then open the link again.`,
            );
          }
          if (!input.name || !input.password) {
            throw new HttpError(400, 'invalid_input', 'Give your name and choose a password.');
          }
          // The link reached this inbox, so the address counts as verified.
          user = await auth.createUser({
            email: invitation.email,
            name: input.name,
            password: input.password,
          });
          const signedInNow = await auth.signIn({
            email: invitation.email,
            password: input.password,
            headers,
          });
          if (!signedInNow) throw new Error('a new user could not sign in');
          for (const cookie of signedInNow.setCookies) res.append('set-cookie', cookie);
          session = signedInNow.session;
        }

        const role = await acceptInvitation(db, {
          tenantId: invitation.tenantId,
          invitationId: invitation.invitationId,
          userId: user.id,
          email: user.email,
        });
        await access.setActiveAccount(session.id, invitation.tenantId);
        await recordAudit(db, {
          tenantId: invitation.tenantId,
          actorUserId: user.id,
          action: 'member.joined',
          targetType: 'user',
          targetId: user.id,
          details: { role },
        });
        res.json(await me(user, { ...session, activeTenantId: invitation.tenantId }));
      },
    },
  ];
}

/** Sign-in lockouts and reset-email limits, keyed by (a hash of) the email address. */
export interface SignInLimiter {
  /** Claims a password check before it happens (EC-I08); refused while the address is locked. */
  begin(email: string): Promise<{ allowed: boolean; retryAfter: number; attempt: number }>;
  failed(email: string, attempt: number): Promise<void>;
  succeeded(email: string): Promise<void>;
  allowResetEmail(email: string): Promise<boolean>;
}
