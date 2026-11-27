/**
 * Replyo's operators from the command line (Phase 6, D-109): list accounts, see one's usage,
 * suspend and unsuspend, turn off someone's two-step sign-in — as the operator role, every
 * use written to a log nobody can change. Maps to EC-I114, EC-I115 and T-111.
 */
import { randomBytes } from 'node:crypto';
import { addMember, createAccount, createMemoryMailer, resolveBotHandle } from '@replyo/core';
import { createDb, createPool, withTenant } from '@replyo/db';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { createTestBot } from '../../../test/tenants.js';
import { AdminUsageError, runAdminCommand, type AdminCommand } from '../src/admin.js';

const app = createPool(testUrls.app, {
  applicationName: 'test-admin-app',
  max: 2,
  onError: () => {},
});
const ops = createPool(testUrls.ops, {
  applicationName: 'test-admin-ops',
  max: 2,
  onError: () => {},
});
const db = createDb(app);
afterAll(() => Promise.all([app.end(), ops.end()]));

function context() {
  const lines: string[] = [];
  const mailer = createMemoryMailer();
  return {
    lines,
    mailer,
    run: (command: AdminCommand, ...argv: string[]) =>
      runAdminCommand(command, argv, {
        withOpsPool: <T>(work: (pool: pg.Pool) => Promise<T>) => work(ops),
        out: (line) => void lines.push(line),
        mailer,
        dashboardUrl: 'http://localhost:3200',
      }),
  };
}

const unique = () => randomBytes(4).toString('hex');

async function accountWithOwner(name: string) {
  const account = await createAccount(db, { name });
  const { rows } = await app.query<{ id: string; email: string }>(
    'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id, email',
    ['Nisha', `nisha-${unique()}@example.com`],
  );
  await withTenant(db, account.id, (tx) => addMember(tx, account.id, rows[0]!.id, 'owner'));
  return { account, owner: rows[0]! };
}

const actionsBy = async (operator: string) =>
  (
    await ops.query<{ action: string; account_id: string | null; reason: string | null }>(
      'SELECT action, account_id, reason FROM operator_actions WHERE operator = $1 ORDER BY created_at',
      [operator],
    )
  ).rows;

describe('admin commands', () => {
  it('need --as, and a reason before they change anything', async () => {
    const { run } = context();
    await expect(run('admin:accounts')).rejects.toThrow(AdminUsageError);
    await expect(run('admin:accounts')).rejects.toThrow(/--as/);
    const { account } = await accountWithOwner(`Reasonless ${unique()}`);
    await expect(run('admin:suspend', '--as', 'asha', '--account', account.id)).rejects.toThrow(
      /--reason/,
    );
    await expect(
      run('admin:suspend', '--as', 'asha', '--account', 'not-an-id', '--reason', 'x'),
    ).rejects.toThrow(/UUID/);
  });

  it("list accounts and show one's usage, writing each look down", async () => {
    const { run, lines } = context();
    const operator = `ravi-${unique()}`;
    const { account } = await accountWithOwner(`Listed Shop ${unique()}`);
    await run('admin:accounts', '--as', operator);
    expect(lines.join('\n')).toContain(account.name);
    await run('admin:usage', '--as', operator, '--account', account.id);
    expect(lines.join('\n')).toMatch(/AI replies\s+0/);
    expect(await actionsBy(operator)).toEqual([
      { action: 'accounts.listed', account_id: null, reason: null },
      { action: 'usage.viewed', account_id: account.id, reason: null },
    ]);
  });

  it('suspend: the bots stop, the owners hear why, and the account log says Replyo', async () => {
    const { run, lines, mailer } = context();
    const operator = `asha-${unique()}`;
    const { account, owner } = await accountWithOwner(`Spammy Shop ${unique()}`);
    const botId = await createTestBot(db, account.id, { template: 'qa' });
    const [{ handle }] = (
      await ops.query<{ handle: string }>('SELECT handle FROM bots WHERE id = $1', [botId])
    ).rows as [{ handle: string }];

    await run(
      'admin:suspend',
      '--as',
      operator,
      '--account',
      account.id,
      '--reason',
      'Reported for spam',
    );
    expect(lines.at(-1)).toMatch(/^Suspended Spammy Shop .*1 owner\(s\) emailed\.$/);
    expect((await resolveBotHandle(app, handle))?.status).toBe('paused');
    const audit = await ops.query<{
      action: string;
      actor_user_id: string | null;
      details: object;
    }>('SELECT action, actor_user_id, details FROM audit_logs WHERE tenant_id = $1', [account.id]);
    expect(audit.rows).toContainEqual({
      action: 'account.suspended',
      actor_user_id: null,
      details: { by: 'Replyo', reason: 'Reported for spam' },
    });
    const email = mailer.sent.find((m) => m.to === owner.email)!;
    expect(email.subject).toBe(`Replyo paused ${account.name}`);
    expect(email.text).toContain('Reported for spam');
    await expect(
      run('admin:suspend', '--as', operator, '--account', account.id, '--reason', 'again'),
    ).rejects.toThrow(/already suspended/);

    await run(
      'admin:unsuspend',
      '--as',
      operator,
      '--account',
      account.id,
      '--reason',
      'Cleared up',
    );
    expect((await resolveBotHandle(app, handle))?.status).toBe('live');
    expect(mailer.sent.map((m) => m.subject)).toContain(`${account.name} is running again`);
    expect((await actionsBy(operator)).map((a) => [a.action, a.reason])).toEqual([
      ['account.suspended', 'Reported for spam'],
      ['account.unsuspended', 'Cleared up'],
    ]);
  });

  it('turn off two-step sign-in for someone who lost their phone, and tell them', async () => {
    const { run, mailer } = context();
    const operator = `kiran-${unique()}`;
    const email = `lost-phone-${unique()}@example.com`;
    const { rows } = await app.query<{ id: string }>(
      'INSERT INTO auth_users (name, email, two_factor_enabled) VALUES ($1, $2, true) RETURNING id',
      ['Lost Phone', email],
    );
    const userId = rows[0]!.id;
    await app.query(
      "INSERT INTO auth_two_factors (user_id, secret, backup_codes) VALUES ($1, 'x', 'y')",
      [userId],
    );

    await run(
      'admin:two-step-off',
      '--as',
      operator,
      '--email',
      email,
      '--reason',
      'Video call; knew their account details',
    );
    const user = await app.query('SELECT two_factor_enabled FROM auth_users WHERE id = $1', [
      userId,
    ]);
    expect(user.rows[0]).toEqual({ two_factor_enabled: false });
    expect(
      (await app.query('SELECT 1 FROM auth_two_factors WHERE user_id = $1', [userId])).rows,
    ).toEqual([]);
    const sent = mailer.sent.find((m) => m.to === email)!;
    expect(sent.subject).toBe('Two-step sign-in was turned off');
    expect(sent.text).toContain('Replyo support turned off two-step sign-in');
    const logged = await ops.query<{ target_user_id: string }>(
      'SELECT target_user_id FROM operator_actions WHERE operator = $1',
      [operator],
    );
    expect(logged.rows).toEqual([{ target_user_id: userId }]);
    await expect(
      run('admin:two-step-off', '--as', operator, '--email', email, '--reason', 'again'),
    ).rejects.toThrow(/No one with that address/);
  });

  it("set WhatsApp's rates; a back-dated one winds the rollups back to reach rolled-up days", async () => {
    const { run, lines } = context();
    const operator = `meera-${unique()}`;
    // A source no other test uses, so this test's rates can be told apart and removed.
    const source = `Meta INR rate card, test ${unique()}`;
    const rolledUntil = async (id: string) =>
      (
        await ops.query<{ day: string | null }>(
          'SELECT insights_rolled_until::text AS day FROM tenants WHERE id = $1',
          [id],
        )
      ).rows[0]!.day;
    const [late, early, never] = await Promise.all([
      createAccount(db, { name: `Rolled Late ${unique()}` }),
      createAccount(db, { name: `Rolled Early ${unique()}` }),
      createAccount(db, { name: `Never Rolled ${unique()}` }),
    ]);
    await ops.query('UPDATE tenants SET insights_rolled_until = $2 WHERE id = $1', [
      late.id,
      '1990-03-20',
    ]);
    await ops.query('UPDATE tenants SET insights_rolled_until = $2 WHERE id = $1', [
      early.id,
      '1990-03-01',
    ]);

    try {
      const args = ['--as', operator, '--category', 'utility', '--source', source];
      await expect(
        run('admin:wa-rate', ...args, '--inr', 'free', '--from', '1990-03-10'),
      ).rejects.toThrow(/--inr/);
      await expect(
        run('admin:wa-rate', ...args, '--inr', '0.115', '--from', 'last week'),
      ).rejects.toThrow(/--from/);
      await expect(
        run('admin:wa-rate', '--as', operator, '--category', 'postcard', '--inr', '1'),
      ).rejects.toThrow(/--category/);

      await run('admin:wa-rate', ...args, '--inr', '0.115', '--from', '1990-03-10');
      // Rolled up past the rate's first day: wound back to it, so those days are worked out
      // live now (with the rate) and stored again by the next rollup.
      expect(await rolledUntil(late.id)).toBe('1990-03-10');
      // Rolled up only to before it, or never: nothing to redo.
      expect(await rolledUntil(early.id)).toBe('1990-03-01');
      expect(await rolledUntil(never.id)).toBeNull();
      expect(lines.at(-1)).toMatch(
        /^WhatsApp utility messages cost ₹0\.115 each from 1990-03-10 \(.*\)\. Costs count it from that day on now; \d+ account\(s\) store those days again in tonight's rollup\.$/,
      );

      // The same day again replaces the price; the list shows each category's dated prices.
      await run('admin:wa-rate', ...args, '--inr', '0.12', '--from', '1990-03-10');
      await run('admin:wa-rates', '--as', operator);
      const listed = lines.at(-1)!;
      expect(listed).toMatch(/utility\s+0\.1200\s+1990-03-10\s+Meta INR rate card, test/);
      expect(listed).not.toContain('0.1150');

      const logged = await ops.query<{ action: string; details: Record<string, unknown> }>(
        'SELECT action, details FROM operator_actions WHERE operator = $1 ORDER BY created_at',
        [operator],
      );
      expect(logged.rows.map((r) => r.action)).toEqual([
        'wa_rate.set',
        'wa_rate.set',
        'wa_rates.listed',
      ]);
      expect(logged.rows[0]!.details).toMatchObject({
        category: 'utility',
        inr: '0.115',
        from: '1990-03-10',
      });
      expect(logged.rows[0]!.details.accountsRewound).toBeGreaterThanOrEqual(1);
    } finally {
      await ops.query('DELETE FROM wa_rates WHERE source = $1', [source]);
    }
  });

  it("keep a log nobody can change, which the app can't even read", async () => {
    const { run } = context();
    await run('admin:accounts', '--as', `meta-${unique()}`);
    await expect(ops.query("UPDATE operator_actions SET reason = 'edited'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(ops.query('DELETE FROM operator_actions')).rejects.toThrow(/permission denied/);
    await expect(app.query('SELECT 1 FROM operator_actions')).rejects.toThrow(/permission denied/);
  });
});
