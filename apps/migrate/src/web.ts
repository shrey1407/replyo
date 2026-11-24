import { parseArgs } from 'node:util';
import { listBots, resolveBotHandle, webChat } from '@replyo/core';
import { createLocalKeyring, parseKeyring, type Keyring } from '@replyo/crypto';
import type pg from 'pg';
import type { ManageContext } from './manage.js';

/**
 * The web chat from the command line, until the dashboard's publish screen (Phase 4, D-055):
 *
 *   keys <handle>                                  keys, identity secrets, origins, link page
 *   keys:create <handle> --type publishable|secret [--name <n>]   a secret key is shown once
 *   keys:revoke <handle> <key-id>                  stops the key and the chats it started
 *   identity:rotate <handle> [--now]               a new identity secret (shown once); the old
 *                                                  one works 10 more minutes (--now: not at all)
 *   web:origins <handle> [--add <origin>]… [--remove <origin>]…   where the chat may run
 *   web:on <handle> · web:off <handle>             the bot's web chat, on or off
 */

export const WEB_COMMANDS = [
  'keys',
  'keys:create',
  'keys:revoke',
  'identity:rotate',
  'web:origins',
  'web:on',
  'web:off',
] as const;
export type WebCommand = (typeof WEB_COMMANDS)[number];

export const isWebCommand = (value: string): value is WebCommand =>
  (WEB_COMMANDS as readonly string[]).includes(value);

export interface WebManageContext extends ManageContext {
  /** Identity secrets are stored encrypted; by default the key comes from ENCRYPTION_KEYS. */
  keyring?: Keyring;
  /** Where the link page lives, for `keys`. */
  publicBaseUrl?: string;
}

type UsageErrorClass = new (message: string) => Error;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const date = (value: Date | null) =>
  value ? value.toISOString().slice(0, 16).replace('T', ' ') : '-';

function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [head, ...rows]
    .map((r) =>
      r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}

export async function runWebCommand(
  command: WebCommand,
  argv: string[],
  ctx: WebManageContext,
  UsageError: UsageErrorClass,
): Promise<void> {
  const botByHandle = async (pool: pg.Pool, handle: string | undefined) => {
    if (!handle) throw new UsageError('Name the bot by its handle, e.g. demo-store.');
    const bot = await resolveBotHandle(pool, handle);
    if (!bot) throw new UsageError(`There's no bot with the handle "${handle}". See: bots`);
    return bot;
  };
  const keyring = () => {
    if (ctx.keyring) return ctx.keyring;
    const spec = process.env.ENCRYPTION_KEYS;
    if (!spec) throw new UsageError('identity:rotate needs ENCRYPTION_KEYS (see .env.example).');
    return createLocalKeyring(parseKeyring(spec));
  };
  /** Domain mistakes the owner can fix: just the message. */
  const friendly = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof webChat.WebChatError) throw new UsageError(err.message);
      throw err;
    }
  };

  switch (command) {
    case 'keys': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const keys = await webChat.listApiKeys(db, bot.tenantId, bot.botId);
        const secrets = await webChat.listIdentitySecrets(db, bot.tenantId, bot.botId);
        const row = (await listBots(db, bot.tenantId)).find((b) => b.id === bot.botId);
        ctx.out(
          keys.length === 0
            ? 'No API keys yet. Make one with: keys:create <handle> --type publishable'
            : table(
                ['ID', 'TYPE', 'KEY', 'NAME', 'CREATED', 'LAST USED', 'STATE'],
                keys.map((k) => [
                  k.id,
                  k.kind,
                  k.publishableKey ?? k.label,
                  k.name ?? '-',
                  date(k.createdAt),
                  date(k.lastUsedAt),
                  k.revokedAt
                    ? 'revoked'
                    : k.leakedAt
                      ? 'LEAKED: used from a browser, revoke it'
                      : 'active',
                ]),
              ),
        );
        ctx.out('');
        ctx.out(
          secrets.length === 0
            ? 'Identity secret: none (logged-in users need one: identity:rotate <handle>)'
            : `Identity secret: ${secrets
                .map((s) => (s.current ? s.label : `${s.label} (until ${date(s.expiresAt)})`))
                .join(', ')}`,
        );
        ctx.out(
          `Allowed origins: ${row?.allowedOrigins.length ? row.allowedOrigins.join(', ') : 'none (web:origins <handle> --add https://your-site.example)'}`,
        );
        if (ctx.publicBaseUrl) ctx.out(`Link page: ${ctx.publicBaseUrl}/c/${positionals[0]}`);
      });
      return;
    }

    case 'keys:create': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { type: { type: 'string', default: 'publishable' }, name: { type: 'string' } },
      });
      if (values.type !== 'publishable' && values.type !== 'secret') {
        throw new UsageError('--type is publishable (for web pages) or secret (for servers).');
      }
      const kind = values.type;
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const created = await webChat.createApiKey(db, bot.tenantId, bot.botId, {
          kind,
          name: values.name,
        });
        if (kind === 'publishable') {
          ctx.out(`Publishable key (safe in a web page): ${created.key}`);
          ctx.out('It works only from the allowed origins: see web:origins.');
        } else {
          ctx.out(`Secret key: ${created.key}`);
          ctx.out(
            'Shown once. Keep it in your server’s secrets — never in a web page, an app or git.',
          );
        }
        ctx.out(`Key ID: ${created.info.id}`);
      });
      return;
    }

    case 'keys:revoke': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      const [handle, keyId] = positionals;
      if (!keyId || !UUID.test(keyId)) throw new UsageError('usage: keys:revoke <handle> <key-id>');
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, handle);
        const revoked = await webChat.revokeApiKey(db, bot.tenantId, bot.botId, keyId);
        if (!revoked) throw new UsageError('No such active key for this bot. See: keys <handle>');
        ctx.out(`Revoked ${revoked.label}. Chats it started end now.`);
      });
      return;
    }

    case 'identity:rotate': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { now: { type: 'boolean', default: false } },
      });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const rotated = await webChat.rotateIdentitySecret(db, keyring(), bot.tenantId, bot.botId, {
          graceMs: values.now ? 0 : webChat.IDENTITY_SECRET_GRACE_MS,
        });
        ctx.out(`Identity secret: ${rotated.secret}`);
        ctx.out(
          'Shown once. Your server signs logged-in users with it (HS256); keep it out of web pages and git.',
        );
        ctx.out(
          values.now
            ? 'Older secrets stopped working now.'
            : 'The previous secret, if any, keeps working for 10 minutes.',
        );
      });
      return;
    }

    case 'web:origins': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          add: { type: 'string', multiple: true, default: [] },
          remove: { type: 'string', multiple: true, default: [] },
        },
      });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const origins = await friendly(() =>
          webChat.updateWebOrigins(db, bot.tenantId, bot.botId, {
            add: values.add,
            remove: values.remove,
          }),
        );
        ctx.out(
          origins.length > 0
            ? `Allowed origins: ${origins.join(', ')}`
            : 'No allowed origins: the bubble and publishable keys work on no website yet.',
        );
      });
      return;
    }

    case 'web:on':
    case 'web:off': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        await webChat.setWebChatEnabled(db, bot.tenantId, bot.botId, command === 'web:on');
        ctx.out(
          command === 'web:on' ? 'Web chat is on.' : 'Web chat is off: new chats are refused.',
        );
      });
      return;
    }
  }
}
