import { uuidv7 } from '@replyo/shared';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import type pg from 'pg';

/**
 * Sign-in for the dashboard (D-019, D-070): who someone is. Better Auth does the hard parts —
 * password hashing (scrypt), server-side sessions, signed HttpOnly cookies, one-time reset
 * tokens stored hashed — and its tables live in our own Postgres.
 *
 * Better Auth is used as a library, never as a router: none of its ~30 HTTP endpoints are
 * mounted. The api exposes a handful of routes of its own and calls these functions, so every
 * request passes the same Origin, CSRF and rate-limit checks as the rest of the dashboard API
 * (D-071). What someone may *do* — memberships, roles, invitations — is not here: it lives in
 * tenant tables behind Row-Level Security (packages/core/src/accounts).
 */

export interface AuthUser {
  id: string;
  name: string;
  email: string;
}

export interface AuthSession {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  /** The account this session works in; a pointer only (membership is checked per request). */
  activeTenantId: string | null;
}

/** Cookies the caller must pass on to the browser (sign-in, refresh, sign-out). */
export type SetCookies = string[];

export interface AuthService {
  /** Null for a wrong email or password: callers show one generic message (no account discovery). */
  signIn(input: {
    email: string;
    password: string;
    headers: Headers;
  }): Promise<{ user: AuthUser; session: AuthSession; setCookies: SetCookies } | null>;
  signOut(headers: Headers): Promise<SetCookies>;
  /** The session behind the request's cookie. A session past its idle timeout is gone. */
  getSession(headers: Headers): Promise<{
    found: { user: AuthUser; session: AuthSession } | null;
    setCookies: SetCookies;
  }>;
  /** Emails a reset link when the address has an account; says nothing either way. */
  requestPasswordReset(email: string, headers: Headers): Promise<void>;
  /** False for an unknown, used or expired token. Signs the user out everywhere on success. */
  resetPassword(token: string, newPassword: string, headers: Headers): Promise<boolean>;
  /**
   * False when the current password is wrong. Every session ends, and this browser gets a new
   * one (returned, so the caller can carry the account over and hand out a new CSRF token).
   */
  changePassword(
    headers: Headers,
    input: { currentPassword: string; newPassword: string },
  ): Promise<{ ok: boolean; setCookies: SetCookies; session: AuthSession | null }>;
  findUserByEmail(email: string): Promise<AuthUser | null>;
  /**
   * Open sign-up (Phase 6): a new user whose email is confirmed by a link before they can sign
   * in. An address that already has an account gets the same answer (no account discovery);
   * its owner is emailed instead.
   */
  signUp(input: { name: string; email: string; password: string; headers: Headers }): Promise<void>;
  /** False for a bad or expired link. Confirming twice is harmless. */
  verifyEmail(token: string, headers: Headers): Promise<boolean>;
  /** Sends a new confirmation link to an unconfirmed address; says nothing either way. */
  resendVerification(email: string, headers: Headers): Promise<void>;
  /**
   * A new user with a password, for an accepted invitation: the link went to this address, so
   * the address counts as verified (EC-I10).
   */
  createUser(input: { email: string; name: string; password: string }): Promise<AuthUser>;
}

export const PASSWORD_RULES = { minLength: 10, maxLength: 128 } as const;

/** Session lifetimes (SECURITY.md §5): idle timeout, refresh step, absolute maximum. */
export const SESSION_LIMITS = {
  idleSeconds: 24 * 3_600,
  refreshSeconds: 3_600,
  maxAgeMs: 14 * 24 * 3_600_000,
} as const;

/** Reset links work for 30 minutes, once. */
export const RESET_TOKEN_SECONDS = 30 * 60;

/** Confirmation links from open sign-up work for a day. */
export const VERIFY_EMAIL_SECONDS = 24 * 3_600;

/** Log lines never carry an email address (D-023): Better Auth puts some in its messages. */
const maskEmails = (message: string) => message.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[email]');

export class PasswordRuleError extends Error {
  constructor() {
    super(`Passwords need ${PASSWORD_RULES.minLength}–${PASSWORD_RULES.maxLength} characters.`);
    this.name = 'PasswordRuleError';
  }
}

export interface AuthServiceOptions {
  pool: pg.Pool;
  /** AUTH_SECRET: signs cookies. */
  secret: string;
  /** DASHBOARD_URL: the browser-facing origin (the api sits behind it, under /api). */
  baseUrl: string;
  trustedOrigins: string[];
  /** Secure cookies (https) everywhere but local development. */
  secureCookies: boolean;
  /** Sends the reset email; the link is built by the caller from the token. */
  sendPasswordReset(input: { user: AuthUser; token: string }): Promise<void>;
  /** A password was reset (every session already ended): e.g. close live connections. */
  onPasswordReset?(user: AuthUser): void;
  /** Sends the confirmation email for open sign-up; the link is built by the caller. */
  sendVerificationEmail(input: { user: AuthUser; token: string }): Promise<void>;
  /** Someone signed up with an address that already has an account: tell its owner. */
  sendExistingAccountNotice(input: { user: AuthUser }): Promise<void>;
  logger: {
    error(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
    debug(obj: object, msg?: string): void;
  };
}

const passwordOk = (password: string) =>
  password.length >= PASSWORD_RULES.minLength && password.length <= PASSWORD_RULES.maxLength;

/** Our tables use snake_case; Better Auth names its fields in camelCase. */
const snake = <T extends string>(fields: readonly T[]) =>
  Object.fromEntries(
    fields.map((field) => [field, field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)]),
  ) as Record<T, string>;

export function createAuthService(options: AuthServiceOptions): AuthService {
  const { logger } = options;
  const auth = betterAuth({
    appName: 'Replyo',
    secret: options.secret,
    baseURL: options.baseUrl,
    basePath: '/api/auth',
    trustedOrigins: options.trustedOrigins,
    database: options.pool,
    telemetry: { enabled: false },
    // Ours are in Redis, shared by every api instance (apps/api/src/dashboard/rate-limit.ts).
    rateLimit: { enabled: false },
    user: {
      modelName: 'auth_users',
      fields: snake(['name', 'email', 'emailVerified', 'image', 'createdAt', 'updatedAt']),
    },
    session: {
      modelName: 'auth_sessions',
      fields: snake([
        'expiresAt',
        'token',
        'createdAt',
        'updatedAt',
        'ipAddress',
        'userAgent',
        'userId',
      ]),
      additionalFields: {
        activeTenantId: {
          type: 'string',
          required: false,
          input: false,
          fieldName: 'active_tenant_id',
        },
      },
      expiresIn: SESSION_LIMITS.idleSeconds,
      updateAge: SESSION_LIMITS.refreshSeconds,
      // Every request reads the session from Postgres, so revoking it works at once (EC-G10).
      cookieCache: { enabled: false },
    },
    account: {
      modelName: 'auth_accounts',
      fields: snake([
        'accountId',
        'providerId',
        'userId',
        'accessToken',
        'refreshToken',
        'idToken',
        'accessTokenExpiresAt',
        'refreshTokenExpiresAt',
        'scope',
        'password',
        'createdAt',
        'updatedAt',
      ]),
    },
    verification: {
      modelName: 'auth_verifications',
      fields: snake(['identifier', 'value', 'expiresAt', 'createdAt', 'updatedAt']),
      // Reset tokens are stored as hashes: a database reader can't use one (SECURITY.md §5).
      storeIdentifier: 'hashed',
    },
    emailAndPassword: {
      enabled: true,
      // Open sign-up (Phase 6), reached only through our own route: an address is confirmed
      // by email before its owner can sign in. Invited people's addresses count as confirmed.
      disableSignUp: false,
      requireEmailVerification: true,
      autoSignIn: false,
      onExistingUserSignUp: async ({ user }) => {
        await options.sendExistingAccountNotice({ user: toUser(user) });
      },
      minPasswordLength: PASSWORD_RULES.minLength,
      maxPasswordLength: PASSWORD_RULES.maxLength,
      resetPasswordTokenExpiresIn: RESET_TOKEN_SECONDS,
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: ({ user }) => {
        options.onPasswordReset?.({ id: user.id, name: user.name, email: user.email });
        return Promise.resolve();
      },
      sendResetPassword: async ({ user, token }) => {
        await options.sendPasswordReset({
          user: { id: user.id, name: user.name, email: user.email },
          token,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      // An unconfirmed address that tries to sign in gets a fresh link (the answer stays generic).
      sendOnSignIn: true,
      // Confirming doesn't sign anyone in: a link in an email is not a password.
      autoSignInAfterVerification: false,
      expiresIn: VERIFY_EMAIL_SECONDS,
      sendVerificationEmail: async ({ user, token }) => {
        await options.sendVerificationEmail({ user: toUser(user), token });
      },
    },
    advanced: {
      cookiePrefix: 'replyo',
      useSecureCookies: options.secureCookies,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', path: '/' },
      database: { generateId: () => uuidv7() },
    },
    logger: {
      log: (level, message, ...args) => {
        // Messages only: arguments can hold user records.
        const err = args.find((arg): arg is Error => arg instanceof Error);
        const text = maskEmails(message);
        if (level === 'error') logger.error({ err }, `auth: ${text}`);
        else if (level === 'warn') logger.warn({}, `auth: ${text}`);
        else logger.debug({}, `auth: ${text}`);
      },
    },
  });

  type RawSession = { id: string; userId: string; createdAt: Date; expiresAt: Date } & Record<
    string,
    unknown
  >;
  /** A session row by its token (the token itself never leaves this file). */
  const sessionByToken = async (token: string): Promise<AuthSession | null> => {
    const { rows } = await options.pool.query<{
      id: string;
      user_id: string;
      created_at: Date;
      expires_at: Date;
      active_tenant_id: string | null;
    }>(
      'SELECT id, user_id, created_at, expires_at, active_tenant_id FROM auth_sessions WHERE token = $1',
      [token],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          userId: row.user_id,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          activeTenantId: row.active_tenant_id,
        }
      : null;
  };
  const toSession = (raw: RawSession): AuthSession => ({
    id: raw.id,
    userId: raw.userId,
    createdAt: new Date(raw.createdAt),
    expiresAt: new Date(raw.expiresAt),
    activeTenantId: typeof raw.activeTenantId === 'string' ? raw.activeTenantId : null,
  });
  const toUser = (raw: { id: string; name: string; email: string }): AuthUser => ({
    id: raw.id,
    name: raw.name,
    email: raw.email,
  });
  const cookiesOf = (headers: Headers): SetCookies => headers.getSetCookie();
  /** Better Auth throws APIError for "no" answers (wrong password, bad token); rethrow the rest. */
  const isRefusal = (err: unknown) =>
    err instanceof APIError && typeof err.statusCode === 'number' && err.statusCode < 500;

  return {
    async signIn({ email, password, headers }) {
      if (password.length > PASSWORD_RULES.maxLength) return null;
      try {
        const result = await auth.api.signInEmail({
          body: { email, password, rememberMe: true },
          headers,
          returnHeaders: true,
        });
        // The response also carries the session token for bearer-token clients: it never
        // leaves this function, so page scripts can't read it (the cookie is HttpOnly).
        const session = await sessionByToken(result.response.token);
        if (!session) throw new Error('signed in, but the new session was not found');
        return {
          user: toUser(result.response.user),
          session,
          setCookies: cookiesOf(result.headers),
        };
      } catch (err) {
        if (isRefusal(err)) return null;
        throw err;
      }
    },

    async signOut(headers) {
      try {
        const result = await auth.api.signOut({ headers, returnHeaders: true });
        return cookiesOf(result.headers);
      } catch (err) {
        if (isRefusal(err)) return [];
        throw err;
      }
    },

    async getSession(headers) {
      const result = await auth.api.getSession({ headers, returnHeaders: true });
      const response = result.response;
      return {
        found: response
          ? { user: toUser(response.user), session: toSession(response.session) }
          : null,
        setCookies: cookiesOf(result.headers),
      };
    },

    async requestPasswordReset(email, headers) {
      try {
        await auth.api.requestPasswordReset({ body: { email }, headers });
      } catch (err) {
        if (!isRefusal(err)) throw err;
      }
    },

    async resetPassword(token, newPassword, headers) {
      if (!passwordOk(newPassword)) throw new PasswordRuleError();
      try {
        await auth.api.resetPassword({ body: { token, newPassword }, headers });
        return true;
      } catch (err) {
        if (isRefusal(err)) return false;
        throw err;
      }
    },

    async changePassword(headers, { currentPassword, newPassword }) {
      if (!passwordOk(newPassword)) throw new PasswordRuleError();
      try {
        const result = await auth.api.changePassword({
          body: { currentPassword, newPassword, revokeOtherSessions: true },
          headers,
          returnHeaders: true,
        });
        const token = result.response.token;
        return {
          ok: true,
          setCookies: cookiesOf(result.headers),
          session: token ? await sessionByToken(token) : null,
        };
      } catch (err) {
        if (isRefusal(err)) return { ok: false, setCookies: [], session: null };
        throw err;
      }
    },

    async findUserByEmail(email) {
      const ctx = await auth.$context;
      const found = await ctx.internalAdapter.findUserByEmail(email.trim().toLowerCase());
      return found ? toUser(found.user) : null;
    },

    async createUser({ email, name, password }) {
      if (!passwordOk(password)) throw new PasswordRuleError();
      const ctx = await auth.$context;
      const user = await ctx.internalAdapter.createUser(
        {
          email: email.trim().toLowerCase(),
          name: name.trim(),
          emailVerified: true,
        },
        // An admin-style provisioning: the invitation, not a public sign-up form.
        { method: 'admin' },
      );
      await ctx.internalAdapter.linkAccount({
        userId: user.id,
        providerId: 'credential',
        accountId: user.id,
        password: await ctx.password.hash(password),
      });
      return toUser(user);
    },

    async signUp({ name, email, password, headers }) {
      if (!passwordOk(password)) throw new PasswordRuleError();
      try {
        await auth.api.signUpEmail({
          body: { name: name.trim(), email: email.trim().toLowerCase(), password },
          headers,
        });
      } catch (err) {
        // A refusal says nothing a caller should pass on: the form answers the same anyway.
        if (!isRefusal(err)) throw err;
      }
    },

    async verifyEmail(token, headers) {
      try {
        await auth.api.verifyEmail({ query: { token }, headers });
        return true;
      } catch (err) {
        if (isRefusal(err)) return false;
        throw err;
      }
    },

    async resendVerification(email, headers) {
      try {
        await auth.api.sendVerificationEmail({
          body: { email: email.trim().toLowerCase() },
          headers,
        });
      } catch (err) {
        if (!isRefusal(err)) throw err;
      }
    },
  };
}
