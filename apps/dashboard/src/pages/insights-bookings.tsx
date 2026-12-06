import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CalendarCheck,
  CalendarDays,
  CalendarX,
  ChevronDown,
  CircleCheckBig,
  Download,
  Gauge,
  Info,
  UserX,
  Wallet,
} from 'lucide-react';
import { useId } from 'react';
import { get } from '../api';
import type { Point } from '../charts';
import { clockLabel, rupees, timeRangeLabel } from '../format';
import type { BookingsReport, BotSummary } from '../types';
import { ErrorNotice } from '../ui';
import { BotLabel, DayChartCard, dayLabel, StatTile } from './insights';

/**
 * Insights' Bookings section (docs/BOOKINGS.md §16), for the same bot and period as the rest of
 * the page: bookings made, cancelled and marked, how full each resource was, and the busiest
 * hours, with each figure's definition and a CSV. Bookings aren't in one app, so the page's app
 * filter doesn't apply here. Shown once a bot in view takes bookings (has resources).
 */

const percent = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–';
/** 90 minutes as "1.5 h". */
const hoursOf = (minutes: number) =>
  `${(Math.round((minutes / 60) * 10) / 10).toLocaleString('en-IN')} h`;
const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

export function BookingsInsights(props: {
  days: number;
  botId: string;
  botOf: (id: string | null) => BotSummary | undefined;
  nameOf: (id: string | null) => string;
}) {
  const params = new URLSearchParams({
    days: String(props.days),
    ...(props.botId ? { botId: props.botId } : {}),
  });
  const report = useQuery({
    queryKey: ['insights-bookings', props.days, props.botId],
    queryFn: () => get<BookingsReport>(`/api/insights/bookings?${params.toString()}`),
    placeholderData: keepPreviousData,
  });
  const titleId = useId();
  if (report.error) return <ErrorNotice error={report.error} />;
  const d = report.data;
  // Nothing to report until a bot in view takes bookings.
  if (!d || d.resources.length === 0) return null;
  const made = d.made.chat + d.made.team;
  const cancelled = d.cancelled.customer + d.cancelled.team + d.cancelled.system;
  const range = `${dayLabel(d.from)} to ${dayLabel(d.to)}`;
  const several = new Set(d.resources.map((r) => r.botId)).size > 1;
  const open = d.byHour.filter((h) => h.openMinutes > 0);
  const hourPoints: Point[] = open.map((h) => ({
    label: timeRangeLabel(h.hour * 60, (h.hour + 1) * 60),
    short: clockLabel(h.hour * 60),
    value: Math.round((h.bookedMinutes / h.openMinutes) * 100),
    display: `${percent(h.bookedMinutes, h.openMinutes)} booked, ${count(h.bookings, 'booking')} started`,
  }));
  const busiest = [...open]
    .filter((h) => h.bookedMinutes > 0)
    .sort((a, b) => b.bookedMinutes / b.openMinutes - a.bookedMinutes / a.openMinutes)[0];

  return (
    <section
      className={`stack settings-results${report.isPlaceholderData ? ' is-stale' : ''}`}
      aria-labelledby={titleId}
      aria-busy={report.isPlaceholderData || undefined}
      data-testid="insights-bookings"
    >
      <div className="settings-card-head">
        <h2 id={titleId}>Bookings</h2>
        <a
          className="button secondary"
          href={`/api/insights/bookings.csv?${params.toString()}`}
          download
        >
          <Download aria-hidden="true" />
          Download bookings CSV
        </a>
      </div>
      <p className="settings-period">
        <CalendarDays aria-hidden="true" />
        <span>
          {range}, days ending at midnight {d.timezone}; hours of the day on each bot’s clock. Every
          app.
        </span>
      </p>

      <div className="kpi-row settings-kpis" data-testid="booking-kpis">
        <StatTile
          icon={CalendarCheck}
          label="Bookings made"
          value={made.toLocaleString('en-IN')}
          detail={`${d.made.chat} in a chat · ${d.made.team} by your team`}
          testId="kpi-bookings-made"
        />
        <StatTile
          icon={CalendarX}
          label="Cancelled"
          value={cancelled.toLocaleString('en-IN')}
          detail={`${d.cancelled.customer} by customers · ${d.cancelled.team} by your team · ${d.cancelled.system} by Replyo`}
        />
        <StatTile
          icon={UserX}
          label="No-shows"
          value={d.noShows.toLocaleString('en-IN')}
          detail={`of ${count(d.noShows + d.completed, 'booking')} marked`}
        />
        <StatTile
          icon={CircleCheckBig}
          label="Completed"
          value={d.completed.toLocaleString('en-IN')}
          detail={d.notMarked > 0 ? `${d.notMarked} not marked yet` : 'all marked'}
        />
        <StatTile
          icon={Gauge}
          label="How full"
          value={percent(d.bookedMinutes, d.openMinutes)}
          detail={`${hoursOf(d.bookedMinutes)} booked of ${hoursOf(d.openMinutes)} open`}
          testId="kpi-bookings-full"
        />
        {/* Milestone 2's advances (docs/BOOKINGS.md §11–§14), where a service takes one. */}
        {d.advance ? (
          <StatTile
            icon={Wallet}
            label="Advances"
            value={rupees(d.advance.collectedPaise)}
            detail={`collected · ${rupees(d.advance.refundedPaise)} refunded`}
            testId="kpi-bookings-advance"
          />
        ) : null}
      </div>

      <section className="card">
        <div className="settings-card-head">
          <h2>How full, by resource</h2>
          <span className="settings-card-aside">booked over open time</span>
        </div>
        <div className="table-wrap">
          <table data-testid="booking-resources-table">
            <thead>
              <tr>
                <th>Resource</th>
                <th className="num">How full</th>
                <th className="num">Booked</th>
                <th className="num">Open</th>
                <th className="num">Made</th>
                <th className="num">Cancelled</th>
                <th className="num">No-shows</th>
                {d.advance ? <th className="num">Advances</th> : null}
              </tr>
            </thead>
            <tbody>
              {d.resources.map((r) => (
                <tr key={r.resourceId}>
                  <td>
                    {several ? (
                      <BotLabel
                        bot={props.botOf(r.botId)}
                        name={`${r.name} · ${props.nameOf(r.botId)}`}
                      />
                    ) : (
                      r.name
                    )}
                  </td>
                  <td className="num">{percent(r.bookedMinutes, r.openMinutes)}</td>
                  <td className="num">{hoursOf(r.bookedMinutes)}</td>
                  <td className="num">
                    {hoursOf(r.openMinutes)}
                    {r.blockedMinutes > 0 ? (
                      <span className="muted small"> ({hoursOf(r.blockedMinutes)} blocked)</span>
                    ) : null}
                  </td>
                  <td className="num">{r.madeInChat + r.madeByTeam}</td>
                  <td className="num">
                    {r.cancelledByCustomer + r.cancelledByTeam + r.cancelledBySystem}
                  </td>
                  <td className="num">{r.noShows}</td>
                  {d.advance ? (
                    <td className="num">
                      {rupees(r.advanceCollectedPaise)}
                      {r.advanceRefundedPaise > 0 ? (
                        <span className="muted small">
                          {' '}
                          ({rupees(r.advanceRefundedPaise)} back)
                        </span>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <DayChartCard
        title="Busiest hours"
        aside={
          busiest
            ? `Fullest: ${timeRangeLabel(busiest.hour * 60, (busiest.hour + 1) * 60)}`
            : 'Nothing booked yet'
        }
        chartTitle={`Share of open time booked, by hour of the day, ${range}`}
        points={hourPoints}
        tick={(value) => `${value}%`}
        empty={
          open.length === 0 ? (
            <p className="small muted">No opening hours in this period.</p>
          ) : undefined
        }
      >
        <table>
          <thead>
            <tr>
              <th>Hour</th>
              <th className="num">Booked</th>
              <th className="num">Open</th>
              <th className="num">Bookings started</th>
            </tr>
          </thead>
          <tbody>
            {open.map((h) => (
              <tr key={h.hour}>
                <td>{timeRangeLabel(h.hour * 60, (h.hour + 1) * 60)}</td>
                <td className="num">{percent(h.bookedMinutes, h.openMinutes)}</td>
                <td className="num">{hoursOf(h.openMinutes)}</td>
                <td className="num">{h.bookings}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DayChartCard>

      <details className="card settings-definitions">
        <summary>
          <Info aria-hidden="true" />
          <strong>What the booking numbers mean</strong>
          <ChevronDown aria-hidden="true" className="settings-chevron" />
        </summary>
        <dl className="definitions settings-definitions-list">
          {Object.entries({
            'Bookings made': d.definitions.made,
            Cancelled: d.definitions.cancelled,
            'No-shows': d.definitions.noShows,
            Completed: d.definitions.completed,
            'How full': d.definitions.full,
            'Busiest hours': d.definitions.busiestHours,
            ...(d.advance && d.definitions.advance ? { Advances: d.definitions.advance } : {}),
          }).map(([term, meaning]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{meaning}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}
