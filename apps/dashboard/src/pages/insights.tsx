import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BookOpen,
  Bot as BotIcon,
  CalendarDays,
  ChartColumn,
  ChevronDown,
  Contact,
  Download,
  Headset,
  Info,
  MessageCircleOff,
  MessageCircleQuestionMark,
  MessagesSquare,
  Send,
  Sparkles,
  Table,
  ThumbsUp,
  UserRoundCheck,
  WandSparkles,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { get } from '../api';
import { ColumnChart, type Point } from '../charts';
import type { BotSummary, ChannelType } from '../types';
import { Badge, BotAvatar, ChannelIcon, Empty, ErrorNotice, Loading, PageHeader } from '../ui';
import { useBots } from './bots';
import { BookingsInsights } from './insights-bookings';

/**
 * Insights (Phase 6, D-112): how the bots are doing in a period, per bot and app, with what
 * each figure means. Past days come from the nightly rollup, today is live; a CSV of the same
 * numbers is a click away.
 */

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

interface InsightsData {
  timezone: string;
  days: number;
  from: string;
  to: string;
  totals: Metrics;
  byBot: (Metrics & { botId: string | null })[];
  byApp: (Metrics & { channelType: string })[];
  perDay: { day: string; conversations: number; handedOff: number }[];
  topQuestions: { topic: string; asked: number }[];
  unansweredQuestions: {
    total: number;
    top: { id: string; question: string; timesAsked: number; botId: string }[];
  };
  leadsPerDay: { day: string; saved: number }[];
  telegramConsent: { asked: number; agreed: number };
  helpful: { up: number; down: number };
  /** The team's replies that started as an AI draft; how much was changed, from 0 to 1. */
  aiDrafts: { sent: number; changedAverage: number | null };
  definitions: Record<string, string>;
}

const APPS: Record<string, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
};
const isChannel = (type: string): type is ChannelType => Object.hasOwn(APPS, type);

const share = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–';
/** "1 lead", "4 leads" */
const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-IN')} ${n === 1 ? word : `${word}s`}`;
/** Counts on an axis: whole numbers only (a "2.5 leads" line stays unlabelled). */
const wholeTick = (value: number) => (Number.isInteger(value) ? value.toLocaleString('en-IN') : '');

/** 4 s · 1 min 20 s · 2 h 5 min */
export function duration(seconds: number | null): string {
  if (seconds === null) return '–';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/* Days: the API speaks in YYYY-MM-DD days of the account's time zone. */

const DAY_MS = 86_400_000;
/** The day's UTC midnight, in milliseconds (NaN if it isn't a day). */
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const LONG_DAY = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const SHORT_DAY = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const formatDay = (format: Intl.DateTimeFormat, day: string) => {
  const ms = dayMs(day);
  return Number.isNaN(ms) ? day : format.format(ms);
};
/** "3 Nov 2026" */
export const dayLabel = (day: string) => formatDay(LONG_DAY, day);
/** "3 Nov" */
export const dayShort = (day: string) => formatDay(SHORT_DAY, day);
export const addDays = (day: string, n: number) => {
  const ms = dayMs(day);
  return Number.isNaN(ms) ? day : new Date(ms + n * DAY_MS).toISOString().slice(0, 10);
};
/** Every day from `from` to `to`, both included. */
export function daysFrom(from: string, to: string): string[] {
  const days: string[] = [];
  const end = dayMs(to);
  for (let ms = dayMs(from); ms <= end && days.length < 366; ms += DAY_MS) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  return days;
}
/** Today in a time zone, as YYYY-MM-DD. */
export function todayIn(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/* Parts the Costs page shares. */

/** A bot's name with its small avatar; a deleted bot (or none) gets a plain mark. */
export function BotLabel(props: { bot: BotSummary | undefined; name: string }) {
  return (
    <span className="settings-name">
      {props.bot ? (
        <BotAvatar name={props.bot.name} appearance={props.bot.appearance} size={22} />
      ) : (
        <span className="settings-icon-dot" aria-hidden="true">
          <BotIcon />
        </span>
      )}
      <span>{props.name}</span>
    </span>
  );
}

/** An app's name with its icon. */
export function AppLabel(props: { type: string; name: string }) {
  return (
    <span className="settings-name">
      <span className="settings-icon-dot" aria-hidden="true">
        {isChannel(props.type) ? <ChannelIcon type={props.type} size={13} /> : <BookOpen />}
      </span>
      <span>{props.name}</span>
    </span>
  );
}

/** One number per day: a column chart, and the same numbers as a table under a toggle. */
export function DayChartCard(props: {
  title: string;
  aside?: ReactNode;
  /** What the chart shows, for screen readers (the heading is what shows). */
  chartTitle: string;
  points: Point[];
  tick?: (value: number) => string;
  footer?: ReactNode;
  /** Shown instead of the chart when there is nothing to plot. */
  empty?: ReactNode;
  /** The table. */
  children: ReactNode;
}) {
  return (
    <section className="card">
      <div className="settings-card-head">
        <h2>{props.title}</h2>
        {props.aside && !props.empty ? (
          <span className="settings-card-aside">{props.aside}</span>
        ) : null}
      </div>
      {props.empty ?? (
        <>
          <div className="settings-chart" data-dense={props.points.length > 45 ? '' : undefined}>
            <ColumnChart
              title={props.chartTitle}
              points={props.points}
              tick={props.tick}
              footer={props.footer}
            />
          </div>
          <details className="settings-table-toggle">
            <summary>
              <Table aria-hidden="true" />
              Show as table
              <ChevronDown aria-hidden="true" className="settings-chevron" />
            </summary>
            <div className="settings-table-box">{props.children}</div>
          </details>
        </>
      )}
    </section>
  );
}

export function StatTile(props: {
  icon: LucideIcon;
  label: string;
  value: string;
  detail: string;
  testId?: string;
}) {
  const Icon = props.icon;
  return (
    <div className="card stat-tile settings-kpi" data-testid={props.testId}>
      <div className="settings-kpi-head">
        <span className="stat-label">{props.label}</span>
        <Icon aria-hidden="true" />
      </div>
      <span className="stat-value">{props.value}</span>
      <span className="settings-kpi-detail">{props.detail}</span>
    </div>
  );
}

function MetricsTable(props: {
  rows: (Metrics & { key: string; name: ReactNode })[];
  head: string;
}) {
  if (props.rows.length === 0) {
    return <Empty icon={ChartColumn}>No conversations in this period.</Empty>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{props.head}</th>
            <th className="num">Conversations</th>
            <th className="num">AI alone</th>
            <th className="num">To a person</th>
            <th className="num">First reply (median)</th>
            <th className="num">Pickup (median)</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((r) => (
            <tr key={r.key}>
              <td>{r.name}</td>
              <td className="num">{r.conversations}</td>
              <td className="num">{share(r.aiAlone, r.conversations)}</td>
              <td className="num">{share(r.handedOff, r.conversations)}</td>
              <td className="num">{duration(r.firstReplyMedianSeconds)}</td>
              <td className="num">{duration(r.pickupMedianSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Insights() {
  const [days, setDays] = useState(30);
  const [botId, setBotId] = useState('');
  const [channel, setChannel] = useState('');
  const bots = useBots();
  const params = new URLSearchParams({
    days: String(days),
    ...(botId ? { botId } : {}),
    ...(channel ? { channel } : {}),
  });
  const insights = useQuery({
    queryKey: ['insights', days, botId, channel],
    queryFn: () => get<InsightsData>(`/api/insights?${params.toString()}`),
    // New filters keep the last numbers on screen (dimmed) until the new ones arrive.
    placeholderData: keepPreviousData,
  });
  const botOf = (id: string | null) => bots.data?.bots.find((b) => b.id === id);
  const nameOf = (id: string | null) =>
    botOf(id)?.name ?? (id ? 'A deleted bot' : 'Not tied to a bot');

  const filters = (
    <>
      <div className="settings-filters" role="group" aria-label="Filters">
        <select
          aria-label="Period"
          className="settings-filter"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
        <select
          aria-label="Bot"
          className="settings-filter"
          value={botId}
          onChange={(e) => setBotId(e.target.value)}
        >
          <option value="">All bots</option>
          {bots.data?.bots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <select
          aria-label="App"
          className="settings-filter"
          value={channel}
          onChange={(e) => setChannel(e.target.value)}
        >
          <option value="">All apps</option>
          {Object.entries(APPS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <a className="button secondary" href={`/api/insights.csv?${params.toString()}`} download>
        <Download aria-hidden="true" />
        Download CSV
      </a>
    </>
  );

  return (
    <div className="stack">
      <PageHeader
        title="Insights"
        description="How your bots are doing: conversations, answers, handoffs and leads."
        actions={filters}
      />
      <ErrorNotice error={insights.error} />
      {insights.data ? (
        <Report
          d={insights.data}
          stale={insights.isPlaceholderData}
          botOf={botOf}
          nameOf={nameOf}
        />
      ) : insights.isPending ? (
        <Loading what="insights" />
      ) : null}
      {/* Bookings (docs/BOOKINGS.md §16): per bot and period; shown once a bot takes bookings. */}
      <BookingsInsights days={days} botId={botId} botOf={botOf} nameOf={nameOf} />
    </div>
  );
}

function Report(props: {
  d: InsightsData;
  stale: boolean;
  botOf: (id: string | null) => BotSummary | undefined;
  nameOf: (id: string | null) => string;
}) {
  const { d, botOf, nameOf } = props;
  const t = d.totals;
  const rated = d.helpful.up + d.helpful.down;
  const topMax = Math.max(1, ...d.topQuestions.map((q) => q.asked));
  const busiest = d.perDay.reduce<InsightsData['perDay'][number] | null>(
    (best, day) => (!best || day.conversations > best.conversations ? day : best),
    null,
  );
  const days = daysFrom(d.from, d.to);
  const range = `${dayLabel(d.from)} to ${dayLabel(d.to)}`;
  const chats = new Map(d.perDay.map((p) => [p.day, p]));
  const leads = new Map(d.leadsPerDay.map((l) => [l.day, l.saved]));
  const leadTotal = d.leadsPerDay.reduce((sum, l) => sum + l.saved, 0);
  const chatPoints: Point[] = days.map((day) => {
    const n = chats.get(day)?.conversations ?? 0;
    const handed = chats.get(day)?.handedOff ?? 0;
    return {
      label: dayLabel(day),
      short: dayShort(day),
      value: n,
      display: `${plural(n, 'conversation')}${handed ? `, ${handed} to a person` : ''}`,
    };
  });
  const leadPoints: Point[] = days.map((day) => {
    const n = leads.get(day) ?? 0;
    return { label: dayLabel(day), short: dayShort(day), value: n, display: plural(n, 'lead') };
  });

  return (
    <div
      className={`stack settings-results${props.stale ? ' is-stale' : ''}`}
      aria-busy={props.stale || undefined}
    >
      <p className="settings-period">
        <CalendarDays aria-hidden="true" />
        <span>
          {range}, days ending at midnight {d.timezone}. Test chats don't count.
        </span>
      </p>

      <div className="kpi-row settings-kpis" data-testid="insights-kpis">
        <StatTile
          icon={MessagesSquare}
          label="Conversations"
          value={t.conversations.toLocaleString('en-IN')}
          detail={
            busiest && busiest.conversations > 0
              ? `Busiest: ${dayShort(busiest.day)} (${busiest.conversations})`
              : 'None in this period'
          }
          testId="kpi-conversations"
        />
        <StatTile
          icon={Sparkles}
          label="Answered by the AI alone"
          value={share(t.aiAlone, t.conversations)}
          detail={`${t.aiAlone} of ${t.conversations}`}
        />
        <StatTile
          icon={Headset}
          label="Handed to a person"
          value={share(t.handedOff, t.conversations)}
          detail={`${t.handedOff} of ${t.conversations}`}
        />
        <StatTile
          icon={MessageCircleOff}
          label="No reply that day"
          value={share(t.unanswered, t.conversations)}
          detail={`${t.unanswered} of ${t.conversations}`}
        />
        <StatTile
          icon={Zap}
          label="First reply"
          value={duration(t.firstReplyMedianSeconds)}
          detail={`median · 9 in 10 within ${duration(t.firstReplyP90Seconds)}`}
        />
        <StatTile
          icon={UserRoundCheck}
          label="Picked up by a person"
          value={duration(t.pickupMedianSeconds)}
          detail={`median · 9 in 10 within ${duration(t.pickupP90Seconds)}`}
        />
        <StatTile
          icon={ThumbsUp}
          label="Helpful answers"
          value={share(d.helpful.up, rated)}
          detail={`${d.helpful.up} 👍 · ${d.helpful.down} 👎 (web chat)`}
          testId="kpi-helpful"
        />
        <StatTile
          icon={Send}
          label="Agreed to the AI on Telegram"
          value={share(d.telegramConsent.agreed, d.telegramConsent.asked)}
          detail={`${d.telegramConsent.agreed} of ${d.telegramConsent.asked} shown the notice`}
        />
        <StatTile
          icon={WandSparkles}
          label="AI drafts"
          value={`${d.aiDrafts.sent.toLocaleString('en-IN')} sent`}
          detail={
            d.aiDrafts.changedAverage === null
              ? 'None in this period'
              : `changed ${Math.round(d.aiDrafts.changedAverage * 100)}% on average`
          }
          testId="kpi-ai-drafts"
        />
      </div>

      <div className="settings-grid-2">
        <DayChartCard
          title="Conversations by day"
          aside={plural(t.conversations, 'conversation')}
          chartTitle={`Conversations per day, ${range}`}
          points={chatPoints}
          tick={wholeTick}
          empty={
            d.perDay.length === 0 ? (
              <Empty icon={MessagesSquare}>No conversations in this period.</Empty>
            ) : undefined
          }
        >
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th className="num">Conversations</th>
                <th className="num">To a person</th>
              </tr>
            </thead>
            <tbody>
              {d.perDay.map((p) => (
                <tr key={p.day}>
                  <td>{dayLabel(p.day)}</td>
                  <td className="num">{p.conversations}</td>
                  <td className="num">{p.handedOff}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DayChartCard>
        <DayChartCard
          title="Leads saved, by day"
          aside={`${plural(leadTotal, 'lead')} in total`}
          chartTitle={`Leads saved per day, ${range}`}
          points={leadPoints}
          tick={wholeTick}
          empty={
            d.leadsPerDay.length === 0 ? (
              <Empty icon={Contact}>No leads in this period.</Empty>
            ) : undefined
          }
        >
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th className="num">Leads</th>
              </tr>
            </thead>
            <tbody>
              {d.leadsPerDay.map((l) => (
                <tr key={l.day}>
                  <td>{dayLabel(l.day)}</td>
                  <td className="num">{l.saved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DayChartCard>
      </div>

      <div className="settings-grid-2">
        <section className="card">
          <div className="settings-card-head">
            <h2>Top questions</h2>
            <span className="settings-card-aside">by times asked</span>
          </div>
          {d.topQuestions.length === 0 ? (
            <Empty icon={MessagesSquare}>
              No questions yet. Topics come from bots that have content to answer from.
            </Empty>
          ) : (
            <ol className="settings-ranked">
              {d.topQuestions.map((q, i) => (
                <li key={q.topic}>
                  <span className="settings-rank" aria-hidden="true">
                    {i + 1}
                  </span>
                  <div className="settings-ranked-body">
                    <div className="settings-ranked-line">
                      <span className="settings-ranked-text">{q.topic}</span>
                      <span className="settings-ranked-count">
                        {q.asked.toLocaleString('en-IN')}
                        <span className="visually-hidden">
                          {q.asked === 1 ? ' time' : ' times'}
                        </span>
                      </span>
                    </div>
                    <div className="settings-bar" aria-hidden="true">
                      <span style={{ width: `${Math.round((q.asked / topMax) * 100)}%` }} />
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
        <section className="card">
          <div className="settings-card-head">
            <h2>
              Questions the bots couldn't answer{' '}
              <Badge tone={d.unansweredQuestions.total > 0 ? 'warn' : ''}>
                {d.unansweredQuestions.total}
              </Badge>
            </h2>
          </div>
          {d.unansweredQuestions.top.length === 0 ? (
            <Empty icon={MessageCircleQuestionMark}>None in this period.</Empty>
          ) : (
            <ol className="settings-ranked">
              {d.unansweredQuestions.top.map((g, i) => (
                <li key={g.id}>
                  <span className="settings-rank" aria-hidden="true">
                    {i + 1}
                  </span>
                  <div className="settings-ranked-body">
                    <span className="settings-ranked-text">{g.question}</span>
                    <span className="settings-ranked-meta">
                      Asked {g.timesAsked}× ·{' '}
                      <Link to={`/bots/${g.botId}/gaps`}>{nameOf(g.botId)}</Link>
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section className="card">
        <h2>By bot</h2>
        <MetricsTable
          head="Bot"
          rows={d.byBot.map((b) => ({
            ...b,
            key: b.botId ?? 'none',
            name: <BotLabel bot={botOf(b.botId)} name={nameOf(b.botId)} />,
          }))}
        />
      </section>
      <section className="card">
        <h2>By app</h2>
        <MetricsTable
          head="App"
          rows={d.byApp.map((a) => ({
            ...a,
            key: a.channelType,
            name: <AppLabel type={a.channelType} name={APPS[a.channelType] ?? a.channelType} />,
          }))}
        />
      </section>

      <details className="card settings-definitions">
        <summary>
          <Info aria-hidden="true" />
          <strong>What these numbers mean</strong>
          <ChevronDown aria-hidden="true" className="settings-chevron" />
        </summary>
        <dl className="definitions settings-definitions-list">
          {Object.entries({
            Conversations: d.definitions.conversations,
            'Answered by the AI alone': d.definitions.aiAlone,
            'Handed to a person': d.definitions.handedOff,
            'No reply that day': d.definitions.unanswered,
            'First reply': d.definitions.firstReply,
            'Picked up by a person': d.definitions.pickup,
            'Top questions': d.definitions.topQuestions,
            "Questions the bots couldn't answer": d.definitions.unansweredQuestions,
            Leads: d.definitions.leads,
            'Agreed to the AI on Telegram': d.definitions.telegramConsent,
            'Helpful answers': d.definitions.helpful,
            'AI drafts': d.definitions.aiDrafts,
          }).map(([term, meaning]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{meaning}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
