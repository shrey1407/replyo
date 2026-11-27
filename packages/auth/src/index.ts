import { randomInt } from 'node:crypto';
import { uuidv7 } from '@replyo/shared';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins/two-factor';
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
  /** Two-step sign-in is on (D-107): a code from an authenticator app after the password. */
  twoStep: boolean;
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

export interface SignedIn {
  user: AuthUser;
  session: AuthSession;
  setCookies: SetCookies;
}

/**
 * The password was right and two-step sign-in is on: a code comes next (D-107). The cookies
 * carry a short-lived, signed note of the first step; no session exists yet.
 */
export interface SecondStepNeeded {
  secondStep: true;
  setCookies: SetCookies;
}

/** Why a sign-in code was refused: wrong, the first step ran out (sign in again), or locked. */
export type CodeRefusal = 'wrong_code' | 'expired' | 'locked';

/** "Confirm it's you" (D-107): what the password and code said. */
export type IdentityCheck = 'ok' | 'wrong_password' | 'code_needed' | 'wrong_code';

export interface AuthService {
  /**
   * Null for a wrong email or password: callers show one generic message (no account
   * discovery). With two-step sign-in on, a right password asks for a code (finishSignIn).
   */
  signIn(input: {
    email: string;
    password: string;
    headers: Headers;
  }): Promise<SignedIn | SecondStepNeeded | null>;
  /**
   * Sign-in's second step: six digits from the authenticator app, or a backup code (used up).
   * Ten wrong codes in a row lock the second step for 15 minutes; five end this sign-in.
   */
  finishSignIn(input: {
    code: string;
    headers: Headers;
  }): Promise<SignedIn | { refused: CodeRefusal }>;
  /**
   * Starts setting up two-step sign-in: the app's secret as an otpauth:// link (shown as a QR
   * code) and ten backup codes. Sign-in doesn't change until confirmTwoStep.
   */
  startTwoStep(
    headers: Headers,
    password: string,
  ): Promise<{ otpauthUri: string; backupCodes: string[] } | 'wrong_password' | 'already_on'>;
  /**
   * The first code from the app turns two-step sign-in on. This browser's session is replaced
   * (returned, so the caller can hand out a new CSRF token).
   */
  confirmTwoStep(
    headers: Headers,
    code: string,
  ): Promise<{ ok: false } | { ok: true; session: AuthSession | null; setCookies: SetCookies }>;
  /** Turns it off; the caller confirmed it's you first. This browser's session is replaced. */
  turnOffTwoStep(
    headers: Headers,
    password: string,
  ): Promise<{ session: AuthSession | null; setCookies: SetCookies } | null>;
  /** Ten new backup codes; the old ones stop working. The caller confirmed it's you first. */
  newBackupCodes(headers: Headers, password: string): Promise<string[]>;
  /** Backup codes not used yet; null while two-step sign-in is off. */
  backupCodesLeft(userId: string): Promise<number | null>;
  /**
   * "Confirm it's you" before a dangerous action (D-107): the password, and with two-step
   * sign-in on, a code from the app or a backup code (used up). Checks only: changes nothing
   * else, and leaves rate limits to the caller.
   */
  confirmIdentity(
    headers: Headers,
    input: { user: AuthUser; password: string; code?: string | undefined },
  ): Promise<IdentityCheck>;
  signOut(headers: Headers): Promise<SetCookies>;
  /** The session behind the request's cookie. A session past its idle timeout is gone. */
  getSession(headers: Headers): Promise<{
    found: { user: AuthUser; session: AuthSession } | null;
    setCookies: SetCookies;
  }>;
  /** Emails a reset link when the address has an account; says nothing either way. */
  requestPasswordReset(email: string, headers: Headers): Promise<void>;
  /**
   * Null for an unknown, used or expired token. On success, signs the user out everywhere and
   * says whose password it was (the caller lets them start their sign-in count over).
   */
  resetPassword(token: string, newPassword: string, headers: Headers): Promise<AuthUser | null>;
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
   * Open sign-up (Phase 6). With email confirmation on, the new user's address is confirmed by a
   * link before they can sign in, and an address that already has an account gets the same
   * answer (no account discovery; its owner is emailed instead) — so the result is always
   * 'created'. With it off (D-116), 'taken' says the address already has an account, and the
   * caller signs a 'created' user straight in.
   */
  signUp(input: {
    name: string;
    email: string;
    password: string;
    headers: Headers;
  }): Promise<'created' | 'taken'>;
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

/** Between the password and the code at sign-in: ten minutes, then sign in again. */
export const SECOND_STEP_SECONDS = 10 * 60;

/** Backup codes come ten at a time; each works once. */
export const BACKUP_CODE_COUNT = 10;

/**
 * Backup codes are ten characters a person can read back without doubt: lower-case letters and
 * digits, with no 0/o or 1/l/i (31 symbols, about 50 bits each). Shown as "abcde-fghjk".
 */
const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const makeBackupCodes = () =>
  Array.from({ length: BACKUP_CODE_COUNT }, () => {
    let code = '';
    for (let i = 0; i < 10; i += 1) code += BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)];
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });

/**
 * What someone typed as a code: six digits from the app, or a backup code however it was
 * spaced, dashed or capitalised. Null when it can be neither.
 */
export function readCode(input: string): { kind: 'app' | 'backup'; code: string } | null {
  const compact = input.replace(/[\s-]/g, '').toLowerCase();
  if (/^\d{6}$/.test(compact)) return { kind: 'app', code: compact };
  if (/^[a-z0-9]{10}$/.test(compact)) {
    return { kind: 'backup', code: `${compact.slice(0, 5)}-${compact.slice(5)}` };
  }
  return null;
}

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
  /**
   * Open sign-up confirms the address by email before the first sign-in (the default here).
   * Off (D-116): no email at sign-up — people sign up with an email and a password and are in.
   */
  confirmEmail?: boolean;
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
  const confirmEmail = options.confirmEmail ?? true;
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
      requireEmailVerification: confirmEmail,
      autoSignIn: false,
      onExistingUserSignUp: async ({ user }) => {
        await options.sendExistingAccountNotice({ user: toUser(user) });
      },
      minPasswordLength: PASSWORD_RULES.minLength,
      maxPasswordLength: PASSWORD_RULES.maxLength,
      resetPasswordTokenExpiresIn: RESET_TOKEN_SECONDS,
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: ({ user }) => {
        options.onPasswordReset?.(toUser(user));
        return Promise.resolve();
      },
      sendResetPassword: async ({ user, token }) => {
        await options.sendPasswordReset({ user: toUser(user), token });
      },
    },
    emailVerification: {
      sendOnSignUp: confirmEmail,
      // An unconfirmed address that tries to sign in gets a fresh link (the answer stays generic).
      sendOnSignIn: confirmEmail,
      // Confirming doesn't sign anyone in: a link in an email is not a password.
      autoSignInAfterVerification: false,
      expiresIn: VERIFY_EMAIL_SECONDS,
      sendVerificationEmail: async ({ user, token }) => {
        await options.sendVerificationEmail({ user: toUser(user), token });
      },
    },
    plugins: [
      // Two-step sign-in (D-107): codes from an authenticator app (TOTP) and backup codes only.
      // No codes by email or text message (no otpOptions): whoever has the inbox could read
      // them. No "trust this device" either: every sign-in asks.
      twoFactor({
        issuer: 'Replyo',
        twoFactorCookieMaxAge: SECOND_STEP_SECONDS,
        backupCodeOptions: {
          amount: BACKUP_CODE_COUNT,
          storeBackupCodes: 'encrypted',
          customBackupCodesGenerate: makeBackupCodes,
        },
        accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 15 * 60 },
        schema: {
          user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
          twoFactor: {
            modelName: 'auth_two_factors',
            fields: snake([
              'secret',
              'backupCodes',
              'userId',
              'verified',
              'failedVerificationCount',
              'lockedUntil',
            ]),
          },
        },
      }),
    ],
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
  const toUser = (raw: {
    id: string;
    name: string;
    email: string;
    twoFactorEnabled?: unknown;
  }): AuthUser => ({
    id: raw.id,
    name: raw.name,
    email: raw.email,
    twoStep: raw.twoFactorEnabled === true,
  });
  const cookiesOf = (headers: Headers): SetCookies => headers.getSetCookie();
  /** Better Auth throws APIError for "no" answers (wrong password, bad token); rethrow the rest. */
  const isRefusal = (err: unknown) =>
    err instanceof APIError && typeof err.statusCode === 'number' && err.statusCode < 500;
  /** The reason inside a refusal, e.g. INVALID_PASSWORD or INVALID_CODE. */
  const reasonOf = (err: unknown) =>
    err instanceof APIError ? (err.body as { code?: unknown } | undefined)?.code : undefined;
  const codeRefusal = (err: unknown): CodeRefusal | null => {
    if (!isRefusal(err)) return null;
    switch (reasonOf(err)) {
      case 'INVALID_CODE':
      case 'INVALID_BACKUP_CODE':
        return 'wrong_code';
      case 'ACCOUNT_TEMPORARILY_LOCKED':
        return 'locked';
      default:
        // The first step ran out, was used up by too many tries, or never happened.
        return 'expired';
    }
  };
  /**
   * The session a response has just set. Turning two-step sign-in on or off replaces this
   * browser's session (the old one ends); the response itself names only the old one.
   */
  const sessionFromCookies = async (setCookies: SetCookies): Promise<AuthSession | null> => {
    const cookie = setCookies
      .filter((c) => !/;\s*max-age=0/i.test(c))
      .map((c) => c.split(';')[0] ?? '')
      .filter(Boolean)
      .join('; ');
    if (!cookie) return null;
    const found = await auth.api.getSession({ headers: new Headers({ cookie }) });
    return found ? toSession(found.session) : null;
  };

  return {
    async signIn({ email, password, headers }) {
      if (password.length > PASSWORD_RULES.maxLength) return null;
      try {
        const result = await auth.api.signInEmail({
          body: { email, password, rememberMe: true },
          headers,
          returnHeaders: true,
        });
        // With two-step sign-in on, the plugin swaps the answer for a note that a code is
        // needed, and the cookies for a short-lived, signed record of the first step.
        const response = result.response as
          typeof result.response | { twoFactorRedirect: true; token?: undefined };
        if ('twoFactorRedirect' in response) {
          return { secondStep: true, setCookies: cookiesOf(result.headers) };
        }
        // The response also carries the session token for bearer-token clients: it never
        // leaves this function, so page scripts can't read it (the cookie is HttpOnly).
        const session = await sessionByToken(response.token);
        if (!session) throw new Error('signed in, but the new session was not found');
        return {
          user: toUser(response.user),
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
      // Whose link it is, read before it's used up: Better Auth's answer doesn't say.
      const ctx = await auth.$context;
      const link = await ctx.internalAdapter.findVerificationValue(`reset-password:${token}`);
      try {
        await auth.api.resetPassword({ body: { token, newPassword }, headers });
      } catch (err) {
        if (isRefusal(err)) return null;
        throw err;
      }
      const user = link ? await ctx.internalAdapter.findUserById(link.value) : null;
      if (!user) throw new Error('password reset, but whose was not found');
      return toUser(user);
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
      const address = email.trim().toLowerCase();
      // Without email confirmation the person is signed in at once, so a taken address can't
      // get the same answer as a new one: say so (D-116).
      if (!confirmEmail) {
        const ctx = await auth.$context;
        if (await ctx.internalAdapter.findUserByEmail(address)) return 'taken';
      }
      try {
        await auth.api.signUpEmail({
          body: { name: name.trim(), email: address, password },
          headers,
        });
      } catch (err) {
        // With confirmation on, a refusal says nothing a caller should pass on: the form answers
        // the same anyway. Without it, the only refusal left is a sign-up racing this one.
        if (!isRefusal(err)) throw err;
        if (!confirmEmail) return 'taken';
      }
      return 'created';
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

    async finishSignIn({ code, headers }) {
      const read = readCode(code);
      if (!read) return { refused: 'wrong_code' };
      try {
        const result =
          read.kind === 'app'
            ? await auth.api.verifyTOTP({ body: { code: read.code }, headers, returnHeaders: true })
            : await auth.api.verifyBackupCode({
                body: { code: read.code },
                headers,
                returnHeaders: true,
              });
        const token = result.response.token;
        const session = token ? await sessionByToken(token) : null;
        if (!session) throw new Error('second step passed, but the new session was not found');
        return {
          user: toUser(result.response.user),
          session,
          setCookies: cookiesOf(result.headers),
        };
      } catch (err) {
        const refusal = codeRefusal(err);
        if (refusal) return { refused: refusal };
        throw err;
      }
    },

    async startTwoStep(headers, password) {
      if (password.length > PASSWORD_RULES.maxLength) return 'wrong_password';
      try {
        const result = await auth.api.enableTwoFactor({
          body: { password, method: 'totp' },
          headers,
        });
        if (result.method !== 'totp') throw new Error('two-step set-up returned no secret');
        return { otpauthUri: result.totpURI, backupCodes: result.backupCodes };
      } catch (err) {
        if (!isRefusal(err)) throw err;
        if (reasonOf(err) === 'TOTP_ALREADY_ENABLED') return 'already_on';
        if (reasonOf(err) === 'INVALID_PASSWORD') return 'wrong_password';
        throw err;
      }
    },

    async confirmTwoStep(headers, code) {
      const read = readCode(code);
      if (read?.kind !== 'app') return { ok: false };
      try {
        const result = await auth.api.verifyTOTP({
          body: { code: read.code },
          headers,
          returnHeaders: true,
        });
        const setCookies = cookiesOf(result.headers);
        return { ok: true, setCookies, session: await sessionFromCookies(setCookies) };
      } catch (err) {
        if (isRefusal(err)) return { ok: false };
        throw err;
      }
    },

    async turnOffTwoStep(headers, password) {
      try {
        const result = await auth.api.disableTwoFactor({
          body: { password },
          headers,
          returnHeaders: true,
        });
        const setCookies = cookiesOf(result.headers);
        return { setCookies, session: await sessionFromCookies(setCookies) };
      } catch (err) {
        if (isRefusal(err)) return null;
        throw err;
      }
    },

    async newBackupCodes(headers, password) {
      const result = await auth.api.generateBackupCodes({ body: { password }, headers });
      return result.backupCodes;
    },

    async backupCodesLeft(userId) {
      try {
        const result = await auth.api.viewBackupCodes({ body: { userId } });
        return result.backupCodes.length;
      } catch (err) {
        if (isRefusal(err)) return null;
        throw err;
      }
    },

    async confirmIdentity(headers, { user, password, code }) {
      if (password.length > PASSWORD_RULES.maxLength) return 'wrong_password';
      try {
        await auth.api.verifyPassword({ body: { password }, headers });
      } catch (err) {
        if (isRefusal(err)) return 'wrong_password';
        throw err;
      }
      if (!user.twoStep) return 'ok';
      if (!code?.trim()) return 'code_needed';
      const read = readCode(code);
      if (!read) return 'wrong_code';
      try {
        // Signed in, these only check the code (a backup code is used up): no new session.
        if (read.kind === 'app') {
          await auth.api.verifyTOTP({ body: { code: read.code }, headers });
        } else {
          await auth.api.verifyBackupCode({
            body: { code: read.code, disableSession: true },
            headers,
          });
        }
        return 'ok';
      } catch (err) {
        if (isRefusal(err)) return 'wrong_code';
        throw err;
      }
    },
  };
}
