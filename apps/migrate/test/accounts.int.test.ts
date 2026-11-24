/**
 * `pnpm replyo invite`: how the first owner of an account gets in (accounts by invitation).
 */
import { randomBytes } from 'node:crypto';
import { createMemoryMailer, findInvitation, listOpenInvitations } from '@replyo/core';
import { createDb, createPool, type Db } from '@replyo/db';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { AccountUsageError, runAccountCommand } from '../src/accounts.js';

const pool = createPool(testUrls.app, { applicationName: 'test-cli', max: 2, onError: () => {} });
const db = createDb(pool);
afterAll(() => pool.end());

function context() {
  const lines: string[] = [];
  const mailer = createMemoryMailer();
  return {
    lines,
    mailer,
    ctx: {
      withAppDb: <T>(work: (db: Db, pool: pg.Pool) => Promise<T>) => work(db, pool),
      out: (line: string) => void lines.push(line),
      mailer,
      dashboardUrl: 'http://localhost:3200',
    },
  };
}

describe('invite', () => {
  it('creates an account and emails its first owner a one-time link', async () => {
    const { ctx, lines, mailer } = context();
    const email = `owner-${randomBytes(4).toString('hex')}@example.com`;
    await runAccountCommand('invite', ['--email', email, '--new-account', 'Chai Point'], ctx);

    expect(lines.join('\n')).toMatch(/Created the account Chai Point/);
    expect(lines.join('\n')).toMatch(new RegExp(`Invited ${email} as owner`));
    // The link is only in the email, never printed.
    const sent = mailer.sent[0]!;
    expect(sent.to).toBe(email);
    const token = /#token=([A-Za-z0-9_-]+)/.exec(sent.text)![1]!;
    expect(lines.join('\n')).not.toContain(token);
    expect(sent.text).toContain('http://localhost:3200/invite#token=');

    const found = await findInvitation(pool, token);
    expect(found).toMatchObject({ accountName: 'Chai Point', email, role: 'owner', state: 'open' });
    const open = await listOpenInvitations(db, found!.tenantId);
    expect(open).toHaveLength(1);
  });

  it('invites to an existing account, with a role', async () => {
    const first = context();
    await runAccountCommand(
      'invite',
      ['--email', `a-${randomBytes(4).toString('hex')}@example.com`, '--new-account', 'Two'],
      first.ctx,
    );
    const tenantId = /\(([0-9a-f-]{36})\)/.exec(first.lines[0]!)![1]!;
    const second = context();
    await runAccountCommand(
      'invite',
      [
        '--email',
        `b-${randomBytes(4).toString('hex')}@example.com`,
        '--account',
        tenantId,
        '--role',
        'agent',
      ],
      second.ctx,
    );
    expect(second.lines.join('\n')).toMatch(/as agent/);
    expect(await listOpenInvitations(db, tenantId)).toHaveLength(2);
  });

  it('explains how to call it', async () => {
    const { ctx } = context();
    await expect(
      runAccountCommand('invite', ['--email', 'x@example.com'], ctx),
    ).rejects.toBeInstanceOf(AccountUsageError);
    await expect(
      runAccountCommand('invite', ['--email', 'not-an-email', '--new-account', 'X'], ctx),
    ).rejects.toThrow(/email/);
  });
});
