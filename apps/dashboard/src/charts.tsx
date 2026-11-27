import { useId, type ReactNode } from 'react';

/**
 * A single-series column chart, in plain HTML: one column per day (or other step), growing from
 * one baseline, in the accent colour. Each column is its own hover and keyboard target with a
 * tooltip (value first, then its label); the numbers are also in the table the page shows next
 * to it, so nothing depends on hovering. No legend: the title says what's plotted.
 */
export interface Point {
  /** What this column is, in full ("3 Nov 2026"): the tooltip and the accessible name. */
  label: string;
  /** Short form under the axis ("3 Nov"). */
  short: string;
  value: number;
  /** The value as people read it ("₹12.40", "4 leads"). */
  display: string;
}

/** A round number at or above `max`, so the top gridline lands on a clean value. */
export function niceCeiling(max: number): number {
  if (max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * magnitude >= max) return step * magnitude;
  }
  return 10 * magnitude;
}

export function ColumnChart(props: {
  title: string;
  points: Point[];
  /** How a tick value reads on the axis (no units needed: the title has them). */
  tick?: (value: number) => string;
  height?: number;
  footer?: ReactNode;
}) {
  const id = useId();
  const height = props.height ?? 168;
  const top = niceCeiling(Math.max(0, ...props.points.map((p) => p.value)));
  const tick = props.tick ?? ((v: number) => v.toLocaleString('en-IN'));
  const ticks = [top, top / 2, 0];
  const n = props.points.length;
  // Only a few labels fit under the axis: the first, the middle and the last.
  const labelled = new Set(n <= 8 ? props.points.map((_, i) => i) : [0, Math.floor(n / 2), n - 1]);
  return (
    <figure className="chart" aria-labelledby={`${id}-title`}>
      <figcaption id={`${id}-title`} className="chart-title">
        {props.title}
      </figcaption>
      <div className="chart-body">
        <div className="chart-y" aria-hidden="true" style={{ height }}>
          {ticks.map((t) => (
            <span key={t}>{tick(t)}</span>
          ))}
        </div>
        <div className="chart-plot" style={{ height }}>
          <div className="chart-grid" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className="chart-columns" role="list">
            {props.points.map((p) => (
              <div
                key={p.label}
                className="chart-slot"
                role="listitem"
                tabIndex={0}
                aria-label={`${p.label}: ${p.display}`}
              >
                <div
                  className="chart-column"
                  style={{ height: `${Math.max(0, (p.value / top) * 100)}%` }}
                />
                <span className="chart-tip" aria-hidden="true">
                  <strong>{p.display}</strong>
                  <span>{p.label}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
        <span aria-hidden="true" />
        <div className="chart-x" aria-hidden="true">
          {props.points.map((p, i) => (
            <span key={p.label}>{labelled.has(i) ? p.short : ''}</span>
          ))}
        </div>
      </div>
      {props.footer ? <div className="chart-footer">{props.footer}</div> : null}
    </figure>
  );
}
