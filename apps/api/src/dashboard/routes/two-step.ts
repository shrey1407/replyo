import type { AuthSession, AuthUser, SetCookies } from '@replyo/auth';
import { dashboardLinks, twoStepChangedMessage } from '@replyo/core';
import type { Response } from 'express';
import { z } from 'zod';
import { signedIn } from '../access.js';
import { Confirm, lockedError } from '../confirm.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, webHeaders } from '../http.js';
import { readBody } from '../input.js';
import type { MeFn } from '../me.js';
import type { SignInLimiter } from './session.js';

/**
 * Two-step sign-in, managed by the person it protects (D-107): set it up with an authenticator
 * app, see how many backup codes are left, make new ones, turn it off. Signing in with a code
 * is in session.ts. Every answer here is private to one person and never cached.
 */

const Password = z.string().min(1).max(1_000);
const AppCode = z.string().trim().min(1).max(32);

export function twoStepRoutes(
  ctx: DashboardContext,
  limiter: SignInLimiter,
  me: MeFn,
): RouteSpec[] {
  const { auth, access } = ctx;
  const links = dashboardLinks(ctx.config.DASHBOARD_URL);

  /** Tells the person, either way: if it wasn't them, someone has their password. */
  const notify = (user: AuthUser, on: boolean) => {
    void ctx.mailer
      .send(
        twoStepChangedMessage({
          to: user.email,
          name: user.name,
          on,
          accountLink: links.account(),
        }),
      )
      .catch((err: unknown) => ctx.logger.warn({ err }, 'two-step notice email failed'));
  };

  /**
   * Turning it on or off replaces this browser's session: pass the new cookie on, keep the
   * account it works in, close the old session's live connection, answer with a new CSRF token.
   */
  async function carryOn(
    res: Response,
    user: AuthUser,
    old: AuthSession,
    next: { session: AuthSession | null; setCookies: SetCookies },
  ) {
    for (const cookie of next.setCookies) res.append('set-cookie', cookie);
    if (!next.session) {
      res.json(await me(user, old));
      return;
    }
    await access.setActiveAccount(next.session.id, old.activeTenantId);
    ctx.live.disconnect({ session: old.id });
    res.json(await me(user, { ...next.session, activeTenantId: old.activeTenantId }));
  }

  return [
    {
      method: 'get',
      path: '/api/me/two-step',
      access: 'session',
      async handler(_req, res) {
        const { user } = signedIn(res);
        res.json({
          on: user.twoStep,
          backupCodesLeft: user.twoStep ? await auth.backupCodesLeft(user.id) : null,
        });
      },
    },
    {
      method: 'post',
      path: '/api/me/two-step/start',
      access: 'session',
      body: 'json',
      limit: { bucket: 'two-step-start', by: 'user', rule: { max: 10, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { user } = signedIn(res);
        const { password } = readBody(req, z.object({ password: Password }).strict());
        if (user.twoStep) {
          throw new HttpError(409, 'already_on', 'Two-step sign-in is already on.');
        }
        // The password counts like one at sign-in (EC-I08).
        const attempt = await limiter.begin(user.email);
        if (!attempt.allowed) throw lockedError(attempt.retryAfter);
        const result = await auth.startTwoStep(webHeaders(req), password);
        if (result === 'wrong_password') {
          await limiter.failed(user.email, attempt.attempt);
          throw new HttpError(400, 'wrong_password', 'Your password is wrong.');
        }
        await limiter.succeeded(user.email);
        if (result === 'already_on') {
          throw new HttpError(409, 'already_on', 'Two-step sign-in is already on.');
        }
        // Shown once: the secret (inside the link, for the QR code) and the backup codes.
        res.json({ otpauthUri: result.otpauthUri, backupCodes: result.backupCodes });
      },
    },
    {
      method: 'post',
      path: '/api/me/two-step/confirm',
      access: 'session',
      body: 'json',
      limit: { bucket: 'two-step-confirm', by: 'user', rule: { max: 10, windowSeconds: 600 } },
      async handler(req, res) {
        const { user, session } = signedIn(res);
        const { code } = readBody(req, z.object({ code: AppCode }).strict());
        if (user.twoStep) {
          throw new HttpError(409, 'already_on', 'Two-step sign-in is already on.');
        }
        const result = await auth.confirmTwoStep(webHeaders(req), code);
        if (!result.ok) {
          throw new HttpError(
            400,
            'wrong_code',
            "That code didn't work. Check your phone's clock is right, or start again.",
          );
        }
        const now = { ...user, twoStep: true };
        notify(now, true);
        await carryOn(res, now, session, result);
      },
    },
    {
      method: 'post',
      path: '/api/me/two-step/turn-off',
      access: 'session',
      body: 'json',
      async handler(req, res) {
        const { user, session } = signedIn(res);
        const { confirm } = readBody(req, z.object({ confirm: Confirm }).strict());
        if (!user.twoStep) {
          throw new HttpError(409, 'already_off', 'Two-step sign-in is already off.');
        }
        await ctx.confirm(req, user, confirm);
        const result = await auth.turnOffTwoStep(webHeaders(req), confirm.password);
        if (!result) throw new HttpError(400, 'wrong_password', 'Your password is wrong.');
        const now = { ...user, twoStep: false };
        notify(now, false);
        await carryOn(res, now, session, result);
      },
    },
    {
      method: 'post',
      path: '/api/me/two-step/backup-codes',
      access: 'session',
      body: 'json',
      async handler(req, res) {
        const { user } = signedIn(res);
        const { confirm } = readBody(req, z.object({ confirm: Confirm }).strict());
        if (!user.twoStep) {
          throw new HttpError(409, 'already_off', 'Two-step sign-in is off.');
        }
        await ctx.confirm(req, user, confirm);
        res.json({ backupCodes: await auth.newBackupCodes(webHeaders(req), confirm.password) });
      },
    },
  ];
}
