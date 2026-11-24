import { parseArgs } from 'node:util';
import { loadMailConfig } from '@replyo/config';
import {
  AccountError,
  accountsOfUser,
  createAccount,
  createInvitation,
  createSmtpMailer,
  dashboardLinks,
  getAccountSettings,
  invitationEmail,
  ownerCount,
  recordAudit,
  ROLES,
  type Mailer,
  type Role,
} from '@replyo/core';
import { isUuid } from '@replyo/shared';
import type { Db } from '@replyo/db';
import type pg from 'pg';

/**
 * Accounts from the command line (Phase 4): accounts are created by invitation until Phase 6's
 * open sign-up, and someone has to invite the first owner.
 *
 *   invite --email <address> --new-account <name>          a new account, and its first owner
 *   invite --email <address> --account <id> [--role owner|admin|agent]
 *   accounts --email <address>                             the accounts someone is in
 *
 * The link goes by email (SMTP_URL — Mailpit locally, http://localhost:8025) and nowhere
 * else: the database keeps only a hash of it, and it isn't printed.
 */

export const ACCOUNT_COMMANDS = ['invite', 'accounts'] as const;
export type AccountCommand = (typeof ACCOUNT_COMMANDS)[number];

export interface AccountCommandContext {
  withAppDb<T>(work: (db: Db, pool: pg.Pool) => Promise<T>): Promise<T>;
  out(line: string): void;
  /** Tests pass their own; otherwise SMTP from the environment. */
  mailer?: Mailer;
  dashboardUrl?: string;
  env?: Record<string, string | undefined>;
}

/** A mistake in how the command was called; the message says how to call it. */
export class AccountUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export async function runAccountCommand(
  command: AccountCommand,
  argv: string[],
  ctx: AccountCommandContext,
): Promise<void> {
  try {
    if (command === 'accounts') return await listAccounts(argv, ctx);
    return await invite(argv, ctx);
  } catch (err) {
    // Problems a person can fix print as one line, like the other commands' mistakes.
    if (err instanceof AccountError) throw new AccountUsageError(err.message);
    throw err;
  }
}

async function invite(argv: string[], ctx: AccountCommandContext): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string' },
      account: { type: 'string' },
      'new-account': { type: 'string' },
      role: { type: 'string', default: 'owner' },
    },
  });
  if (!values.email || !values.account === !values['new-account']) {
    throw new AccountUsageError(
      'usage: invite --email <address> (--new-account <name> | --account <id>) [--role owner|admin|agent]',
    );
  }
  if (values.account && !isUuid(values.account)) {
    throw new AccountUsageError('--account takes an account ID (a UUID).');
  }
  if (!(ROLES as readonly string[]).includes(values.role)) {
    throw new AccountUsageError('--role is owner, admin or agent.');
  }
  const role = values.role as Role;

  const mail = ctx.mailer
    ? { mailer: ctx.mailer, dashboardUrl: ctx.dashboardUrl ?? 'http://localhost:5173' }
    : (() => {
        const config = loadMailConfig(ctx.env ?? process.env);
        return {
          mailer: createSmtpMailer({ smtpUrl: config.SMTP_URL, from: config.EMAIL_FROM }),
          dashboardUrl: config.DASHBOARD_URL,
        };
      })();

  try {
    await ctx.withAppDb(async (db) => {
      const account = values['new-account']
        ? await createAccount(db, { name: values['new-account'] })
        : await getAccountSettings(db, values.account!);
      if (values.account && role === 'owner' && (await ownerCount(db, account.id)) > 0) {
        ctx.out(`Note: ${account.name} already has an owner; this adds another.`);
      }
      const { invitation, token } = await createInvitation(db, {
        tenantId: account.id,
        email: values.email!,
        role,
        invitedBy: null,
      });
      await recordAudit(db, {
        tenantId: account.id,
        actorUserId: null,
        action: 'member.invited',
        targetType: 'invitation',
        targetId: invitation.id,
        details: { role, via: 'command line' },
      });
      await mail.mailer.send(
        invitationEmail({
          to: invitation.email,
          accountName: account.name,
          role,
          inviterName: null,
          link: dashboardLinks(mail.dashboardUrl).invitation(token),
          expiresAt: invitation.expiresAt,
        }),
      );
      ctx.out(
        `${values['new-account'] ? `Created the account ${account.name} (${account.id}). ` : ''}` +
          `Invited ${invitation.email} as ${role}: the link is in their email and works for 7 days, once.`,
      );
    });
  } finally {
    if (!ctx.mailer) await mail.mailer.close();
  }
}

async function listAccounts(argv: string[], ctx: AccountCommandContext): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { email: { type: 'string' } } });
  if (!values.email) throw new AccountUsageError('usage: accounts --email <address>');
  await ctx.withAppDb(async (_db, pool) => {
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id FROM auth_users WHERE email = $1',
      [values.email!.trim().toLowerCase()],
    );
    if (!rows[0]) return ctx.out('Nobody signs in with that address yet.');
    const accounts = await accountsOfUser(pool, rows[0].id);
    if (accounts.length === 0) return ctx.out('They are not in any account.');
    for (const a of accounts) ctx.out(`${a.tenantId}  ${a.role.padEnd(5)}  ${a.name}`);
  });
}
