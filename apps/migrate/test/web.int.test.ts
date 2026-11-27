/**
 * The web chat's command-line commands (D-055 until the dashboard): keys shown once, identity
 * secrets, allowed origins, and the web chat switched on and off.
 */
import { randomBytes } from 'node:crypto';
import { listBots, webChat } from '@replyo/core';
import { createLocalKeyring } from '@replyo/crypto';
import { createDb, createPool } from '@replyo/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { runManageCommand, UsageError } from '../src/manage.js';

const pool = createPool(testUrls.app, { applicationName: 'test-cli', max: 2, onError: () => {} });
const db = createDb(pool);
const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));
let handle: string;
let tenantId: string;
let lines: string[] = [];

const run = async (command: Parameters<typeof runManageCommand>[0], ...argv: string[]) => {
  lines = [];
  await runManageCommand(command, argv, {
    appEnv: 'test',
    withAppDb: (work) => work(db, pool),
    out: (line) => void lines.push(line),
    keyring,
  } as Parameters<typeof runManageCommand>[2]);
  return lines.join('\n');
};

beforeAll(async () => {
  tenantId = await createTestTenant(db, 'CLI Shop');
  handle = (await listBots(db, tenantId))[0]!.handle;
});
afterAll(async () => {
  await pool.end();
});

describe('keys and identity secrets from the command line', () => {
  it('shows a secret key once; the list only ever shows its last characters', async () => {
    const created = await run('keys:create', handle, '--type', 'secret', '--name', 'Orders');
    const key = /Secret key: (sk_\S+)/.exec(created)![1]!;
    expect(created).toMatch(/Shown once/);
    const listed = await run('keys', handle);
    expect(listed).not.toContain(key);
    expect(listed).toContain(`sk_…${key.slice(-4)}`);
    expect(listed).toMatch(/Identity secret: none/);
  });

  it('prints a publishable key, which is public, in the list too', async () => {
    const created = await run('keys:create', handle);
    const key = /(pk_\S+)/.exec(created)![1]!;
    expect(await run('keys', handle)).toContain(key);
  });

  it('revokes a key by its ID', async () => {
    const created = await run('keys:create', handle, '--type', 'secret');
    const id = /Key ID: (\S+)/.exec(created)![1]!;
    expect(await run('keys:revoke', handle, id)).toMatch(/Revoked sk_…/);
    await expect(run('keys:revoke', handle, id)).rejects.toBeInstanceOf(UsageError);
  });

  it('rotates the identity secret, and the old one stays valid for a while', async () => {
    const first = /Identity secret: (idsec_\S+)/.exec(await run('identity:rotate', handle))![1]!;
    const second = await run('identity:rotate', handle);
    expect(second).toMatch(/keeps working for 10 minutes/);
    const listed = await run('keys', handle);
    expect(listed).toContain(`idsec_…${first.slice(-4)} (until`);
    expect(listed).not.toContain(first);
    expect(await run('identity:rotate', handle, '--now')).toMatch(/stopped working now/);
  });

  it('sets allowed origins, refusing anything that is not one', async () => {
    expect(
      await run(
        'web:origins',
        handle,
        '--add',
        'https://shop.example/',
        '--add',
        'http://localhost:3100',
      ),
    ).toBe('Allowed origins: https://shop.example, http://localhost:3100');
    await expect(run('web:origins', handle, '--add', 'https://shop.example/cart')).rejects.toThrow(
      /isn't an origin/,
    );
    expect(await run('web:origins', handle, '--remove', 'http://localhost:3100')).toBe(
      'Allowed origins: https://shop.example',
    );
  });

  it('switches the web chat off and on', async () => {
    expect(await run('web:off', handle)).toMatch(/off/);
    await expect(
      webChat.startWebSession(db, {
        tenantId,
        botId: tenantId,
        identity: { kind: 'visitor', visitorId: 'v'.repeat(22) },
      }),
    ).rejects.toMatchObject({ code: 'web_chat_off' });
    expect(await run('web:on', handle)).toMatch(/on/);
  });

  it('explains mistakes', async () => {
    await expect(run('keys:create', handle, '--type', 'admin')).rejects.toBeInstanceOf(UsageError);
    await expect(run('keys', 'no-such-bot-xyz')).rejects.toThrow(/no bot with the handle/);
  });
});

describe('outside a local or test stack', () => {
  it('refuses the developer commands before they touch anything, pointing at admin:…', async () => {
    const before = await webChat.listApiKeys(db, tenantId, (await listBots(db, tenantId))[0]!.id);
    const asProduction = (command: Parameters<typeof runManageCommand>[0], ...argv: string[]) =>
      runManageCommand(command, argv, {
        appEnv: 'production',
        withAppDb: () => Promise.reject(new Error('the database must not be reached')),
        out: () => undefined,
        keyring,
      } as Parameters<typeof runManageCommand>[2]);
    for (const [command, ...argv] of [
      ['keys:create', handle, '--type', 'secret'],
      ['leads:export', handle],
      ['tickets', handle],
      ['invite', '--email', 'x@example.com', '--account', tenantId, '--role', 'owner'],
    ] as const) {
      await expect(asProduction(command, ...argv)).rejects.toThrow(
        new RegExp(`^${command} runs only when APP_ENV is local or test: .*admin:accounts`),
      );
    }
    const after = await webChat.listApiKeys(db, tenantId, (await listBots(db, tenantId))[0]!.id);
    expect(after).toHaveLength(before.length);
  });
});
