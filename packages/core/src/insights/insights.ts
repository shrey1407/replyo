import { withTenant, type Db } from '@replyo/db';
import { sql, type SQL } from 'drizzle-orm';
import { csvCell } from '../skills/leads.js';
import {
  accountDays,
  addDays,
  aiReplySent,
  costsSql,
  factsSql,
  notTestChat,
  startOf,
} from './rollups.js';

/**
 * Insights and costs, read (Phase 6, D-112, D-113): the rollups for the days they cover, the
 * same numbers worked out live for the rest (rollups.ts). Every figure has a plain definition,
 * shown on the page (INSIGHT_DEFINITIONS), and can be downloaded as a CSV that a spreadsheet
 * can't mistake for formulas (T-86).
 */

export const CHANNEL_TYPES = ['telegram', 'whatsapp', 'web'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

export interface InsightsQuery {
  /** The last n days, today included: 7, 30 or 90. */
  days: number;
  botId?: string;
  channel?: ChannelType;
}

export const INSIGHT_DEFINITIONS = {
  conversations:
    'A conversation counts once for each day a customer wrote in it (days end at midnight in the account’s time zone). Test chats don’t count.',
  aiAlone: 'The AI replied that day and nobody handed the chat to a person.',
  handedOff: 'The chat was handed to a person that day (asked for, or the bot decided).',
  unanswered: 'Nobody replied that day after the customer’s first message.',
  firstReply:
    'From the customer’s first message of the day to the first reply after it (AI or a person). The median is the middle one; 90th percentile: 9 in 10 were faster.',
  pickup: 'From a handoff to a person on the team taking the chat.',
  topQuestions: 'The AI’s short label for what each customer asked (greetings and thanks aside).',
  unansweredQuestions:
    'Questions the bots couldn’t answer from their content, asked in the period.',
  leads: 'Details a lead-capture bot saved with the person’s agreement, by day.',
  telegramConsent:
    'Telegram customers shown the notice in the period, and how many agreed before the AI answered them.',
  helpful: 'Web chat visitors’ 👍 and 👎 on the AI’s answers.',
  aiDrafts:
    'Replies from the team that started as an AI draft in the inbox, and how much of the draft they changed before sending, on average: 0% sent as the AI wrote it, 100% rewritten.',
} as const;

interface Metrics {
  conversations: number;
  aiAlone: number;
  handedOff: number;
  unanswered: number;
  firstReplyMedianSeconds: number | null;
  firstReplyP90Seconds: number | null;
  pickupMedianSeconds: number | null;
  pickupP90Seconds: number | null;
}

const METRICS = sql`
  count(*)::int AS conversations,
  count(*) FILTER (WHERE ai_replies > 0 AND NOT handed_off)::int AS ai_alone,
  count(*) FILTER (WHERE handed_off)::int AS handed_off,
  count(*) FILTER (WHERE first_reply_seconds IS NULL)::int AS unanswered,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY first_reply_seconds) AS reply_p50,
  percentile_cont(0.9) WITHIN GROUP (ORDER BY first_reply_seconds) AS reply_p90,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_seconds) AS pickup_p50,
  percentile_cont(0.9) WITHIN GROUP (ORDER BY pickup_seconds) AS pickup_p90`;

type MetricsRow = {
  conversations: number;
  ai_alone: number;
  handed_off: number;
  unanswered: number;
  reply_p50: number | string | null;
  reply_p90: number | string | null;
  pickup_p50: number | string | null;
  pickup_p90: number | string | null;
};

const seconds = (value: number | string | null) =>
  value === null ? null : Math.round(Number(value) * 10) / 10;
const toMetrics = (r: MetricsRow): Metrics => ({
  conversations: r.conversations,
  aiAlone: r.ai_alone,
  handedOff: r.handed_off,
  unanswered: r.unanswered,
  firstReplyMedianSeconds: seconds(r.reply_p50),
  firstReplyP90Seconds: seconds(r.reply_p90),
  pickupMedianSeconds: seconds(r.pickup_p50),
  pickupP90Seconds: seconds(r.pickup_p90),
});

const clampDays = (days: number) => (days === 7 || days === 90 ? days : 30);

/** The period's window, and the facts in it: rolled-up days, then live ones. */
async function window(
  tx: Parameters<Parameters<typeof withTenant>[2]>[0],
  q: InsightsQuery,
  now: Date,
) {
  const days = clampDays(q.days);
  const { timezone, today, rolledUntil } = await accountDays(tx, now);
  const fromDay = addDays(today, -(days - 1));
  const liveFromDay = rolledUntil && rolledUntil > fromDay ? rolledUntil : fromDay;
  const from = await startOf(tx, fromDay, timezone);
  const liveFrom = await startOf(tx, liveFromDay, timezone);
  const end = await startOf(tx, addDays(today, 1), timezone);
  const filters = (alias: string) =>
    sql.join(
      [
        sql`TRUE`,
        ...(q.botId ? [sql`${sql.raw(alias)}.bot_id = ${q.botId}::uuid`] : []),
        ...(q.channel ? [sql`${sql.raw(alias)}.channel_type = ${q.channel}`] : []),
      ],
      sql` AND `,
    );
  const facts = sql`(
    SELECT day::text AS day, bot_id, channel_type, first_reply_seconds, ai_replies, handed_off,
           pickup_seconds
      FROM conversation_facts
     WHERE day >= ${fromDay}::date AND day < ${liveFromDay}::date
    UNION ALL
    SELECT day, bot_id, channel_type, first_reply_seconds, ai_replies, handed_off, pickup_seconds
      FROM (${factsSql(timezone, liveFrom, end)}) live
  ) f`;
  return { days, timezone, today, fromDay, from, end, facts, filters };
}

export async function insightsFor(
  db: Db,
  tenantId: string,
  q: InsightsQuery,
  now: Date = new Date(),
) {
  return withTenant(db, tenantId, async (tx) => {
    const w = await window(tx, q, now);
    const where = w.filters('f');
    const totals = await tx.execute<MetricsRow>(
      sql`SELECT ${METRICS} FROM ${w.facts} WHERE ${where}`,
    );
    const byBot = await tx.execute<MetricsRow & { bot_id: string | null }>(
      sql`SELECT f.bot_id, ${METRICS} FROM ${w.facts} WHERE ${where} GROUP BY f.bot_id`,
    );
    const byApp = await tx.execute<MetricsRow & { channel_type: string }>(
      sql`SELECT f.channel_type, ${METRICS} FROM ${w.facts} WHERE ${where} GROUP BY f.channel_type`,
    );
    const perDay = await tx.execute<{ day: string; conversations: number; handed_off: number }>(
      sql`SELECT f.day, count(*)::int AS conversations,
                 count(*) FILTER (WHERE f.handed_off)::int AS handed_off
            FROM ${w.facts} WHERE ${where} GROUP BY f.day ORDER BY f.day`,
    );

    // Live for the whole period: cheap, and nothing to roll up.
    const inWindow = (column: SQL) =>
      sql`${column} >= ${w.from.toISOString()}::timestamptz AND ${column} < ${w.end.toISOString()}::timestamptz`;
    // Chats (c, on channel ch, with contact ct) of the chosen bot and app; never the team's
    // own test chats, which the conversation counts leave out too (factsSql).
    const chatFilter = sql.join(
      [
        notTestChat('ct'),
        ...(q.botId ? [sql`c.bot_id = ${q.botId}::uuid`] : []),
        ...(q.channel ? [sql`ch.type = ${q.channel}`] : []),
      ],
      sql` AND `,
    );
    const topics = await tx.execute<{ topic: string; asked: number }>(sql`
      SELECT m.topic, count(*)::int AS asked
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN channels ch ON ch.id = c.channel_id
        JOIN contacts ct ON ct.id = c.contact_id
       WHERE m.topic IS NOT NULL AND m.direction = 'inbound' AND ${inWindow(sql`m.created_at`)}
         AND ${chatFilter}
       GROUP BY m.topic ORDER BY asked DESC, m.topic LIMIT 10`);
    const gaps = await tx.execute<{
      id: string;
      question: string;
      times_asked: number;
      bot_id: string;
      total: number;
    }>(sql`
      SELECT g.id, g.question, g.times_asked, g.bot_id, count(*) OVER ()::int AS total
        FROM knowledge_gaps g
       WHERE ${inWindow(sql`g.last_asked_at`)} AND g.status = 'open'
         ${q.botId ? sql`AND g.bot_id = ${q.botId}::uuid` : sql``}
       ORDER BY g.times_asked DESC, g.last_asked_at DESC LIMIT 5`);
    const leads = await tx.execute<{ day: string; saved: number }>(sql`
      SELECT (l.consented_at AT TIME ZONE ${w.timezone})::date::text AS day, count(*)::int AS saved
        FROM leads l
        JOIN conversations c ON c.id = l.conversation_id
        JOIN channels ch ON ch.id = c.channel_id
        JOIN contacts ct ON ct.id = c.contact_id
       WHERE l.status = 'saved' AND ${inWindow(sql`l.consented_at`)} AND ${chatFilter}
       GROUP BY 1 ORDER BY 1`);
    const consent = await tx.execute<{ asked: number; agreed: number }>(sql`
      SELECT count(*)::int AS asked, count(*) FILTER (WHERE ct.ai_consent_at IS NOT NULL)::int AS agreed
        FROM contacts ct
        JOIN channels ch ON ch.id = ct.channel_id AND ch.type = 'telegram'
       WHERE ${inWindow(sql`ct.consent_prompted_at`)}
         ${q.botId ? sql`AND ch.bot_id = ${q.botId}::uuid` : sql``}`);
    const feedback = await tx.execute<{ up: number; down: number }>(sql`
      SELECT count(*) FILTER (WHERE fb.rating = 'up')::int AS up,
             count(*) FILTER (WHERE fb.rating = 'down')::int AS down
        FROM message_feedback fb
        JOIN messages m ON m.id = fb.message_id
        JOIN conversations c ON c.id = m.conversation_id
        JOIN channels ch ON ch.id = c.channel_id
        JOIN contacts ct ON ct.id = c.contact_id
       WHERE ${inWindow(sql`fb.updated_at`)} AND ${chatFilter}`);
    // The team's replies that started as an AI draft, and how much each was changed (0 to 1,
    // kept on the reply when it was sent; the draft's text never is).
    const drafts = await tx.execute<{ sent: number; changed: string | number | null }>(sql`
      SELECT count(*)::int AS sent, avg((m.payload -> 'ai_draft' ->> 'changed')::numeric) AS changed
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN channels ch ON ch.id = c.channel_id
        JOIN contacts ct ON ct.id = c.contact_id
       WHERE m.direction = 'outbound' AND m.author = 'agent' AND m.payload ? 'ai_draft'
         AND ${inWindow(sql`m.created_at`)} AND ${chatFilter}`);
    const draftRow = drafts.rows[0];

    return {
      timezone: w.timezone,
      days: w.days,
      from: w.fromDay,
      to: w.today,
      totals: toMetrics(totals.rows[0]!),
      byBot: byBot.rows.map((r) => ({ botId: r.bot_id, ...toMetrics(r) })),
      byApp: byApp.rows.map((r) => ({ channelType: r.channel_type, ...toMetrics(r) })),
      perDay: perDay.rows.map((r) => ({
        day: r.day,
        conversations: r.conversations,
        handedOff: r.handed_off,
      })),
      topQuestions: topics.rows.map((r) => ({ topic: r.topic, asked: r.asked })),
      unansweredQuestions: {
        total: gaps.rows[0]?.total ?? 0,
        top: gaps.rows.map((g) => ({
          id: g.id,
          question: g.question,
          timesAsked: g.times_asked,
          botId: g.bot_id,
        })),
      },
      leadsPerDay: leads.rows.map((r) => ({ day: r.day, saved: r.saved })),
      telegramConsent: consent.rows[0] ?? { asked: 0, agreed: 0 },
      helpful: feedback.rows[0] ?? { up: 0, down: 0 },
      aiDrafts: {
        sent: draftRow?.sent ?? 0,
        /** From 0 to 1; null when none were sent. */
        changedAverage:
          draftRow?.changed === null || draftRow?.changed === undefined
            ? null
            : Math.round(Number(draftRow.changed) * 1_000) / 1_000,
      },
      definitions: INSIGHT_DEFINITIONS,
    };
  });
}

export type Insights = Awaited<ReturnType<typeof insightsFor>>;

type CostRow = {
  day: string;
  bot_id: string | null;
  channel_type: string;
  ai_micro_usd: string | number;
  ai_calls: number;
  ai_replies: number;
  unpriced_calls: number;
  wa_messages: number;
  wa_charged: number;
  wa_free_tier: number;
  wa_free_other: number;
  wa_inr: string | number;
  wa_unrated: number;
};

/** Cost rows for the period, per day, bot and app: rolled-up days, then live ones. */
export async function costRows(db: Db, tenantId: string, q: InsightsQuery, now: Date = new Date()) {
  return withTenant(db, tenantId, async (tx) => {
    const days = clampDays(q.days);
    const { timezone, today, rolledUntil } = await accountDays(tx, now);
    const fromDay = addDays(today, -(days - 1));
    const liveFromDay = rolledUntil && rolledUntil > fromDay ? rolledUntil : fromDay;
    const liveFrom = await startOf(tx, liveFromDay, timezone);
    const end = await startOf(tx, addDays(today, 1), timezone);
    const bot = q.botId ? sql`AND r.bot_id = ${q.botId}::uuid` : sql``;
    const { rows } = await tx.execute<CostRow>(sql`
      SELECT * FROM (
        SELECT day::text AS day, bot_id, channel_type, ai_micro_usd, ai_calls, ai_replies,
               unpriced_calls, wa_messages, wa_charged, wa_free_tier, wa_free_other, wa_inr,
               wa_unrated
          FROM daily_costs
         WHERE day >= ${fromDay}::date AND day < ${liveFromDay}::date
        UNION ALL
        SELECT * FROM (${costsSql(timezone, liveFrom, end)}) live
      ) r
      WHERE TRUE ${bot}
      ORDER BY r.day DESC, r.bot_id, r.channel_type`);
    return {
      timezone,
      days,
      from: fromDay,
      to: today,
      rows: rows.map((r) => ({
        day: r.day,
        botId: r.bot_id,
        channelType: r.channel_type,
        aiMicroUsd: Number(r.ai_micro_usd),
        aiCalls: r.ai_calls,
        aiReplies: r.ai_replies,
        unpricedCalls: r.unpriced_calls,
        waMessages: r.wa_messages,
        waCharged: r.wa_charged,
        waFreeTier: r.wa_free_tier,
        waFreeOther: r.wa_free_other,
        waInr: Number(r.wa_inr),
        waUnrated: r.wa_unrated,
      })),
    };
  });
}

/** The chats that cost the most in the period: the AI, and WhatsApp's charges. */
export async function costliestChats(
  db: Db,
  tenantId: string,
  q: InsightsQuery,
  now: Date = new Date(),
) {
  return withTenant(db, tenantId, async (tx) => {
    const days = clampDays(q.days);
    const { timezone, today } = await accountDays(tx, now);
    const from = await startOf(tx, addDays(today, -(days - 1)), timezone);
    const { rows } = await tx.execute<{
      conversation_id: string;
      bot_id: string;
      channel_type: string;
      contact_name: string | null;
      ai_micro_usd: string;
      replies: number;
      last_message_at: Date | null;
    }>(sql`
      SELECT c.id AS conversation_id, c.bot_id, ch.type AS channel_type,
             coalesce(ct.display_name, ct.username) AS contact_name,
             coalesce(sum(r.cost_micro_usd), 0)::bigint AS ai_micro_usd,
             count(*) FILTER (WHERE ${aiReplySent('r')})::int AS replies,
             c.last_message_at
        FROM llm_runs r
        JOIN conversations c ON c.id = r.conversation_id
        JOIN channels ch ON ch.id = c.channel_id
        JOIN contacts ct ON ct.id = c.contact_id
       WHERE r.created_at >= ${from.toISOString()}::timestamptz
         ${q.botId ? sql`AND c.bot_id = ${q.botId}::uuid` : sql``}
       GROUP BY c.id, c.bot_id, ch.type, ct.display_name, ct.username, c.last_message_at
       ORDER BY ai_micro_usd DESC LIMIT 20`);
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      botId: r.bot_id,
      channelType: r.channel_type,
      contactName: r.contact_name,
      aiMicroUsd: Number(r.ai_micro_usd),
      replies: r.replies,
      lastMessageAt: r.last_message_at,
    }));
  });
}

/** WhatsApp's rupee prices in force today, newest per category. */
export async function currentWaRates(db: Db) {
  const { rows } = await db.execute<{
    category: string;
    inr_per_message: string;
    effective_from: string;
    source: string;
  }>(sql`
    SELECT DISTINCT ON (category) category, inr_per_message, effective_from::text, source
      FROM wa_rates WHERE market = 'IN' AND effective_from <= current_date
     ORDER BY category, effective_from DESC`);
  return rows.map((r) => ({
    category: r.category,
    inrPerMessage: Number(r.inr_per_message),
    effectiveFrom: r.effective_from,
    source: r.source,
  }));
}

/** A CSV a spreadsheet opens safely: cells that start like formulas are defused (T-86). */
function csv(header: string[], rows: (string | number | null)[][]): string {
  const lines = rows.map((r) => r.map(csvCell).join(','));
  return `\uFEFF${[header.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`;
}

export function insightsCsv(data: Insights, botName: (id: string | null) => string): string {
  return csv(
    [
      'bot',
      'conversations',
      'answered by the AI alone',
      'handed to a person',
      'no reply that day',
      'first reply, median (s)',
      'first reply, 90th percentile (s)',
      'pickup by a person, median (s)',
      'pickup by a person, 90th percentile (s)',
    ],
    data.byBot.map((b) => [
      botName(b.botId),
      b.conversations,
      b.aiAlone,
      b.handedOff,
      b.unanswered,
      b.firstReplyMedianSeconds,
      b.firstReplyP90Seconds,
      b.pickupMedianSeconds,
      b.pickupP90Seconds,
    ]),
  );
}

export function costsCsv(
  data: Awaited<ReturnType<typeof costRows>>,
  botName: (id: string | null) => string,
): string {
  return csv(
    [
      'day',
      'bot',
      'app',
      'AI (US$)',
      'AI calls',
      'AI replies',
      'AI calls with no price',
      'WhatsApp messages',
      'WhatsApp charged',
      'WhatsApp free tier',
      'WhatsApp free, other',
      'WhatsApp (₹)',
      'WhatsApp charged, no rate set',
    ],
    data.rows.map((r) => [
      r.day,
      botName(r.botId),
      r.channelType === 'none' ? 'not in a chat' : r.channelType,
      (r.aiMicroUsd / 1_000_000).toFixed(6),
      r.aiCalls,
      r.aiReplies,
      r.unpricedCalls,
      r.waMessages,
      r.waCharged,
      r.waFreeTier,
      r.waFreeOther,
      r.waInr.toFixed(4),
      r.waUnrated,
    ]),
  );
}
