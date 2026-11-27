import type { AuthService, AuthUser } from '@replyo/auth';
import type { Request } from 'express';
import { z } from 'zod';
import { HttpError, webHeaders } from './http.js';
import { waitWords } from './rate-limit.js';
import type { SignInLimiter } from './routes/session.js';

/**
 * "Confirm it's you" (D-107). Dangerous actions — turning two-step sign-in off, new backup
 * codes, and later deleting the account, exporting everything and changing the plan — ask
 * for the password again, and with two-step sign-in on, a code from the app (or a backup
 * code). A stolen session cookie alone can't do them. Asked on each action, not remembered
 * for a while: these are rare, and there is no window for a thief to use.
 */
export const Confirm = z
  .object({
    password: z.string().min(1).max(1_000),
    code: z.string().trim().max(32).optional(),
  })
  .strict();
export type ConfirmInput = z.output<typeof Confirm>;

/** Throws an HttpError a person can act on, or returns when it's really them. */
export type ConfirmItsYou = (req: Request, user: AuthUser, input: ConfirmInput) => Promise<void>;

/**
 * Too many wrong passwords (EC-I08). No time is given: the second a lock ends would only help
 * someone timing their next guess. A password reset lets the owner straight back in.
 */
export const lockedError = () =>
  new HttpError(
    429,
    'locked',
    'Too many failed attempts. Try again later, or reset your password.',
  );

export function createConfirm(deps: {
  auth: AuthService;
  signIn: SignInLimiter;
  /** Codes tried by one person in the last hour; Redis keeps the count. */
  codeLimit(userId: string): Promise<{ ok: boolean; retryAfter: number }>;
}): ConfirmItsYou {
  return async (req, user, input) => {
    // A wrong password here counts like one at sign-in (EC-I08), for the person wherever they
    // are: a stolen session can't guess freely, even from many IPs.
    const attempt = await deps.signIn.begin(user.email);
    if (!attempt.allowed) throw lockedError();
    if (input.code) {
      // Signed in, the sign-in library doesn't count wrong codes: this does.
      const codes = await deps.codeLimit(user.id);
      if (!codes.ok) {
        throw new HttpError(
          429,
          'rate_limited',
          `Too many codes tried. Try again in ${waitWords(codes.retryAfter)}.`,
          codes.retryAfter,
        );
      }
    }
    const result = await deps.auth.confirmIdentity(webHeaders(req), {
      user,
      password: input.password,
      code: input.code,
    });
    if (result === 'wrong_password') {
      await deps.signIn.failed(user.email, attempt.attempt);
      throw new HttpError(400, 'wrong_password', 'Your password is wrong.');
    }
    await deps.signIn.succeeded(user.email);
    if (result === 'code_needed') {
      throw new HttpError(400, 'code_needed', 'Enter a code from your authenticator app too.');
    }
    if (result === 'wrong_code') {
      throw new HttpError(
        400,
        'wrong_code',
        "That code didn't work. App codes change every 30 seconds; each backup code works once.",
      );
    }
  };
}
