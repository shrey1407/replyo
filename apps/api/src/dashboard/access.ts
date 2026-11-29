import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthService, AuthSession, AuthUser } from '@replyo/auth';
import { roleIn, type Role } from '@replyo/core';
import { SESSION_LIMITS } from '@replyo/auth';
import type { Db } from '@replyo/db';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import { HttpError, webHeaders } from './http.js';
import { waitWords, type Limit, type RateLimiter } from './rate-limit.js';

/**
 * Who may do what, checked on every request (ARCHITECTURE §11, SECURITY.md §5):
 *
 *   1. Origin — every state-changing request must come from the dashboard's own origin.
 *   2. Session — read from Postgres through the signed HttpOnly cookie: 24 h idle, 14 days max.
 *   3. CSRF token — tied to the session, sent in a header a cross-site form can't set.
 *   4. Account and role — the account comes from the session, the role from the membership
 *      row inside that account's Row-Level Security scope, read fresh every time: removing
 *      someone or changing their role works on their very next request.
 *   5. Permission — one table, below, decides; a test calls every route as every role.
 */

export type Permission =
  | 'bots:read'
  | 'bots:write'
  | 'bots:delete'
  | 'content:read'
  | 'content:write'
  | 'channels:manage'
  | 'conversations:read'
  | 'costs:read'
  // How the bots are doing (Phase 6, D-112): owners and admins.
  | 'insights:read'
  | 'team:read'
  | 'team:manage'
  | 'account:read'
  | 'account:manage'
  // Only owners (Phase 6, D-108): export everything, delete the account, change the plan.
  | 'account:own'
  | 'audit:read'
  | 'privacy:manage'
  // The team inbox and the leads list (Phase 5's screens).
  | 'inbox:work'
  | 'inbox:assign'
  | 'leads:read'
  // Writing the inbox's saved replies (everyone who works the inbox uses them).
  | 'replies:manage'
  // Bookings (docs/BOOKINGS.md §7): see the calendar; take, block, approve, cancel and mark
  // bookings; and set up what can be booked (owners and admins).
  | 'bookings:read'
  | 'bookings:work'
  | 'bookings:setup';

/**
 * The role matrix (ARCHITECTURE §11). Owners do everything; admins everything except
 * connecting or disconnecting channels and deleting bots (both cut off live chats); agents
 * see bots and conversations. Admins can't touch owners (members.ts).
 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: [
    'bots:read',
    'bots:write',
    'bots:delete',
    'content:read',
    'content:write',
    'channels:manage',
    'conversations:read',
    'costs:read',
    'insights:read',
    'team:read',
    'team:manage',
    'account:read',
    'account:manage',
    'account:own',
    'audit:read',
    'privacy:manage',
    'inbox:work',
    'inbox:assign',
    'leads:read',
    'replies:manage',
    'bookings:read',
    'bookings:work',
    'bookings:setup',
  ],
  admin: [
    'bots:read',
    'bots:write',
    'content:read',
    'content:write',
    'conversations:read',
    'costs:read',
    'insights:read',
    'team:read',
    'team:manage',
    'account:read',
    'account:manage',
    'audit:read',
    'privacy:manage',
    'inbox:work',
    'inbox:assign',
    'leads:read',
    'replies:manage',
    'bookings:read',
    'bookings:work',
    'bookings:setup',
  ],
  // Agents work the inbox: claim, reply (saved replies and AI drafts too), note, hand back,
  // resolve. Leads, and writing the saved replies, are for owners and admins. They work the
  // bookings too (a booking taken by phone, approving, cancelling); setting bookings up is not
  // theirs.
  agent: [
    'bots:read',
    'conversations:read',
    'account:read',
    'inbox:work',
    'bookings:read',
    'bookings:work',
  ],
};

export const can = (role: Role, permission: Permission) =>
  ROLE_PERMISSIONS[role].includes(permission);

export interface SignedIn {
  user: AuthUser;
  session: AuthSession;
}

export interface MemberContext extends SignedIn {
  tenantId: string;
  role: Role;
}

const contexts = new WeakMap<Response, SignedIn | MemberContext>();

export function signedIn(res: Response): SignedIn {
  const found = contexts.get(res);
  if (!found) throw new Error('route reached without a session');
  return found;
}

export function member(res: Response): MemberContext {
  const found = contexts.get(res);
  if (!found || !('role' in found)) throw new Error('route reached without a membership');
  return found;
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

export interface AccessDependencies {
  db: Db;
  pool: pg.Pool;
  auth: AuthService;
  limiter: RateLimiter;
  allowedOrigins: ReadonlySet<string>;
  secret: string;
  logger: { warn(obj: object, msg?: string): void };
}

export function createAccess(deps: AccessDependencies) {
  const { db, pool, auth, limiter, allowedOrigins } = deps;

  /** HMAC of the session ID: the page gets it from /api/me and echoes it in a header. */
  const csrfTokenFor = (sessionId: string) =>
    createHmac('sha256', deps.secret).update(`csrf:${sessionId}`).digest('base64url');

  /** Cross-site requests can't change anything (T-11): Origin, then Fetch Metadata. */
  const sameOrigin: RequestHandler = (req, _res, next) => {
    if (!STATE_CHANGING.has(req.method)) return next();
    const origin = req.get('origin') ?? originOf(req.get('referer'));
    const site = req.get('sec-fetch-site');
    if (!origin || !allowedOrigins.has(origin) || site === 'cross-site') {
      return next(
        new HttpError(403, 'bad_origin', 'This request did not come from the dashboard.'),
      );
    }
    next();
  };

  /** Counts a request against a limit; Redis being down never takes the dashboard with it. */
  const limit =
    (
      bucket: string,
      subject: (req: Request, res: Response) => string,
      rule: Limit,
    ): RequestHandler =>
    async (req, res, next) => {
      try {
        const result = await limiter.hit(bucket, subject(req, res), rule);
        if (!result.ok) {
          return next(
            new HttpError(
              429,
              'rate_limited',
              `Too many requests. Try again in ${waitWords(result.retryAfter)}.`,
              result.retryAfter,
            ),
          );
        }
      } catch (err) {
        deps.logger.warn({ err, bucket }, 'rate limit check failed; allowing the request');
      }
      next();
    };

  /** Reads the session; passes refreshed cookies on. Stops with 401 when there is none. */
  const requireSession: RequestHandler = async (req, res, next) => {
    const { found, setCookies } = await auth.getSession(webHeaders(req));
    for (const cookie of setCookies) res.append('set-cookie', cookie);
    if (!found) return next(new HttpError(401, 'signed_out', 'Please sign in.'));
    if (Date.now() - found.session.createdAt.getTime() > SESSION_LIMITS.maxAgeMs) {
      // 14 days at most, however active (SECURITY.md §5).
      await pool.query('DELETE FROM auth_sessions WHERE id = $1', [found.session.id]);
      return next(new HttpError(401, 'signed_out', 'Your session ended. Please sign in again.'));
    }
    if (STATE_CHANGING.has(req.method)) {
      const sent = Buffer.from(req.get('x-csrf-token') ?? '');
      const expected = Buffer.from(csrfTokenFor(found.session.id));
      if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
        return next(new HttpError(403, 'bad_csrf', 'Reload the page and try again.'));
      }
    }
    contexts.set(res, found);
    next();
  };

  /** The account the session works in, and the role there, re-checked inside RLS. */
  const requireMember =
    (permission: Permission): RequestHandler =>
    async (_req, res, next) => {
      const { user, session } = signedIn(res);
      const tenantId = session.activeTenantId;
      if (!tenantId) {
        return next(new HttpError(409, 'no_account', 'Choose an account first.'));
      }
      const role = await roleIn(db, tenantId, user.id);
      if (!role) {
        await setActiveAccount(session.id, null);
        return next(new HttpError(403, 'not_a_member', 'You are no longer in this account.'));
      }
      if (!can(role, permission)) {
        return next(new HttpError(403, 'forbidden', 'Your role in this account cannot do that.'));
      }
      contexts.set(res, { user, session, tenantId, role });
      next();
    };

  async function setActiveAccount(sessionId: string, tenantId: string | null): Promise<void> {
    await pool.query('UPDATE auth_sessions SET active_tenant_id = $1 WHERE id = $2', [
      tenantId,
      sessionId,
    ]);
  }

  /** Signs out every session of a user in one account (removal from the team, EC-G10). */
  async function endSessionsIn(userId: string, tenantId: string): Promise<void> {
    await pool.query('DELETE FROM auth_sessions WHERE user_id = $1 AND active_tenant_id = $2', [
      userId,
      tenantId,
    ]);
  }

  return {
    csrfTokenFor,
    sameOrigin,
    limit,
    requireSession,
    requireMember,
    setActiveAccount,
    endSessionsIn,
  };
}

export type Access = ReturnType<typeof createAccess>;

/**
 * The client's address, for rate limits. Each trusted proxy in front appends the address it
 * saw to X-Forwarded-For, so the client is the entry just before theirs; anything earlier in
 * the header could be made up by the client. With no trusted proxy, the connection's own.
 */
export function clientIp(req: Request, trustedHops: number): string {
  const direct = req.socket.remoteAddress ?? 'unknown';
  if (trustedHops <= 0) return direct;
  const chain = (req.get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return chain.length >= trustedHops ? chain[chain.length - trustedHops]! : direct;
}
