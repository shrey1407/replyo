import { parseArgs } from 'node:util';
import type pg from 'pg';
import {
  connectOrderSource,
  CsvError,
  leadsCsv,
  listLeads,
  listOpenHandoffs,
  setAlertEmail,
  describeSpans,
  disconnectOrderSource,
  formatRupees,
  getSkillSettings,
  importOrderCsv,
  importProductCsv,
  listProducts,
  OrderConnectError,
  orderSourceStatus,
  searchProducts,
  hoursReport,
  listTickets,
  OpeningHours,
  parseWeeklyHours,
  planFor,
  resolveBotHandle,
  setOpeningHours,
  ticketLabel,
} from '@replyo/core';
import { withTenant } from '@replyo/db';
import type { ManageContext } from './manage.js';
import { UsageError } from './manage.js';

/**
 * Skills from the command line (Phase 5), until the dashboard's screens (D-055). Kept apart
 * from manage.ts, which only hands these commands over (docs/TRACKS.md):
 *
 *   hours <handle>                                  the opening hours, and whether it's open now
 *   hours:set <handle> --week "mon-fri 10:00-19:00; sat 10:00-14:00; sun closed"
 *             [--holiday 2026-11-08=Diwali]… [--special "2026-12-31 10:00-14:00 New Year's Eve"]…
 *             [--tz Asia/Kolkata]                   replaces the hours; or --json < hours.json
 *   hours:clear <handle>
 *   tickets <handle> [--all]                         support tickets the AI raised, newest first
 *
 *   orders <handle>                                  where the account's orders come from
 *   orders:connect <handle> --shopify <shop>.myshopify.com
 *                                                    credentials from SHOPIFY_CLIENT_ID and
 *                                                    SHOPIFY_CLIENT_SECRET, or SHOPIFY_ACCESS_TOKEN
 *                                                    (scripts/connect-shopify.sh asks, hidden)
 *   orders:connect <handle> --api https://shop.example/replyo
 *                                                    your own API; prints its secret once
 *   orders:connect <handle> --csv                     orders from CSV uploads
 *   orders:disconnect <handle>
 *   orders:import <handle> [--column number=Order]… < orders.csv
 *   products <handle> [--search <words>]
 *   products:import <handle> [--column price=MRP]… < products.csv
 *
 *   alerts <handle> [--email owner@example.com | --off]
 *                                                    where new-lead and waiting-handoff emails go
 *   leads <handle>                                   leads that gave their details, newest first
 *   leads:export <handle> [--since 2026-11-01] > leads.csv
 *   handoffs <handle>                                chats waiting for a person, with summaries
 *
 * Orders and products belong to the account, so any of its bots' handles works.
 */

export const SKILL_COMMANDS = [
  'hours',
  'hours:set',
  'hours:clear',
  'tickets',
  'orders',
  'orders:connect',
  'orders:disconnect',
  'orders:import',
  'products',
  'products:import',
  'alerts',
  'leads',
  'leads:export',
  'handoffs',
] as const;
export type SkillCommand = (typeof SKILL_COMMANDS)[number];

export const isSkillCommand = (value: string): value is SkillCommand =>
  (SKILL_COMMANDS as readonly string[]).includes(value);

async function botByHandle(pool: pg.Pool, handle: string | undefined) {
  if (!handle) throw new UsageError('Name the bot by its handle, e.g. demo-store.');
  const bot = await resolveBotHandle(pool, handle);
  if (!bot) throw new UsageError(`There's no bot with the handle "${handle}". See: bots`);
  return bot;
}

/** "2026-12-31 10:00-14:00 New Year's Eve" or "2026-12-24 closed Christmas Eve". */
function parseSpecial(text: string) {
  const [date = '', ...rest] = text.trim().split(/\s+/);
  const hours: [string, string][] = [];
  let i = 0;
  if (rest[0]?.toLowerCase() === 'closed') i = 1;
  else {
    for (; i < rest.length; i += 1) {
      const match = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(rest[i]!);
      if (!match) break;
      hours.push([match[1]!.padStart(5, '0'), match[2]!.padStart(5, '0')]);
    }
    if (hours.length === 0) {
      throw new UsageError(
        `--special "${text}": give a date, then times like 10:00-14:00 or "closed".`,
      );
    }
  }
  const name = rest.slice(i).join(' ').trim();
  return { date, hours, ...(name ? { name } : {}) };
}

function readHoursFromFlags(values: {
  week?: string;
  holiday?: string[];
  special?: string[];
  tz?: string;
}): unknown {
  if (!values.week) {
    throw new UsageError('usage: hours:set <handle> --week "mon-fri 10:00-19:00; sun closed" …');
  }
  let weekly;
  try {
    weekly = parseWeeklyHours(values.week);
  } catch (err) {
    throw new UsageError(`--week: ${(err as Error).message}`);
  }
  return {
    ...(values.tz ? { timezone: values.tz } : {}),
    weekly,
    holidays: (values.holiday ?? []).map((item) => {
      const [date = '', ...name] = item.split('=');
      return { date: date.trim(), ...(name.length ? { name: name.join('=').trim() } : {}) };
    }),
    special: (values.special ?? []).map(parseSpecial),
  };
}

/** "--column number=Order ID" → { number: 'Order ID' }. */
function columnMap(items: string[] | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const item of items ?? []) {
    const at = item.indexOf('=');
    if (at <= 0)
      throw new UsageError(`--column takes field=Header, e.g. --column number="Order ID"`);
    map[item.slice(0, at).trim()] = item.slice(at + 1).trim();
  }
  return map;
}

/** What a CSV import says: how many, and the first problems by row. */
function reportImport(
  ctx: ManageContext,
  what: string,
  result: { imported: number; problems: { row: number; reason: string }[] },
) {
  ctx.out(`Imported ${result.imported} ${what}.`);
  if (result.problems.length > 0) {
    ctx.out(`${result.problems.length} problem${result.problems.length === 1 ? '' : 's'}:`);
    for (const p of result.problems.slice(0, 20)) ctx.out(`  row ${p.row}: ${p.reason}`);
    if (result.problems.length > 20) ctx.out(`  … and ${result.problems.length - 20} more`);
  }
}

/** Errors an owner can fix become usage messages. */
async function friendly<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof CsvError || err instanceof OrderConnectError)
      throw new UsageError(err.message);
    throw err;
  }
}

/** Shopify credentials from the environment only, never the command line; then forgotten. */
function shopifyCredentials() {
  const env = process.env;
  const token = env.SHOPIFY_ACCESS_TOKEN;
  const clientId = env.SHOPIFY_CLIENT_ID;
  const clientSecret = env.SHOPIFY_CLIENT_SECRET;
  delete env.SHOPIFY_ACCESS_TOKEN;
  delete env.SHOPIFY_CLIENT_ID;
  delete env.SHOPIFY_CLIENT_SECRET;
  if (clientId && clientSecret) return { clientId, clientSecret };
  if (token) return { accessToken: token };
  throw new UsageError(
    'Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (or SHOPIFY_ACCESS_TOKEN). ' +
      'Easiest: bash scripts/connect-shopify.sh <handle> <shop>.myshopify.com',
  );
}

export async function runSkillCommand(
  command: SkillCommand,
  argv: string[],
  ctx: ManageContext,
): Promise<void> {
  switch (command) {
    case 'hours': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const settings = await withTenant(db, bot.tenantId, (tx) =>
          getSkillSettings(tx, bot.botId),
        );
        if (!settings.hours) return ctx.out('No opening hours yet. Set them with hours:set');
        const report = hoursReport(settings.hours, new Date(), settings.timezone);
        ctx.out(`Time zone: ${report.timezone} · now ${report.now.day} ${report.now.time}`);
        ctx.out(report.open_now ? `Open now, until ${report.closes_at}.` : 'Closed now.');
        if (report.next_opening) {
          ctx.out(
            `Opens next: ${report.next_opening.day} ${report.next_opening.date} at ${report.next_opening.time}`,
          );
        }
        for (const [day, hours] of Object.entries(report.weekly))
          ctx.out(`  ${day.padEnd(10)} ${hours}`);
        for (const h of settings.hours.holidays)
          ctx.out(`  ${h.date}  closed${h.name ? ` (${h.name})` : ''}`);
        for (const s of settings.hours.special) {
          const hours = describeSpans(planFor(settings.hours, s.date).spans);
          ctx.out(`  ${s.date}  ${hours}${s.name ? ` (${s.name})` : ''}`);
        }
      });
      return;
    }

    case 'hours:set': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          week: { type: 'string' },
          holiday: { type: 'string', multiple: true },
          special: { type: 'string', multiple: true },
          tz: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
      });
      let input: unknown;
      if (values.json) {
        const raw = (await (ctx.stdin?.() ?? Promise.resolve(Buffer.alloc(0)))).toString('utf8');
        try {
          input = JSON.parse(raw);
        } catch {
          throw new UsageError('--json: the input on stdin is not valid JSON.');
        }
      } else {
        input = readHoursFromFlags(values);
      }
      const parsed = OpeningHours.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new UsageError(
          `Those hours don't work: ${issue?.path.join('.') || 'hours'}: ${issue?.message}`,
        );
      }
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        await setOpeningHours(db, bot.tenantId, bot.botId, parsed.data);
        ctx.out(
          `Saved the opening hours of ${positionals[0]}. Check them with: hours ${positionals[0]}`,
        );
      });
      return;
    }

    case 'hours:clear': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        await setOpeningHours(db, bot.tenantId, bot.botId, null);
        ctx.out(`Removed the opening hours of ${positionals[0]}.`);
      });
      return;
    }

    case 'tickets': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { all: { type: 'boolean', default: false } },
      });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const tickets = (await listTickets(db, bot.tenantId, bot.botId)).filter(
          (t) => values.all || t.status === 'open',
        );
        if (tickets.length === 0)
          return ctx.out(values.all ? 'No tickets yet.' : 'No open tickets.');
        for (const t of tickets) {
          ctx.out(
            `${ticketLabel(t.number).padEnd(8)} ${t.createdAt.toISOString().slice(0, 16).replace('T', ' ')}  ${t.status.padEnd(6)} ${t.priority.padEnd(6)} ${t.category.padEnd(8)} ${t.summary}`,
          );
        }
      });
      return;
    }

    case 'orders': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const status = await orderSourceStatus(db, bot.tenantId);
        if (!status) {
          return ctx.out(
            'No order source yet. Connect one with orders:connect (Shopify, CSV or your API).',
          );
        }
        const source = { shopify: 'Shopify', csv: 'order CSV', api: 'your own API' }[status.kind];
        ctx.out(`Orders come from: ${source}${status.endpoint ? ` (${status.endpoint})` : ''}`);
        if (status.kind === 'csv') ctx.out(`Imported orders: ${status.importedOrders}`);
        ctx.out(
          status.status === 'active'
            ? 'Working.'
            : `Not working: ${status.lastError ?? 'refused'}. Reconnect with orders:connect.`,
        );
      });
      return;
    }

    case 'orders:connect': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { shopify: { type: 'string' }, api: { type: 'string' }, csv: { type: 'boolean' } },
      });
      const chosen = [values.shopify, values.api, values.csv].filter(Boolean).length;
      if (chosen !== 1) {
        throw new UsageError(
          'usage: orders:connect <handle> --shopify <shop> | --api <url> | --csv',
        );
      }
      const input = values.shopify
        ? { kind: 'shopify' as const, shop: values.shopify, credentials: shopifyCredentials() }
        : values.api
          ? { kind: 'api' as const, endpoint: values.api }
          : { kind: 'csv' as const };
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const connected = await friendly(() =>
          connectOrderSource(db, bot.tenantId, input, ctx.skillServices?.() ?? {}),
        );
        if (connected.kind === 'shopify') {
          ctx.out(`Connected Shopify: ${connected.shopName ?? ''}. Orders are read live.`);
        } else if (connected.kind === 'csv') {
          ctx.out('Orders now come from CSV uploads: orders:import <handle> < orders.csv');
        } else {
          // Shown once, on purpose: only the encrypted copy is kept.
          ctx.out('Connected your own API. Its signing secret, shown only now:');
          ctx.out(`  ${connected.secret}`);
          ctx.out('Put it on your server, and check every request as the README shows.');
        }
      });
      return;
    }

    case 'orders:disconnect': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const removed = await disconnectOrderSource(db, bot.tenantId);
        ctx.out(
          removed
            ? 'Disconnected: the bots can no longer look up orders.'
            : 'Nothing was connected.',
        );
      });
      return;
    }

    case 'orders:import':
    case 'products:import': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { column: { type: 'string', multiple: true } },
      });
      const columns = columnMap(values.column);
      const bytes = await (ctx.stdin ?? (() => Promise.resolve(Buffer.alloc(0))))();
      if (bytes.length === 0)
        throw new UsageError(`Pipe the CSV in: ${command} <handle> < file.csv`);
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        if (command === 'products:import') {
          const result = await friendly(() => importProductCsv(db, bot.tenantId, bytes, columns));
          return reportImport(ctx, 'products', result);
        }
        const pepper = ctx.skillServices?.().pepper;
        if (!pepper) throw new UsageError('Importing orders needs IDENTITY_HASH_PEPPER.');
        const result = await friendly(() =>
          importOrderCsv(db, bot.tenantId, bytes, { pepper, columns }),
        );
        reportImport(ctx, 'orders (customers kept only as keyed hashes)', result);
      });
      return;
    }

    case 'products': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { search: { type: 'string' } },
      });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const rows = values.search
          ? await searchProducts(db, bot.tenantId, { text: values.search, limit: 20 })
          : await listProducts(db, bot.tenantId);
        if (rows.length === 0) return ctx.out('No products. Import them with products:import');
        for (const p of rows) {
          ctx.out(
            `${formatRupees(p.pricePaise).padStart(10)}  ${p.inStock ? 'in stock ' : 'sold out '} ${p.sku ? `[${p.sku}] ` : ''}${p.name}`,
          );
        }
      });
      return;
    }

    case 'alerts': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { email: { type: 'string' }, off: { type: 'boolean', default: false } },
      });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        if (values.email !== undefined || values.off) {
          let saved: string | null;
          try {
            saved = await setAlertEmail(
              db,
              bot.tenantId,
              bot.botId,
              values.off ? null : values.email!,
            );
          } catch (err) {
            throw new UsageError((err as Error).message);
          }
          return ctx.out(saved ? `Alerts go to ${saved}.` : 'Alerts are off.');
        }
        const settings = await withTenant(db, bot.tenantId, (tx) =>
          getSkillSettings(tx, bot.botId),
        );
        ctx.out(
          settings.alertEmail
            ? `Alerts go to ${settings.alertEmail}: new leads, and chats waiting 15 minutes for a person.`
            : 'No alert email. Set one with: alerts <handle> --email you@example.com',
        );
      });
      return;
    }

    case 'leads':
    case 'leads:export': {
      const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { since: { type: 'string' } },
      });
      const since = values.since ? new Date(`${values.since}T00:00:00Z`) : undefined;
      if (since && Number.isNaN(since.getTime()))
        throw new UsageError('--since takes a date like 2026-11-01');
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const rows = await listLeads(db, bot.tenantId, bot.botId, since ? { since } : {});
        if (command === 'leads:export') return ctx.out(leadsCsv(rows).trimEnd());
        if (rows.length === 0) return ctx.out('No leads yet.');
        for (const lead of rows.slice(0, 50)) {
          ctx.out(
            `${lead.consentedAt.toISOString().slice(0, 16).replace('T', ' ')}  ${(lead.name ?? '-').padEnd(20)} ${(lead.phone ?? '-').padEnd(15)} ${lead.email ?? '-'}  ${lead.interest ?? ''}`,
          );
        }
        if (rows.length > 50) ctx.out(`… and ${rows.length - 50} more: leads:export`);
      });
      return;
    }

    case 'handoffs': {
      const { positionals } = parseArgs({ args: argv, allowPositionals: true });
      await ctx.withAppDb(async (db, pool) => {
        const bot = await botByHandle(pool, positionals[0]);
        const open = await listOpenHandoffs(db, bot.tenantId, bot.botId);
        if (open.length === 0) return ctx.out('Nobody is waiting for a person.');
        for (const h of open) {
          ctx.out(
            `${h.createdAt.toISOString().slice(0, 16).replace('T', ' ')}  ${h.reason.padEnd(12)} ${h.alertedAt ? 'owner emailed' : ''}  ${h.conversationId}`,
          );
          if (h.summary) ctx.out(`    ${h.summary}`);
        }
      });
      return;
    }
  }
}
