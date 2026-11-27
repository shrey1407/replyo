import { parseArgs } from 'node:util';
import { loadMailConfig } from '@replyo/config';
import {
  accountPausedByReplyoMessage,
  createSmtpMailer,
  dashboardLinks,
  twoStepChangedMessage,
  type Mailer,
} from '@replyo/core';
import { isUuid } from '@replyo/shared';
import type pg from 'pg';

/**
 * Replyo's own operators, from the command line only (Phase 6, D-109). There is no admin page
 * in the dashboard to break into: these run as the operator database role (DATABASE_OPS_URL),
 * which reads every account through explicit policies (D-039), and every use — reading too —
 * is written to operator_actions, which nobody can change afterwards.
 *
 *   admin:accounts      --as <you> [--state active|suspended|closing]
 *   admin:usage         --as <you> --account <id> [--month 2026-11]
 *   admin:suspend       --as <you> --account <id> --reason "<why>"
 *   admin:unsuspend     --as <you> --account <id> --reason "<why>"
 *   admin:two-step-off  --as <you> --email <address> --reason "<how you checked it's them>"
 *   admin:wa-rates      --as <you>
 *   admin:wa-rate       --as <you> --category marketing --inr 0.8 --from 2026-10-01
 *                       --source "Meta INR list rates, Oct 2026"
 *
 * WhatsApp's prices (D-113) are copied by hand from Meta's INR rate card (the CSV linked from
 * developers.facebook.com/docs/whatsapp/pricing): Replyo never guesses a price, and a message
 * Meta charged for with no rate here is counted as "no rate set".
 *
 * Suspending stops an account's bots answering anyone (D-108); its team can still sign in,
 * read and export. Owners are emailed either way, and the account's audit log says "Replyo".
 */

export const ADMIN_COMMANDS = [
  'admin:accounts',
  'admin:usage',
  'admin:suspend',
  'admin:unsuspend',
  'admin:two-step-off',
  'admin:wa-rates',
  'admin:wa-rate',
] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

export const isAdminCommand = (value: string): value is AdminCommand =>
  (ADMIN_COMMANDS as readonly string[]).includes(value);

export interface AdminContext {
  /** A pool on the operator role. */
  withOpsPool<T>(work: (pool: pg.Pool) => Promise<T>): Promise<T>;
  out(line: string): void;
  /** Tests pass their own; otherwise SMTP from the environment. */
  mailer?: Mailer;
  dashboardUrl?: string;
  env?: Record<string, string | undefined>;
}

/** A mistake in how the command was called, or a "no" an operator can act on. */
export class AdminUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const REASON_MAX = 500;

function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [head, ...rows]
    .map((r) =>
      r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export async function runAdminCommand(
  command: AdminCommand,
  argv: string[],
  ctx: AdminContext,
): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      as: { type: 'string' },
      account: { type: 'string' },
      email: { type: 'string' },
      reason: { type: 'string' },
      state: { type: 'string' },
      month: { type: 'string' },
      category: { type: 'string' },
      inr: { type: 'string' },
      from: { type: 'string' },
      source: { type: 'string' },
    },
  });
  const operator = values.as?.trim() ?? '';
  if (!operator || operator.length > 100) {
    throw new AdminUsageError(`${command} needs --as <your name>: every use is written down.`);
  }
  const reason = values.reason?.trim();
  if (reason !== undefined && (!reason || reason.length > REASON_MAX)) {
    throw new AdminUsageError(`--reason is 1 to ${REASON_MAX} characters.`);
  }
  const accountId = (): string => {
    if (!values.account || !isUuid(values.account)) {
      throw new AdminUsageError('--account takes an account ID (a UUID): see admin:accounts.');
    }
    return values.account;
  };
  const needReason = (): string => {
    if (!reason) throw new AdminUsageError(`${command} needs --reason "<why>".`);
    return reason;
  };

  switch (command) {
    case 'admin:accounts':
      return listAccounts(ctx, operator, values.state);
    case 'admin:usage':
      return usage(ctx, operator, accountId(), values.month);
    case 'admin:suspend':
    case 'admin:unsuspend':
      return setSuspended(ctx, operator, accountId(), command === 'admin:suspend', needReason());
    case 'admin:wa-rates':
      return listWaRates(ctx, operator);
    case 'admin:wa-rate':
      return setWaRate(ctx, operator, {
        category: values.category,
        inr: values.inr,
        from: values.from,
        source: values.source,
      });
    case 'admin:two-step-off': {
      if (!values.email) throw new AdminUsageError('admin:two-step-off needs --email <address>.');
      return twoStepOff(ctx, operator, values.email.trim().toLowerCase(), needReason());
    }
  }
}

/** One line in the operators' log, inside the command's own transaction. */
async function logAction(
  client: pg.PoolClient | pg.Pool,
  entry: {
    operator: string;
    action: string;
    accountId?: string;
    targetUserId?: string;
    reason?: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO operator_actions (operator, action, account_id, target_user_id, reason, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      entry.operator,
      entry.action,
      entry.accountId ?? null,
      entry.targetUserId ?? null,
      entry.reason ?? null,
      JSON.stringify(entry.details ?? {}),
    ],
  );
}

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function listAccounts(ctx: AdminContext, operator: string, state: string | undefined) {
  if (state && !['active', 'suspended', 'closing'].includes(state)) {
    throw new AdminUsageError('--state is active, suspended or closing.');
  }
  await ctx.withOpsPool(async (pool) => {
    const { rows } = await pool.query<{
      id: string;
      name: string;
      status: string;
      closes_at: Date | null;
      created_at: Date;
      people: number;
      bots: number;
    }>(
      `SELECT t.id, t.name, t.status, t.closes_at, t.created_at,
              (SELECT count(*)::int FROM memberships m WHERE m.tenant_id = t.id) AS people,
              (SELECT count(*)::int FROM bots b WHERE b.tenant_id = t.id AND b.deleted_at IS NULL) AS bots
         FROM tenants t
        WHERE $1::text IS NULL
           OR ($1 = 'closing' AND t.closes_at IS NOT NULL)
           OR ($1 = 'suspended' AND t.status = 'suspended')
           OR ($1 = 'active' AND t.status = 'active' AND t.closes_at IS NULL)
        ORDER BY t.created_at`,
      [state ?? null],
    );
    await logAction(pool, {
      operator,
      action: 'accounts.listed',
      details: { state: state ?? 'all', count: rows.length },
    });
    if (rows.length === 0) return ctx.out('No accounts.');
    ctx.out(
      table(
        ['ID', 'Name', 'State', 'People', 'Bots', 'Since'],
        rows.map((r) => [
          r.id,
          r.name,
          r.closes_at ? `closing ${day(r.closes_at)}` : r.status,
          String(r.people),
          String(r.bots),
          day(r.created_at),
        ]),
      ),
    );
  });
}

async function usage(
  ctx: AdminContext,
  operator: string,
  tenantId: string,
  month: string | undefined,
) {
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new AdminUsageError('--month looks like 2026-11.');
  }
  const start = month ? new Date(`${month}-01T00:00:00Z`) : new Date();
  const from = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const to = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  await ctx.withOpsPool(async (pool) => {
    const { rows } = await pool.query<{
      name: string;
      status: string;
      closes_at: Date | null;
      people: number;
      bots: number;
      conversations: number;
      inbound: number;
      outbound: number;
      ai_replies: number;
      ai_cost: string | null;
      leads: number;
    }>(
      `SELECT t.name, t.status, t.closes_at,
         (SELECT count(*)::int FROM memberships WHERE tenant_id = t.id) AS people,
         (SELECT count(*)::int FROM bots WHERE tenant_id = t.id AND deleted_at IS NULL) AS bots,
         (SELECT count(*)::int FROM conversations
           WHERE tenant_id = t.id AND created_at >= $2 AND created_at < $3) AS conversations,
         (SELECT count(*)::int FROM messages WHERE tenant_id = t.id AND direction = 'inbound'
           AND created_at >= $2 AND created_at < $3) AS inbound,
         (SELECT count(*)::int FROM messages WHERE tenant_id = t.id AND direction = 'outbound'
           AND created_at >= $2 AND created_at < $3) AS outbound,
         (SELECT count(*)::int FROM llm_runs WHERE tenant_id = t.id AND purpose = 'reply'
           AND outcome = 'replied' AND created_at >= $2 AND created_at < $3) AS ai_replies,
         (SELECT sum(cost_micro_usd)::text FROM llm_runs
           WHERE tenant_id = t.id AND created_at >= $2 AND created_at < $3) AS ai_cost,
         (SELECT count(*)::int FROM leads WHERE tenant_id = t.id AND status = 'saved'
           AND created_at >= $2 AND created_at < $3) AS leads
       FROM tenants t WHERE t.id = $1`,
      [tenantId, from, to],
    );
    const row = rows[0];
    if (!row) throw new AdminUsageError('No account with that ID.');
    await logAction(pool, {
      operator,
      action: 'usage.viewed',
      accountId: tenantId,
      details: { month: day(from).slice(0, 7) },
    });
    const dollars = (Number(row.ai_cost ?? 0) / 1_000_000).toFixed(2);
    ctx.out(
      [
        `${row.name} (${tenantId})`,
        `State:          ${row.closes_at ? `closing on ${day(row.closes_at)}` : row.status}`,
        `People, bots:   ${row.people}, ${row.bots}`,
        `In ${day(from).slice(0, 7)} (UTC):`,
        `  conversations started  ${row.conversations}`,
        `  messages in / out      ${row.inbound} / ${row.outbound}`,
        `  AI replies             ${row.ai_replies}`,
        `  AI cost                $${dollars}`,
        `  leads saved            ${row.leads}`,
      ].join('\n'),
    );
  });
}

function mailFrom(ctx: AdminContext): { mailer: Mailer; dashboardUrl: string; own: boolean } {
  if (ctx.mailer) {
    return {
      mailer: ctx.mailer,
      dashboardUrl: ctx.dashboardUrl ?? 'http://localhost:5173',
      own: false,
    };
  }
  const config = loadMailConfig(ctx.env ?? process.env);
  return {
    mailer: createSmtpMailer({ smtpUrl: config.SMTP_URL, from: config.EMAIL_FROM }),
    dashboardUrl: config.DASHBOARD_URL,
    own: true,
  };
}

async function setSuspended(
  ctx: AdminContext,
  operator: string,
  tenantId: string,
  suspend: boolean,
  reason: string,
) {
  const mail = mailFrom(ctx);
  try {
    const account = await ctx.withOpsPool((pool) =>
      inTransaction(pool, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          suspend
            ? `UPDATE tenants SET status = 'suspended', suspended_reason = $2
                WHERE id = $1 AND status = 'active' RETURNING name`
            : `UPDATE tenants SET status = 'active', suspended_reason = NULL
                WHERE id = $1 AND status = 'suspended' RETURNING name`,
          suspend ? [tenantId, reason] : [tenantId],
        );
        if (!rows[0]) {
          throw new AdminUsageError(
            suspend
              ? 'No active account with that ID (already suspended?).'
              : 'No suspended account with that ID.',
          );
        }
        // The account's own log: its team sees that Replyo did it, and why.
        await client.query(
          `INSERT INTO audit_logs (tenant_id, actor_user_id, action, target_type, target_id, details)
           VALUES ($1, NULL, $2, 'account', $1, $3)`,
          [
            tenantId,
            suspend ? 'account.suspended' : 'account.unsuspended',
            JSON.stringify({ by: 'Replyo', reason }),
          ],
        );
        await logAction(client, {
          operator,
          action: suspend ? 'account.suspended' : 'account.unsuspended',
          accountId: tenantId,
          reason,
        });
        const owners = await client.query<{ name: string; email: string }>(
          `SELECT u.name, u.email FROM memberships m JOIN auth_users u ON u.id = m.user_id
            WHERE m.tenant_id = $1 AND m.role = 'owner'`,
          [tenantId],
        );
        return { name: rows[0].name, owners: owners.rows };
      }),
    );
    for (const owner of account.owners) {
      await mail.mailer
        .send(
          accountPausedByReplyoMessage({
            to: owner.email,
            name: owner.name,
            accountName: account.name,
            paused: suspend,
            reason,
            accountLink: dashboardLinks(mail.dashboardUrl).account(),
          }),
        )
        .catch(() => ctx.out(`Note: the email to an owner of ${account.name} didn't go.`));
    }
    ctx.out(
      suspend
        ? `Suspended ${account.name}: its bots answer no one. ${account.owners.length} owner(s) emailed.`
        : `Unsuspended ${account.name}: its bots answer again. ${account.owners.length} owner(s) emailed.`,
    );
  } finally {
    if (mail.own) await mail.mailer.close();
  }
}

async function twoStepOff(ctx: AdminContext, operator: string, email: string, reason: string) {
  const mail = mailFrom(ctx);
  try {
    const user = await ctx.withOpsPool((pool) =>
      inTransaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string; name: string }>(
          `UPDATE auth_users SET two_factor_enabled = false
            WHERE email = $1 AND two_factor_enabled RETURNING id, name`,
          [email],
        );
        if (!rows[0]) {
          throw new AdminUsageError('No one with that address has two-step sign-in on.');
        }
        await client.query('DELETE FROM auth_two_factors WHERE user_id = $1', [rows[0].id]);
        await logAction(client, {
          operator,
          action: 'two_step.turned_off',
          targetUserId: rows[0].id,
          reason,
        });
        return rows[0];
      }),
    );
    await mail.mailer
      .send(
        twoStepChangedMessage({
          to: email,
          name: user.name,
          on: false,
          bySupport: true,
          accountLink: dashboardLinks(mail.dashboardUrl).account(),
        }),
      )
      .catch(() => ctx.out("Note: the email to them didn't go."));
    ctx.out(
      `Two-step sign-in is off for ${email}; they were emailed. They sign in with their password now.`,
    );
  } finally {
    if (mail.own) await mail.mailer.close();
  }
}

const WA_CATEGORIES = [
  'marketing',
  'utility',
  'authentication',
  'authentication_international',
  'service',
] as const;

async function listWaRates(ctx: AdminContext, operator: string) {
  await ctx.withOpsPool(async (pool) => {
    const { rows } = await pool.query<{
      category: string;
      inr_per_message: string;
      effective_from: string;
      source: string;
    }>(
      `SELECT category, inr_per_message, effective_from::text, source FROM wa_rates
        WHERE market = 'IN' ORDER BY category, effective_from DESC`,
    );
    await logAction(pool, { operator, action: 'wa_rates.listed', details: { count: rows.length } });
    if (rows.length === 0) return ctx.out('No WhatsApp rates set yet: see admin:wa-rate.');
    ctx.out(
      table(
        ['Category', '₹ per message', 'From', 'Source'],
        rows.map((r) => [r.category, r.inr_per_message, r.effective_from, r.source]),
      ),
    );
  });
}

async function setWaRate(
  ctx: AdminContext,
  operator: string,
  input: { category?: string; inr?: string; from?: string; source?: string },
) {
  if (!input.category || !(WA_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new AdminUsageError(`--category is one of: ${WA_CATEGORIES.join(', ')}.`);
  }
  if (!input.inr || !/^\d{1,4}(\.\d{1,4})?$/.test(input.inr)) {
    throw new AdminUsageError('--inr is the price per message in rupees, e.g. 0.115.');
  }
  if (
    !input.from ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.from) ||
    Number.isNaN(Date.parse(input.from))
  ) {
    throw new AdminUsageError('--from is the date the price took effect, e.g. 2026-10-01.');
  }
  const source = input.source?.trim();
  if (!source || source.length > 200) {
    throw new AdminUsageError(
      "--source says where the price comes from (Meta's rate card and its date).",
    );
  }
  const rewound = await ctx.withOpsPool((pool) =>
    inTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO wa_rates (market, category, inr_per_message, effective_from, source)
         VALUES ('IN', $1, $2, $3, $4)
         ON CONFLICT (market, category, effective_from)
         DO UPDATE SET inr_per_message = excluded.inr_per_message, source = excluded.source`,
        [input.category, input.inr, input.from, source],
      );
      // Days already rolled up were priced without this rate, and the rollup only ever redoes
      // its last day. Winding each account back to the rate's first day makes the Costs page
      // work those days out live at once, and tonight's rollup store them again (it redoes
      // the days from the day before). Accounts never rolled up are live already.
      const { rowCount } = await client.query(
        `UPDATE tenants SET insights_rolled_until = $1::date
          WHERE insights_rolled_until > $1::date`,
        [input.from],
      );
      await logAction(client, {
        operator,
        action: 'wa_rate.set',
        details: {
          category: input.category,
          inr: input.inr,
          from: input.from,
          accountsRewound: rowCount ?? 0,
        },
      });
      return rowCount ?? 0;
    }),
  );
  ctx.out(
    `WhatsApp ${input.category} messages cost ₹${input.inr} each from ${input.from} (${source}). ` +
      (rewound > 0
        ? `Costs count it from that day on now; ${rewound} account(s) store those days again in tonight's rollup.`
        : 'Costs count it from that day on.'),
  );
}
