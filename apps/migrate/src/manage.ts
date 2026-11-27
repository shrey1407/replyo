import { parseArgs } from 'node:util';
import type pg from 'pg';
import type { APP_ENVS } from '@replyo/config';
import {
  addFaqs,
  addFileSource,
  addTextSource,
  addWebsiteSource,
  answerGap,
  botProfile,
  closeGap,
  composeAnswer,
  createBot,
  FILE_LIMITS,
  getBot,
  listBots,
  listGaps,
  listSources,
  redactSensitive,
  removeSource,
  resolveBotHandle,
  resyncSource,
  SOURCE_LIMITS,
  updateBot,
  type AnswerDependencies,
  type BotTemplate,
  type Source,
  type ToolServices,
} from '@replyo/core';
import { DEMO_TENANTS, withTenant, type Db } from '@replyo/db';
import { createProducerConnection, createQueues, enqueueIngest } from '@replyo/queue';
import { ACCOUNT_COMMANDS, AccountUsageError, runAccountCommand } from './accounts.js';
import { isSkillCommand, runSkillCommand, SKILL_COMMANDS } from './skills.js';
import { isWebCommand, runWebCommand, WEB_COMMANDS } from './web.js';

/**
 * Bots and their content from the command line — the stand-in for the dashboard until Phase 4
 * (D-055). `pnpm replyo <command>` (scripts/replyo.mjs) runs these in a one-off container and
 * pipes files in:
 *
 *   bots [--account <id>]                         the demo accounts' bots, or one account's
 *   bot:create --name <n> [--type qa|support|leads|custom] [--handle <h>] [--account <id>]
 *   bot:set <handle> [--name] [--type] [--language auto|en|hi] [--status draft|live|paused]
 *           [--contact] [--description] [--instructions] [--tone] [--greeting]
 *           [--grounded true|false] [--budget <US$ a day>]
 *   content:list <handle>
 *   content:text <handle> --title <t> [--text <t>]   the text, or stdin
 *   content:file <handle> --name <file name>          the file's bytes on stdin
 *   content:url <handle> <url>
 *   content:faq <handle> --question <q> --answer <a>
 *   content:resync <handle> <source-id>
 *   content:remove <handle> <source-id>
 *   ask <handle> <question>                      try a question: what search found, the answer
 *   gaps <handle>                                questions the bot couldn't answer, most asked first
 *   gaps:answer <handle> <gap-id> --answer <a>   turns one into a Q&A pair, and closes it
 *   gaps:dismiss <handle> <gap-id>
 *
 * Adding content saves it and queues its reading; the command then waits for the result
 * (--no-wait to skip). Without Redis, the reconciler reads it within about two minutes.
 *
 * These, and the web, account and skill commands they hand over to, run only on a local or
 * test stack (DEVELOPER_ENVS): they reach any account and leave no record of who ran them.
 */

export const MANAGE_COMMANDS = [
  'bots',
  'bot:create',
  'bot:set',
  'content:list',
  'content:text',
  'content:file',
  'content:url',
  'content:faq',
  'content:resync',
  'content:remove',
  'ask',
  'gaps',
  'gaps:answer',
  'gaps:dismiss',
  // The web chat's keys, identity secrets and origins (Phase 3): web.ts.
  ...WEB_COMMANDS,
  // Accounts and invitations (Phase 4): accounts.ts.
  ...ACCOUNT_COMMANDS,
  // Skills (Phase 5): hours, tickets, orders, products, leads — in skills.ts.
  ...SKILL_COMMANDS,
] as const;
export type ManageCommand = (typeof MANAGE_COMMANDS)[number];

export const isManageCommand = (value: string): value is ManageCommand =>
  (MANAGE_COMMANDS as readonly string[]).includes(value);

/** A mistake in how the command was called; the message says how to call it. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface ManageContext {
  /** APP_ENV: these commands run only on a local or test stack (DEVELOPER_ENVS). */
  appEnv: (typeof APP_ENVS)[number];
  withAppDb<T>(work: (db: Db, pool: pg.Pool) => Promise<T>): Promise<T>;
  redisUrl?: string;
  out(line: string): void;
  /** Reads stdin; tests pass their own. */
  stdin?: () => Promise<Buffer>;
  /** The AI, for `ask`; made only when needed. */
  answerDependencies?: (db: Db) => AnswerDependencies;
  /** Keys, pepper and Shopify's address, for the skills' commands (skills.ts). */
  skillServices?: () => ToolServices;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAIT_MS = 3 * 60_000;

function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [head, ...rows]
    .map((r) =>
      r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}

async function readStdin(maxBytes: number): Promise<Buffer> {
  if (process.stdin.isTTY) throw new UsageError('Pipe the content in, e.g. … < menu.pdf');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > maxBytes) {
      throw new UsageError(`That's too big: the limit is ${maxBytes / 1024 / 1024} MB.`);
    }
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function botByHandle(pool: pg.Pool, handle: string | undefined) {
  if (!handle) throw new UsageError('Name the bot by its handle, e.g. demo-store.');
  const bot = await resolveBotHandle(pool, handle);
  if (!bot) throw new UsageError(`There's no bot with the handle "${handle}". See: bots`);
  return bot;
}

/** Queues the sources' reading. False when Redis isn't reachable: the reconciler will. */
export async function queueReads(
  redisUrl: string | undefined,
  sources: Source[],
): Promise<boolean> {
  if (!redisUrl || sources.length === 0) return false;
  const redis = createProducerConnection(redisUrl);
  redis.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('redis timeout')), 5_000);
      redis.once('ready', () => (clearTimeout(timer), resolve()));
    });
    const queues = createQueues(redis);
    try {
      for (const source of sources) {
        await enqueueIngest(queues, {
          tenantId: source.tenantId,
          sourceId: source.id,
          revision: source.revision,
        });
      }
    } finally {
      await queues.close();
    }
    return true;
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function describeSource(source: Source): string {
  const { chunks = 0, pages, unreadablePages } = source.stats;
  return (
    count(chunks, 'piece', 'pieces') +
    (pages ? ` from ${count(pages, 'page', 'pages')}` : '') +
    (unreadablePages
      ? ` (${count(unreadablePages, 'page', 'pages')} left out: the text comes out garbled)`
      : '')
  );
}

/** Saved: queue it, and (unless told not to) wait to say how the reading went. */
async function afterSave(
  ctx: ManageContext,
  db: Db,
  source: Source,
  options: { wait: boolean; verb?: string },
): Promise<void> {
  const queued = await queueReads(ctx.redisUrl, [source]);
  ctx.out(`${options.verb ?? 'Saved'} "${source.title}" (${source.kind}, ${source.id}).`);
  if (!queued) ctx.out('The worker will read it within about two minutes.');
  if (!options.wait) return;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const current = (await listSources(db, source.tenantId, source.botId)).find(
      (s) => s.id === source.id,
    );
    if (!current) return ctx.out('It was removed meanwhile.');
    if (current.status === 'ready' && current.revision >= source.revision) {
      return ctx.out(`Ready: ${describeSource(current)}.`);
    }
    if (current.status === 'failed') {
      process.exitCode = 1;
      return ctx.out(`Failed: ${current.error ?? 'unknown error'}`);
    }
    if (Date.now() > deadline) {
      return ctx.out('Still reading. Check later with: content:list');
    }
  }
}

/**
 * Where these commands may run. They reach any account by a bot's handle or an account ID, as
 * the app's role, with no operator's name and no line in operator_actions: conveniences for a
 * developer's own stack. Elsewhere, people use the dashboard and Replyo's operators the
 * admin:… commands (D-109), which need --as and write every use down.
 */
export const DEVELOPER_ENVS: readonly string[] = ['local', 'test'];

export async function runManageCommand(
  command: ManageCommand,
  argv: string[],
  ctx: ManageContext,
): Promise<void> {
  if (!DEVELOPER_ENVS.includes(ctx.appEnv)) {
    throw new UsageError(
      `${command} runs only when APP_ENV is local or test: it acts on any account with no ` +
        'record of who did it. Use the dashboard, or the operator commands (admin:accounts, ' +
        'admin:usage, admin:suspend… with --as <you>), which write every use down.',
    );
  }
  if (isWebCommand(command)) return runWebCommand(command, argv, ctx, UsageError);
  const stdin = ctx.stdin ?? (() => readStdin(FILE_LIMITS.maxBytes));
  if (isSkillCommand(command)) return runSkillCommand(command, argv, { ...ctx, stdin });
  const wait = { type: 'boolean', default: true } as const;
  switch (command) {
    case 'bots': {
      const { values } = parseArgs({ args: argv, options: { account: { type: 'string' } } });
      if (values.account && !UUID.test(values.account)) {
        throw new UsageError('--account takes an account ID (a UUID).');
      }
      const accounts = values.account ? [values.account] : DEMO_TENANTS.map((t) => t.id);
      await ctx.withAppDb(async (db) => {
        const rows: string[][] = [];
        for (const tenantId of accounts) {
          for (const bot of await listBots(db, tenantId)) {
            const sources = await listSources(db, tenantId, bot.id);
            rows.push([bot.handle, bot.template, bot.status, String(sources.length), bot.name]);
          }
        }
        ctx.out(table(['HANDLE', 'TYPE', 'STATUS', 'SOURCES', 'NAME'], rows));
      });
      return;
    }

    case 'bot:create': {
      const { values } = parseArgs({
        args: argv,
        options: {
          name: { type: 'string' },
          type: { type: 'string', default: 'qa' },
          handle: { type: 'string' },
          account: { type: 'string', default: DEMO_TENANTS[0].id },
        },
      });
      if (!values.name) throw new UsageError('usage: bot:create --name <name> [--type qa|…]');
      if (!UUID.test(values.account)) throw new UsageError('--account takes an account ID.');
      await ctx.withAppDb(async (db) => {
        const bot = await createBot(db, values.account, {
          name: values.name!,
          template: values.type as BotTemplate,
          ...(values.handle ? { handle: values.handle } : {}),
        });
        ctx.out(`Created ${bot.handle} (${bot.template}, ${bot.id}). Teach it with content:…`);
      });
      return;
    }

    case 'bot:set': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          name: { type: 'string' },
          type: { type: 'string' },
          language: { type: 'string' },
          status: { type: 'string' },
          contact: { type: 'string' },
          description: { type: 'string' },
          instructions: { type: 'string' },
          tone: { type: 'string' },
          greeting: { type: 'string' },
          grounded: { type: 'string' },
          budget: { type: 'string' },
        },
      });
      const patch: Record<string, unknown> = {};
      const copy = {
        name: 'name',
        type: 'template',
        language: 'language',
        status: 'status',
        contact: 'fallbackContact',
        description: 'description',
        instructions: 'instructions',
        tone: 'tone',
        greeting: 'greeting',
      } as const;
      for (const [option, field] of Object.entries(copy)) {
        const value = values[option as keyof typeof copy];
        if (value !== undefined) patch[field] = value === '' ? null : value;
      }
      if (values.grounded !== undefined) {
        if (!['true', 'false'].includes(values.grounded)) {
          throw new UsageError('--grounded takes true or false.');
        }
        patch.grounded = values.grounded === 'true';
      }
      if (values.budget !== undefined) {
        const usd = Number(values.budget);
        if (!Number.isFinite(usd) || usd < 0) throw new UsageError('--budget takes US$ a day.');
        patch.dailyBudgetMicroUsd = Math.round(usd * 1_000_000);
      }
      if (Object.keys(patch).length === 0) {
        throw new UsageError('usage: bot:set <handle> --name … (see the list of options)');
      }
      await ctx.withAppDb(async (db, pool) => {
        const target = await botByHandle(pool, positionals[0]);
        const bot = await updateBot(db, target.tenantId, target.botId, patch);
        ctx.out(`Updated ${bot.handle}: ${Object.keys(patch).join(', ')}.`);
      });
      return;
    }

    case 'content:list': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const sources = await listSources(db, bot.tenantId, bot.botId);
        if (sources.length === 0) return ctx.out('No content yet. Add some with content:…');
        ctx.out(
          table(
            ['ID', 'KIND', 'STATUS', 'PIECES', 'TITLE'],
            sources.map((s) => [
              s.id,
              s.kind,
              s.status,
              s.status === 'ready' ? String(s.stats.chunks ?? 0) : '-',
              s.title + (s.error ? `\n${''.padEnd(36)}  ↳ ${s.error}` : ''),
            ]),
          ),
        );
      });
      return;
    }

    case 'content:text': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { title: { type: 'string' }, text: { type: 'string' }, wait },
        allowNegative: true,
      });
      if (!values.title) throw new UsageError('usage: content:text <handle> --title <t> < file');
      const text =
        values.text ?? (await stdin()).toString('utf8').slice(0, SOURCE_LIMITS.maxTextChars + 1);
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const source = await addTextSource(db, bot.tenantId, bot.botId, {
          title: values.title!,
          text,
        });
        await afterSave(ctx, db, source, values);
      });
      return;
    }

    case 'content:file': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { name: { type: 'string' }, wait },
        allowNegative: true,
      });
      if (!values.name) throw new UsageError('usage: content:file <handle> --name <file> < file');
      const bytes = await stdin();
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const source = await addFileSource(db, bot.tenantId, bot.botId, {
          fileName: values.name!,
          bytes,
        });
        await afterSave(ctx, db, source, values);
      });
      return;
    }

    case 'content:url': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { wait },
        allowNegative: true,
      });
      if (!positionals[1]) throw new UsageError('usage: content:url <handle> <url>');
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const source = await addWebsiteSource(db, bot.tenantId, bot.botId, {
          url: positionals[1]!,
        });
        await afterSave(ctx, db, source, values);
      });
      return;
    }

    case 'content:faq': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { question: { type: 'string' }, answer: { type: 'string' }, wait },
        allowNegative: true,
      });
      if (!values.question || !values.answer) {
        throw new UsageError('usage: content:faq <handle> --question <q> --answer <a>');
      }
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const source = await addFaqs(db, bot.tenantId, bot.botId, [
          { question: values.question!, answer: values.answer! },
        ]);
        await afterSave(ctx, db, source, values);
      });
      return;
    }

    case 'content:resync':
    case 'content:remove': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { wait },
        allowNegative: true,
      });
      if (!positionals[1]) throw new UsageError(`usage: ${command} <handle> <source-id>`);
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const owned = (await listSources(db, bot.tenantId, bot.botId)).find(
          (s) => s.id === positionals[1],
        );
        if (!owned) throw new UsageError(`${positionals[0]} has no source ${positionals[1]}.`);
        if (command === 'content:remove') {
          await removeSource(db, bot.tenantId, owned.id);
          return ctx.out(`Removed "${owned.title}" and its pieces.`);
        }
        const source = await resyncSource(db, bot.tenantId, owned.id);
        await afterSave(ctx, db, source, { ...values, verb: 'Reading again' });
      });
      return;
    }

    case 'ask': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      const [handle, ...words] = positionals;
      const question = words.join(' ').trim();
      if (!question) throw new UsageError('usage: ask <handle> "<question>"');
      if (!ctx.answerDependencies) throw new UsageError('ask needs the AI settings.');
      await ctx.withAppDb(async (db, pool) => {
        const target = await botByHandle(pool, handle);
        const bot = await withTenant(db, target.tenantId, (tx) => getBot(tx, target.botId));
        const sources = await listSources(db, target.tenantId, target.botId);
        const outcome = await composeAnswer(ctx.answerDependencies!(db), {
          tenantId: target.tenantId,
          botId: target.botId,
          bot: botProfile(bot!),
          channel: 'web',
          history: [],
          latest: [{ from: 'customer', kind: 'text', text: redactSensitive(question) }],
          hasContent: sources.some((s) => s.status === 'ready'),
        });
        const u = outcome.understanding;
        if (u) ctx.out(`Understood: "${u.search_query_en}" (${u.intent}, ${u.language})`);
        if (outcome.hits.length > 0) {
          ctx.out('Found:');
          outcome.hits.forEach((hit, i) => {
            const similarity = hit.similarity === null ? ' -  ' : hit.similarity.toFixed(2);
            ctx.out(`  K${i + 1}  ${similarity}  ${hit.titlePath}`);
          });
        }
        const d = outcome.decision;
        if (!d) {
          process.exitCode = 1;
          return ctx.out(`The AI failed: ${outcome.failure?.kind ?? 'unknown'}`);
        }
        if (d.needs_human)
          return ctx.out('Answer: (hands the chat to a person, or shares the contact)');
        if (d.no_reply) return ctx.out('Answer: (no reply needed)');
        ctx.out(`Answer: ${outcome.reply}`);
        if (outcome.sources.length > 0) {
          ctx.out(`Sources: ${outcome.sources.map((s) => s.title).join(', ')}`);
        }
        if (outcome.effects?.used.length) ctx.out(`Tools: ${outcome.effects.used.join(', ')}`);
        if (d.not_sure) ctx.out('Not sure: in a chat, this question goes on the gap list.');
      });
      return;
    }

    case 'gaps': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const gaps = await listGaps(db, bot.tenantId, bot.botId);
        if (gaps.length === 0)
          return ctx.out('No open questions: the bot could answer everything.');
        ctx.out(
          table(
            ['ID', 'ASKED', 'LAST ASKED', 'QUESTION'],
            gaps.map((g) => [
              g.id,
              String(g.timesAsked),
              g.lastAskedAt.toISOString().slice(0, 10),
              g.question,
            ]),
          ),
        );
      });
      return;
    }

    case 'gaps:answer':
    case 'gaps:dismiss': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { answer: { type: 'string' }, wait },
        allowNegative: true,
      });
      if (!positionals[1] || (command === 'gaps:answer' && !values.answer)) {
        throw new UsageError(
          command === 'gaps:answer'
            ? 'usage: gaps:answer <handle> <gap-id> --answer "<answer>"'
            : 'usage: gaps:dismiss <handle> <gap-id>',
        );
      }
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const gap = (await listGaps(db, bot.tenantId, bot.botId, 1_000)).find(
          (g) => g.id === positionals[1],
        );
        if (!gap) throw new UsageError(`${positionals[0]} has no open question ${positionals[1]}.`);
        if (command === 'gaps:dismiss') {
          await closeGap(db, bot.tenantId, gap.id, 'dismissed');
          return ctx.out('Dismissed.');
        }
        const source = await answerGap(db, bot.tenantId, gap.id, values.answer!);
        await afterSave(ctx, db, source, { ...values, verb: 'Answered, as a Q&A pair in' });
      });
      return;
    }

    default:
      return runAccountCommand(command, argv, ctx).catch((err: unknown) => {
        throw err instanceof AccountUsageError ? new UsageError(err.message) : err;
      });
  }
}
