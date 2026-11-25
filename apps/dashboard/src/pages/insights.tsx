import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { get } from '../api';
import { Empty, ErrorNotice, Loading } from '../ui';
import { useBots } from './bots';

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
  definitions: Record<string, string>;
}

const APPS: Record<string, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
};

const share = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–';
/** 4 s · 1 min 20 s · 2 h 5 min */
export function duration(seconds: number | null): string {
  if (seconds === null) return '–';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function StatTile(props: { label: string; value: string; detail?: string; testId?: string }) {
  return (
    <div className="card stat-tile" data-testid={props.testId}>
      <span className="stat-label">{props.label}</span>
      <span className="stat-value">{props.value}</span>
      {props.detail ? <span className="muted small">{props.detail}</span> : null}
    </div>
  );
}

function MetricsTable(props: { rows: (Metrics & { key: string; name: string })[]; head: string }) {
  if (props.rows.length === 0) return <Empty>No conversations in this period.</Empty>;
  return (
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
  });
  const nameOf = (id: string | null) =>
    bots.data?.bots.find((b) => b.id === id)?.name ?? (id ? 'A deleted bot' : 'Not tied to a bot');

  const filters = (
    <div className="row" role="group" aria-label="Filters">
      <select
        aria-label="Period"
        value={days}
        onChange={(e) => setDays(Number(e.target.value))}
        style={{ width: 'auto' }}
      >
        <option value={7}>Last 7 days</option>
        <option value={30}>Last 30 days</option>
        <option value={90}>Last 90 days</option>
      </select>
      <select
        aria-label="Bot"
        value={botId}
        onChange={(e) => setBotId(e.target.value)}
        style={{ width: 'auto' }}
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
        value={channel}
        onChange={(e) => setChannel(e.target.value)}
        style={{ width: 'auto' }}
      >
        <option value="">All apps</option>
        {Object.entries(APPS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <a className="button secondary" href={`/api/insights.csv?${params.toString()}`} download>
        Download CSV
      </a>
    </div>
  );

  if (insights.isPending) return <Loading what="insights" />;
  if (insights.error) return <ErrorNotice error={insights.error} />;
  const d = insights.data;
  const t = d.totals;
  const rated = d.helpful.up + d.helpful.down;
  const topMax = Math.max(1, ...d.topQuestions.map((q) => q.asked));

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Insights</h1>
        {filters}
      </div>
      <p className="muted" style={{ margin: 0 }}>
        {d.from} to {d.to}, days ending at midnight {d.timezone}. Test chats don't count.
      </p>

      <div className="kpi-row" data-testid="insights-kpis">
        <StatTile
          label="Conversations"
          value={t.conversations.toLocaleString('en-IN')}
          testId="kpi-conversations"
        />
        <StatTile
          label="Answered by the AI alone"
          value={share(t.aiAlone, t.conversations)}
          detail={`${t.aiAlone} of ${t.conversations}`}
        />
        <StatTile
          label="Handed to a person"
          value={share(t.handedOff, t.conversations)}
          detail={`${t.handedOff} of ${t.conversations}`}
        />
        <StatTile
          label="First reply"
          value={duration(t.firstReplyMedianSeconds)}
          detail={`median · 9 in 10 within ${duration(t.firstReplyP90Seconds)}`}
        />
        <StatTile
          label="Picked up by a person"
          value={duration(t.pickupMedianSeconds)}
          detail={`median · 9 in 10 within ${duration(t.pickupP90Seconds)}`}
        />
        <StatTile
          label="Helpful answers"
          value={share(d.helpful.up, rated)}
          detail={`${d.helpful.up} 👍 · ${d.helpful.down} 👎 (web chat)`}
          testId="kpi-helpful"
        />
        <StatTile
          label="Agreed to the AI on Telegram"
          value={share(d.telegramConsent.agreed, d.telegramConsent.asked)}
          detail={`${d.telegramConsent.agreed} of ${d.telegramConsent.asked} shown the notice`}
        />
      </div>

      <div className="grid-2">
        <section className="card stack">
          <h2 style={{ margin: 0 }}>Top questions</h2>
          {d.topQuestions.length === 0 ? (
            <Empty>No questions yet. Topics come from bots that have content to answer from.</Empty>
          ) : (
            <ul className="meter-list">
              {d.topQuestions.map((q) => (
                <li key={q.topic}>
                  <span>{q.topic}</span>
                  <div className="meter" aria-hidden="true">
                    <div style={{ width: `${Math.round((q.asked / topMax) * 100)}%` }} />
                  </div>
                  <span className="num">{q.asked}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="card stack">
          <h2 style={{ margin: 0 }}>
            Questions the bots couldn't answer · {d.unansweredQuestions.total}
          </h2>
          {d.unansweredQuestions.top.length === 0 ? (
            <Empty>None in this period.</Empty>
          ) : (
            <ul className="list">
              {d.unansweredQuestions.top.map((g) => (
                <li key={g.id} className="row" style={{ justifyContent: 'space-between' }}>
                  <span>{g.question}</span>
                  <span className="muted small">
                    asked {g.timesAsked}× ·{' '}
                    <Link to={`/bots/${g.botId}/gaps`}>{nameOf(g.botId)}</Link>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>By bot</h2>
        <MetricsTable
          head="Bot"
          rows={d.byBot.map((b) => ({ ...b, key: b.botId ?? 'none', name: nameOf(b.botId) }))}
        />
      </section>
      <section className="card stack">
        <h2 style={{ margin: 0 }}>By app</h2>
        <MetricsTable
          head="App"
          rows={d.byApp.map((a) => ({
            ...a,
            key: a.channelType,
            name: APPS[a.channelType] ?? a.channelType,
          }))}
        />
      </section>
      <section className="card stack">
        <h2 style={{ margin: 0 }}>Leads saved, by day</h2>
        {d.leadsPerDay.length === 0 ? (
          <Empty>No leads in this period.</Empty>
        ) : (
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
                  <td>{l.day}</td>
                  <td className="num">{l.saved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <details className="card">
        <summary>
          <strong>What these numbers mean</strong>
        </summary>
        <dl className="definitions">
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
