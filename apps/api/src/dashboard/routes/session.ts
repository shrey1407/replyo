import type { AuthSession, AuthUser } from '@replyo/auth';
import {
  acceptInvitation,
  accountsOfUser,
  addMember,
  createAccount,
  findInvitation,
  recordAudit,
} from '@replyo/core';
import { withTenant } from '@replyo/db';
import { z } from 'zod';
import { clientIp, signedIn } from '../access.js';
import { lockedError } from '../confirm.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, webHeaders } from '../http.js';
import { Email, readBody } from '../input.js';
import { createMe } from '../me.js';
import type { Attempt } from '../rate-limit.js';

/**
 * Signing in and out, the account switcher, passwords and invitations. Better Auth does the
 * work behind these (packages/auth); these routes are the only way in (D-071).
 */

const Token = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/, 'is not a valid link');

const Password = z.string().min(1).max(1_000);

/** Cloudflare Turnstile's token, sent once the server asks for the bot check. */
const BotCheck = z.string().min(1).max(2_048);

const SignIn = z
  .object({ email: Email, password: Password, botCheck: BotCheck.optional() })
  .strict();

/** Open sign-up (Phase 6, D-106). */
const SignUp = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: Email,
    password: Password,
    botCheck: BotCheck.optional(),
  })
  .strict();
/** Confirmation links carry a signed token (a JWT): longer than the other links' tokens. */
const VerifyToken = z.string().regex(/^[A-Za-z0-9_.-]{20,2000}$/, 'is not a valid link');
/** How many accounts one person may start on their own (abuse; invitations don't count). */
export const MAX_OWNED_ACCOUNTS = 3;

export function sessionRoutes(ctx: DashboardContext, limiter: SignInLimiter): RouteSpec[] {
  const { auth, access, pool, db } = ctx;
  const me = createMe(ctx);
  const ipOf = (req: Parameters<RouteSpec['handler']>[0]) =>
    clientIp(req, ctx.config.TRUSTED_PROXY_HOPS);

  /** Throws unless the request carries a bot check (Cloudflare Turnstile) that passes. */
  const passBotCheck = async (token: string | undefined) => {
    const siteKey = { siteKey: ctx.botCheck.siteKey };
    if (!token) {
      throw new HttpError(
        428,
        'bot_check_required',
        'Please show you are a person first.',
        undefined,
        siteKey,
      );
    }
    if (!(await ctx.botCheck.verify(token))) {
      throw new HttpError(
        403,
        'bot_check_failed',
        "That check didn't pass. Please try again.",
        undefined,
        siteKey,
      );
    }
  };

  return [
    {
      method: 'post',
      path: '/api/session/sign-in',
      access: 'public',
      body: 'json',
      limit: { bucket: 'sign-in-ip', by: 'ip', rule: { max: 30, windowSeconds: 60 } },
      async handler(req, res) {
        const { email, password, botCheck } = readBody(req, SignIn);
        const ip = ipOf(req);
        let attempt = await limiter.beginSignIn(email, ip, false);
        if (!attempt.allowed && attempt.reason === 'bot_check') {
          // Five misses at this address this hour, from anywhere: show you're a person, and
          // the password is checked. Nobody is locked out by someone else's guesses (EC-I08).
          await passBotCheck(botCheck);
          attempt = await limiter.beginSignIn(email, ip, true);
        }
        if (!attempt.allowed) throw lockedError();
        const result = await auth.signIn({ email, password, headers: webHeaders(req) });
        if (!result) {
          await limiter.failedSignIn(email, ip, attempt.attempt);
          // One answer for every failure: no hint whether the address has an account.
          throw new HttpError(401, 'invalid_credentials', 'Invalid email or password.');
        }
        await limiter.succeededSignIn(email, ip);
        for (const cookie of result.setCookies) res.append('set-cookie', cookie);
        // Two-step sign-in is on: the password was right, a code comes next (D-107).
        if ('secondStep' in result) {
          res.json({ secondStep: true });
          return;
        }
        res.json(await me(result.user, result.session));
      },
    },
    {
      method: 'post',
      path: '/api/session/sign-in/code',
      access: 'public',
      body: 'json',
      // On top of the sign-in library's own limits: five codes per sign-in, and ten wrong ones
      // in a row lock the second step for 15 minutes.
      limit: { bucket: 'second-step-ip', by: 'ip', rule: { max: 30, windowSeconds: 600 } },
      async handler(req, res) {
        const { code } = readBody(
          req,
          z.object({ code: z.string().trim().min(1).max(32) }).strict(),
        );
        const result = await auth.finishSignIn({ code, headers: webHeaders(req) });
        if ('refused' in result) {
          if (result.refused === 'locked') {
            throw new HttpError(
              429,
              'locked',
              'Too many wrong codes. Try again in 15 minutes, or use a backup code then.',
              900,
            );
          }
          if (result.refused === 'expired') {
            throw new HttpError(
              400,
              'second_step_expired',
              'That took too long, or too many codes were wrong. Sign in again.',
            );
          }
          throw new HttpError(
            400,
            'wrong_code',
            "That code didn't work. App codes change every 30 seconds; each backup code works once.",
          );
        }
        for (const cookie of result.setCookies) res.append('set-cookie', cookie);
        res.json(await me(result.user, result.session));
      },
    },
    {
      method: 'post',
      path: '/api/session/sign-up',
      access: 'public',
      body: 'json',
      limit: { bucket: 'sign-up-ip', by: 'ip', rule: { max: 20, windowSeconds: 3_600 } },
      async handler(req, res) {
        const input = readBody(req, SignUp);
        // Several sign-ups from one address this hour: show you're a person first (D-106).
        if (await limiter.signUpNeedsCheck(ipOf(req))) await passBotCheck(input.botCheck);
        const outcome = await auth.signUp({
          name: input.name,
          email: input.email,
          password: input.password,
          headers: webHeaders(req),
        });
        if (ctx.config.CONFIRM_SIGN_UP_EMAIL) {
          // The same answer for a new address and a taken one: no account discovery.
          res.status(202).json({ ok: true });
          return;
        }
        // No email confirmation (D-116): the new person is signed in at once, straight into
        // starting their account. A taken address is said plainly: the trade-off for no email.
        if (outcome === 'taken') {
          throw new HttpError(
            409,
            'email_taken',
            'This email already has a Replyo account. Sign in instead, or reset your password.',
          );
        }
        const result = await auth.signIn({
          email: input.email,
          password: input.password,
          headers: webHeaders(req),
        });
        if (!result || 'secondStep' in result) {
          throw new HttpError(500, 'sign_in_failed', 'Your account is ready: please sign in.');
        }
        for (const cookie of result.setCookies) res.append('set-cookie', cookie);
        res.status(201).json(await me(result.user, result.session));
      },
    },
    {
      method: 'post',
      path: '/api/session/verify-email',
      access: 'public',
      body: 'json',
      limit: { bucket: 'verify-ip', by: 'ip', rule: { max: 30, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { token } = readBody(req, z.object({ token: VerifyToken }).strict());
        if (!(await auth.verifyEmail(token, webHeaders(req)))) {
          throw new HttpError(
            400,
            'invalid_link',
            'This link is not valid any more. Ask for a new one.',
          );
        }
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/session/resend-verification',
      access: 'public',
      body: 'json',
      limit: { bucket: 'resend-ip', by: 'ip', rule: { max: 10, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { email } = readBody(req, z.object({ email: Email }).strict());
        if (await limiter.allowResendVerification(email)) {
          await auth.resendVerification(email, webHeaders(req));
        }
        // Says nothing either way.
        res.status(202).json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/accounts',
      access: 'session',
      body: 'json',
      limit: { bucket: 'new-account', by: 'user', rule: { max: 5, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { user, session } = signedIn(res);
        const input = readBody(
          req,
          z
            .object({
              name: z.string().trim().min(1).max(120),
              timezone: z.string().trim().min(1).max(64).optional(),
            })
            .strict(),
        );
        const owned = (await accountsOfUser(pool, user.id)).filter((a) => a.role === 'owner');
        if (owned.length >= MAX_OWNED_ACCOUNTS) {
          throw new HttpError(
            409,
            'too_many_accounts',
            `You can start up to ${MAX_OWNED_ACCOUNTS} accounts of your own.`,
          );
        }
        const account = await createAccount(db, input);
        await withTenant(db, account.id, (tx) => addMember(tx, account.id, user.id, 'owner'));
        await recordAudit(db, {
          tenantId: account.id,
          actorUserId: user.id,
          action: 'account.created',
          targetType: 'account',
          targetId: account.id,
          details: {},
        });
        await access.setActiveAccount(session.id, account.id);
        ctx.live.disconnect({ session: session.id });
        res.status(201).json(await me(user, { ...session, activeTenantId: account.id }));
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
      // What the sign-in pages need to know before anyone signs in: whether sign-up confirms
      // the address by email (D-116), and where this machine's emails go when Replyo runs on a
      // laptop (Mailpit; null everywhere else — production refuses that setting).
      method: 'get',
      path: '/api/session/options',
      access: 'public',
      handler(_req, res) {
        res.json({
          confirmEmail: ctx.config.CONFIRM_SIGN_UP_EMAIL,
          mailbox: ctx.config.DEV_MAILBOX_URL ?? null,
        });
        return Promise.resolve();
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
        const user = await auth.resetPassword(token, password, webHeaders(req));
        if (!user) {
          throw new HttpError(
            400,
            'reset_invalid',
            'This link has expired or was already used. Ask for a new one.',
          );
        }
        // The link reached the inbox, so this is the owner: sign-in starts over for the
        // address, and for the IP the reset came from. A stranger who was guessing stays locked.
        await limiter.passwordReset(user.email, ipOf(req));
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
        if (!attempt.allowed) throw lockedError();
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
          if (!signedInNow || 'secondStep' in signedInNow) {
            throw new Error('a new user could not sign in');
          }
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

/** Emails anyone can make Replyo send to an address, each limited per address (T-77). */
export type EmailKind = 'existing-account' | 'verify-email' | 'invitation';

/** Sign-in lockouts and email limits, keyed by (a hash of) the email address. */
export interface SignInLimiter {
  /** Open sign-up: true once an address has signed up a few times this hour (the bot check). */
  signUpNeedsCheck(ip: string): Promise<boolean>;
  /** A new confirmation link: a few an hour per address. */
  allowResendVerification(email: string): Promise<boolean>;
  /**
   * Sign-in claims a password check before it happens (EC-I08), for this address from this
   * IP: a stranger's wrong guesses lock out only the stranger. Once the address has had five
   * misses this hour from anywhere, refused with 'bot_check' until a bot check has passed.
   */
  beginSignIn(email: string, ip: string, botCheckPassed: boolean): Promise<Attempt>;
  failedSignIn(email: string, ip: string, attempt: number): Promise<void>;
  succeededSignIn(email: string, ip: string): Promise<void>;
  /**
   * Signed in, the password asked again (change it, confirm it's you): counted for the person
   * wherever they are, so a stolen session can't guess from many IPs. Misses here count for
   * the address at sign-in too.
   */
  begin(email: string): Promise<Attempt>;
  failed(email: string, attempt: number): Promise<void>;
  succeeded(email: string): Promise<void>;
  /** A password was reset: the address starts over, and so does the IP it was reset from. */
  passwordReset(email: string, ip: string): Promise<void>;
  allowResetEmail(email: string): Promise<boolean>;
  /** False once this address has had a few of this kind this hour: then nothing is sent. */
  allowEmailTo(kind: EmailKind, email: string): Promise<boolean>;
}
