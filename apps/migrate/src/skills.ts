import { parseArgs } from 'node:util';
import type pg from 'pg';
import {
  describeSpans,
  getSkillSettings,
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
 */

export const SKILL_COMMANDS = ['hours', 'hours:set', 'hours:clear', 'tickets'] as const;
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
  }
}
