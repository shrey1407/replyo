import '../styles/bookings.css';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  CalendarDays,
  CalendarOff,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  MessageCircle,
  PhoneOff,
  Plus,
  RotateCcw,
  ShieldCheck,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Link, Navigate, useSearchParams } from 'react-router';
import { post } from '../api';
import {
  bookingsIn,
  canRefund,
  closedSpans,
  dayPaymentLookOf,
  DEFAULT_SETTINGS,
  FALLBACK_HOURS,
  gridRange,
  isGone,
  LEGEND,
  LOOKS,
  lookOf,
  MIN_CARD_MINUTES,
  onDay,
  openSpans,
  paymentLookOf,
  placeBookings,
  problemCode,
  problemText,
  soonestFirst,
  titleOf,
  useBookingSetup,
  useBookingSlots,
  useDayBookings,
  type Placed,
  type Span,
} from '../bookings';
import {
  addDays,
  clockLabel,
  dayLabel,
  daysBetween,
  hhmm,
  instantAt,
  isDate,
  longDayLabel,
  minutesIntoDay,
  minutesOf,
  momentLabel,
  rupees,
  slotLabel,
  timeRangeLabel,
  todayIn,
  wallClock,
} from '../format';
import { useCan } from '../session';
import type { Booking, BookingResource, BookingSettings, BookingSetup, BotSummary } from '../types';
import {
  Badge,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorNotice,
  Field,
  Loading,
  PageHeader,
} from '../ui';
import { BookingsInTheWay, priceLabel } from './bot-bookings';
import { ReminderList } from './bot-reminders';
import { useBots } from './bots';
import { useNow } from './conversations';

/**
 * Bookings (docs/BOOKINGS.md): one bot's day, one column per resource, rows across its open
 * hours. A free time opens "Add booking" or "Block time"; a booking opens a side panel to
 * approve, decline, cancel or mark it. On a phone the grid becomes a list in time order.
 * Everything is on the bot's clock (its time zone), whatever the viewer's computer says. The
 * day is in the address (?bot=…&date=…), so a reload or a shared link shows the same day.
 */

const PHONE = '(max-width: 720px)';

/** A media query's answer, kept up to date. */
function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export function Bookings() {
  const can = useCan();
  if (!can('bookings:read')) return <Navigate to="/" replace />;
  return <BookingsPage />;
}

const DESCRIPTION =
  'One day at a time, by resource. Click a free time to add a booking or block it; click a booking to approve, cancel or mark it.';

function BookingsPage() {
  const [params] = useSearchParams();
  const can = useCan();
  const bots = useBots();
  const taking = useMemo(
    () => (bots.data?.bots ?? []).filter((b) => b.skills.bookings === true),
    [bots.data],
  );
  const bot = taking.find((b) => b.id === params.get('bot')) ?? taking[0];
  if (bots.isPending || bots.error || !bot) {
    const first = bots.data?.bots[0];
    return (
      <div className="stack">
        <PageHeader title="Bookings" description={DESCRIPTION} />
        <ErrorNotice error={bots.error} />
        {bots.isPending ? <Loading what="your bots" /> : null}
        {bots.data && !bot ? (
          <div className="card">
            <EmptyState
              icon={CalendarOff}
              title="No bot takes bookings yet"
              action={
                first && can('bookings:setup') ? (
                  <Link className="button" to={`/bots/${first.id}/bookings`}>
                    <CalendarDays aria-hidden="true" />
                    Set up bookings
                  </Link>
                ) : (
                  <Link className="button secondary" to="/">
                    Go to your bots
                  </Link>
                )
              }
            >
              Turn bookings on in a bot’s Bookings tab and add what people can book. Its days show
              here.
            </EmptyState>
          </div>
        ) : null}
      </div>
    );
  }
  // Another bot is another day: its own selection, dialog and panel.
  return <BotDay key={bot.id} bot={bot} bots={taking} />;
}

/** What "Add booking" or "Block time" starts from: shared, so switching between them keeps it. */
interface Draft {
  mode: 'booking' | 'block';
  resourceId: string;
  date: string;
  /** "HH:MM", or empty until chosen. */
  time: string;
}

/** A resource with its column's bookings, and when it's open (null: not known here). */
interface Column {
  resource: BookingResource;
  open: Span[] | null;
  placed: Placed[];
}

function BotDay(props: { bot: BotSummary; bots: BotSummary[] }) {
  const { bot } = props;
  const botId = bot.id;
  const can = useCan();
  const canWork = can('bookings:work');
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const now = useNow(30_000);
  const setup = useBookingSetup(botId);
  const settings = setup.data?.settings ?? DEFAULT_SETTINGS;
  const tz = settings.timezone;
  const today = todayIn(tz, now);
  const asked = params.get('date');
  const day = isDate(asked) ? asked : today;
  // The day is fetched once the bot's time zone is known (its days are on its clock).
  const bookings = useDayBookings(setup.data ? botId : undefined, day, tz);
  const [showGone, setShowGone] = useState(false);
  const [opened, setOpened] = useState<{ id: string; day: string } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const narrow = useMedia(PHONE);
  /** What opened the panel, to put focus back on when it closes. */
  const opener = useRef<HTMLElement | null>(null);

  const go = (next: { bot?: string; date?: string }) => {
    // What was just done belongs to the day it was done on.
    setSaid(null);
    setParams(
      (current) => {
        const out = new URLSearchParams(current);
        if (next.bot) out.set('bot', next.bot);
        if (next.date) {
          if (next.date === today) out.delete('date');
          else out.set('date', next.date);
        }
        return out;
      },
      { replace: true },
    );
  };
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['bookings', botId] });
    void queryClient.invalidateQueries({ queryKey: ['booking-slots', botId] });
  };

  const all = useMemo(
    () => (bookings.data?.bookings ?? []).filter((b) => onDay(b, day, tz)),
    [bookings.data, day, tz],
  );
  const shown = showGone ? all : all.filter((b) => !isGone(b));
  const open =
    opened && opened.day === day
      ? (bookings.data?.bookings.find((b) => b.id === opened.id) ?? null)
      : null;
  const resources = setup.data?.resources ?? [];
  const active = resources.filter((r) => r.active);

  const openBooking = (booking: Booking, from: HTMLElement) => {
    opener.current = from;
    setOpened({ id: booking.id, day });
  };
  const closePanel = () => {
    setOpened(null);
    const back = opener.current;
    // The card that opened it, if it's still there; else the day's heading.
    requestAnimationFrame(() => {
      if (back?.isConnected) back.focus();
      else document.querySelector<HTMLElement>('#bk-day-title')?.focus();
    });
  };
  const startDraft = (mode: Draft['mode'], resourceId?: string, minutes?: number) => {
    const first = active[0];
    if (!first) return;
    setDraft({
      mode,
      resourceId: resourceId ?? first.id,
      date: day,
      time: minutes === undefined ? '' : hhmm(minutes),
    });
  };
  const done = (message: string, date?: string) => {
    setDraft(null);
    refresh();
    // Made for another day: show that day (going there clears the last message, so first).
    if (date && date !== day) go({ date });
    setSaid(message);
  };

  const ready = setup.data && bookings.data;
  return (
    <div className="bk-page">
      <PageHeader
        title="Bookings"
        description={DESCRIPTION}
        actions={
          canWork && active.length > 0 ? (
            <>
              <button type="button" className="secondary" onClick={() => startDraft('block')}>
                <Ban aria-hidden="true" />
                Block time
              </button>
              <button type="button" onClick={() => startDraft('booking')}>
                <Plus aria-hidden="true" />
                Add booking
              </button>
            </>
          ) : null
        }
      />
      <DayBar
        bot={bot}
        bots={props.bots}
        day={day}
        today={today}
        timeZone={tz}
        showGone={showGone}
        onBot={(id) => go({ bot: id })}
        onDay={(date) => go({ date })}
        onShowGone={setShowGone}
      />
      <div className="bk-said" role="status">
        {said ? (
          <div className="notice ok">
            <CircleCheck aria-hidden="true" />
            <span>{said}</span>
            <button
              type="button"
              className="ghost icon small"
              aria-label="Dismiss"
              onClick={() => setSaid(null)}
            >
              <X aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
      <ErrorNotice error={setup.error ?? bookings.error} />
      {!ready && !setup.error && !bookings.error ? <Loading what="the day" /> : null}
      {ready ? (
        active.length === 0 && all.length === 0 ? (
          <div className="card">
            <EmptyState
              icon={CalendarOff}
              title="Nothing can be booked yet"
              action={
                <Link className="button secondary" to={`/bots/${botId}/bookings`}>
                  Open {bot.name}’s Bookings tab
                </Link>
              }
            >
              Add a resource (a court, a chair, a doctor) and a service people can book.
            </EmptyState>
          </div>
        ) : (
          <div className={`bk-desk${open ? ' has-panel' : ''}${narrow ? ' is-narrow' : ''}`}>
            <div className="bk-desk-main">
              <Legend showGone={showGone} />
              {narrow ? (
                <DayList
                  day={day}
                  timeZone={tz}
                  bookings={shown}
                  openId={open?.id ?? null}
                  onOpen={openBooking}
                />
              ) : (
                <DayGrid
                  botId={botId}
                  day={day}
                  today={today}
                  now={now}
                  timeZone={tz}
                  setup={setup.data}
                  bookings={shown}
                  canAdd={canWork}
                  openId={open?.id ?? null}
                  onOpen={openBooking}
                  onSlot={(resourceId, minutes) => startDraft('booking', resourceId, minutes)}
                />
              )}
            </div>
            {open ? (
              <BookingPanel
                key={open.id}
                botId={botId}
                booking={open}
                settings={settings}
                now={now}
                canWork={canWork}
                narrow={narrow}
                onClose={closePanel}
                onDone={(message) => {
                  setSaid(message);
                  refresh();
                }}
                onRefresh={refresh}
              />
            ) : null}
          </div>
        )
      ) : null}
      {setup.data ? (
        <Dialog
          open={draft !== null}
          title={draft?.mode === 'block' ? 'Block time' : 'Add booking'}
          onClose={() => setDraft(null)}
          wide
          testId="day-dialog"
        >
          {draft ? (
            <>
              <div className="segmented bk-modes" role="group" aria-label="What to add">
                <button
                  type="button"
                  aria-pressed={draft.mode === 'booking'}
                  onClick={() => setDraft({ ...draft, mode: 'booking' })}
                >
                  <CalendarPlus aria-hidden="true" />
                  Booking
                </button>
                <button
                  type="button"
                  aria-pressed={draft.mode === 'block'}
                  onClick={() => setDraft({ ...draft, mode: 'block' })}
                >
                  <Ban aria-hidden="true" />
                  Block time
                </button>
              </div>
              {draft.mode === 'booking' ? (
                <AddBookingForm
                  botId={botId}
                  setup={setup.data}
                  draft={draft}
                  onDraft={(change) => setDraft({ ...draft, ...change })}
                  onDone={done}
                  onTaken={refresh}
                />
              ) : (
                <BlockForm
                  botId={botId}
                  setup={setup.data}
                  draft={draft}
                  onDraft={(change) => setDraft({ ...draft, ...change })}
                  onDone={done}
                />
              )}
            </>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/* ───────────── The day bar: which bot, which day ───────────── */

function DayBar(props: {
  bot: BotSummary;
  bots: BotSummary[];
  day: string;
  today: string;
  timeZone: string;
  showGone: boolean;
  onBot: (id: string) => void;
  onDay: (date: string) => void;
  onShowGone: (show: boolean) => void;
}) {
  const away = daysBetween(props.today, props.day);
  const tag = away === 0 ? 'Today' : away === 1 ? 'Tomorrow' : away === -1 ? 'Yesterday' : null;
  // Said only when the viewer's own clock shows another time, where it would matter. Clocks,
  // not names, are compared: browsers call Kolkata "Asia/Calcutta" too.
  const now = Date.now();
  const here = wallClock(now, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const there = wallClock(now, props.timeZone);
  const elsewhere = here.date !== there.date || here.minutes !== there.minutes;
  return (
    <div className="bk-daybar">
      <div className="bk-daybar-row">
        {props.bots.length > 1 ? (
          <select
            className="bk-bot-pick"
            aria-label="Bot"
            value={props.bot.id}
            onChange={(e) => props.onBot(e.target.value)}
          >
            {props.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="bk-bot-name">{props.bot.name}</span>
        )}
        <div className="bk-daynav" role="group" aria-label="Day">
          <button
            type="button"
            className="secondary icon"
            aria-label="Previous day"
            title="Previous day"
            onClick={() => props.onDay(addDays(props.day, -1))}
          >
            <ChevronLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className="secondary"
            disabled={away === 0}
            onClick={() => props.onDay(props.today)}
          >
            Today
          </button>
          <button
            type="button"
            className="secondary icon"
            aria-label="Next day"
            title="Next day"
            onClick={() => props.onDay(addDays(props.day, 1))}
          >
            <ChevronRight aria-hidden="true" />
          </button>
          <input
            type="date"
            aria-label="Date"
            value={props.day}
            onChange={(e) => {
              if (isDate(e.target.value)) props.onDay(e.target.value);
            }}
          />
        </div>
        <label className="check bk-gone-toggle">
          <input
            type="checkbox"
            checked={props.showGone}
            onChange={(e) => props.onShowGone(e.target.checked)}
          />
          <span>Show cancelled</span>
        </label>
      </div>
      <div className="bk-day-title" aria-live="polite">
        <h2 id="bk-day-title" tabIndex={-1}>
          {longDayLabel(props.day, props.today)}
        </h2>
        {tag ? <Badge tone={away === 0 ? 'accent' : ''}>{tag}</Badge> : null}
        {elsewhere ? <span className="muted small">Times in {props.timeZone}</span> : null}
      </div>
    </div>
  );
}

function Legend(props: { showGone: boolean }) {
  const looks = props.showGone ? [...LEGEND, LOOKS.cancelled, LOOKS.expired] : LEGEND;
  return (
    <ul className="bk-legend" aria-label="What each kind looks like">
      {looks.map((look) => (
        <li key={look.label} className={`is-${look.tone}`}>
          <span className="bk-legend-mark" aria-hidden="true">
            <look.icon />
          </span>
          {look.label}
        </li>
      ))}
    </ul>
  );
}

/* ───────────── The grid: one column per resource ───────────── */

const SLOT = 30;

function DayGrid(props: {
  botId: string;
  day: string;
  today: string;
  now: number;
  timeZone: string;
  setup: BookingSetup;
  bookings: Booking[];
  canAdd: boolean;
  openId: string | null;
  onOpen: (booking: Booking, from: HTMLElement) => void;
  onSlot: (resourceId: string, minutes: number) => void;
}) {
  const { day, timeZone: tz, setup } = props;
  const headId = useId();
  const board = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<string, HTMLButtonElement>());
  const [active, setActive] = useState<{ col: number; row: number } | null>(null);

  // Columns: the resources in use, then archived ones that still have bookings on this day,
  // and any other resource a booking names.
  const columns = useMemo((): Column[] => {
    const list = setup.resources.filter((r) => r.active);
    for (const r of setup.resources) {
      if (!r.active && props.bookings.some((b) => b.resourceId === r.id)) list.push(r);
    }
    for (const b of props.bookings) {
      if (!list.some((r) => r.id === b.resourceId)) {
        list.push({
          id: b.resourceId,
          name: b.resourceName,
          hours: null,
          active: false,
          createdAt: '',
        });
      }
    }
    return list.map((resource) => {
      const hours = resource.hours ?? setup.botHours ?? null;
      return {
        resource,
        open: hours ? openSpans(hours, day) : null,
        placed: placeBookings(
          props.bookings.filter((b) => b.resourceId === resource.id),
          day,
          tz,
        ),
      };
    });
  }, [setup, props.bookings, day, tz]);

  const known = columns.flatMap((c) => c.open ?? []);
  const unknown = columns.some((c) => c.open === null);
  const [from, to] = gridRange(
    [...known, ...(unknown ? [FALLBACK_HOURS] : [])],
    columns.flatMap((c) => c.placed),
  );
  const rows = Math.max(1, (to - from) / SLOT);
  const hours = Array.from({ length: (to - from) / 60 + 1 }, (_, i) => from + i * 60);
  const nowMinutes = props.day === props.today ? minutesIntoDay(props.now, day, tz) : null;
  const showNow = nowMinutes !== null && nowMinutes >= from && nowMinutes <= to;
  // Only resources in use take new bookings: they come first, so their columns are 0…n-1.
  const slotColumns = props.canAdd ? columns.filter((c) => c.resource.active).length : 0;
  const firstRow = showNow ? Math.min(rows - 1, Math.floor((nowMinutes - from) / SLOT)) : 0;
  const at = {
    col: Math.min(active?.col ?? 0, Math.max(0, slotColumns - 1)),
    row: Math.min(active?.row ?? firstRow, rows - 1),
  };

  // Each day opens at the first thing worth seeing: now (today), else the first booking.
  useLayoutEffect(() => {
    const el = board.current;
    if (!el) return;
    const hour = parseFloat(getComputedStyle(el).getPropertyValue('--bk-hour')) || 64;
    const first = Math.min(...columns.flatMap((c) => c.placed.map((p) => p.start)));
    const target = showNow ? nowMinutes - 60 : Number.isFinite(first) ? first - SLOT : from;
    el.scrollTop = Math.max(0, ((target - from) / 60) * hour);
    // Only when the day (or the bot) changes, not on every refresh.
  }, [day, props.botId]);

  // Arrow keys move between free times (one tab stop for the whole grid), Enter adds there.
  const moveTo = (col: number, row: number) => {
    const c = Math.max(0, Math.min(slotColumns - 1, col));
    const r = Math.max(0, Math.min(rows - 1, row));
    setActive({ col: c, row: r });
    slots.current.get(`${c}:${r}`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, col: number, row: number) => {
    const moves: Record<string, [number, number]> = {
      ArrowUp: [col, row - 1],
      ArrowDown: [col, row + 1],
      ArrowLeft: [col - 1, row],
      ArrowRight: [col + 1, row],
      Home: [col, 0],
      End: [col, rows - 1],
      PageUp: [col, row - 4],
      PageDown: [col, row + 4],
    };
    const target = moves[event.key];
    if (!target) return;
    event.preventDefault();
    moveTo(target[0], target[1]);
  };

  return (
    <div
      ref={board}
      className="bk-board"
      role="region"
      aria-label={`${dayLabel(day)} by resource`}
      style={{ '--bk-cols': columns.length, '--bk-hours': (to - from) / 60 } as CSSProperties}
    >
      <div className="bk-grid">
        <div className="bk-gutter" aria-hidden="true">
          <div className="bk-corner" />
          <div className="bk-gutter-body">
            {hours.map((m, i) => (
              <span
                key={m}
                className={`bk-hour${i === 0 ? ' is-first' : i === hours.length - 1 ? ' is-last' : ''}`}
                style={{ '--bk-at': m - from } as CSSProperties}
              >
                {clockLabel(m)}
              </span>
            ))}
          </div>
        </div>
        {columns.map((c, col) => {
          const titleId = `${headId}-${col}`;
          const closed = c.open ? closedSpans(c.open, from, to) : [];
          return (
            <section key={c.resource.id} className="bk-col" aria-labelledby={titleId}>
              <header className="bk-col-head">
                <h3 id={titleId} title={c.resource.name}>
                  {c.resource.name}
                </h3>
                <span className="bk-col-sub">{columnNote(c)}</span>
              </header>
              <div className="bk-col-body">
                {closed.map(([a, b]) => (
                  <div
                    key={a}
                    className="bk-closed"
                    aria-hidden="true"
                    style={{ '--bk-top': a - from, '--bk-len': b - a } as CSSProperties}
                  >
                    {b - a >= 45 ? <span>Closed</span> : null}
                  </div>
                ))}
                {showNow ? (
                  <div
                    className="bk-now"
                    aria-hidden="true"
                    style={{ '--bk-top': nowMinutes - from } as CSSProperties}
                  />
                ) : null}
                {c.placed.length > 0 ? (
                  <ul className="bk-cards" aria-label={`Bookings on ${c.resource.name}`}>
                    {c.placed.map((p) => (
                      <li key={p.booking.id}>
                        <BookingCard
                          placed={p}
                          from={from}
                          timeZone={tz}
                          day={day}
                          open={p.booking.id === props.openId}
                          onOpen={props.onOpen}
                        />
                      </li>
                    ))}
                  </ul>
                ) : null}
                {col < slotColumns
                  ? Array.from({ length: rows }, (_, row) => {
                      const m = from + row * SLOT;
                      const shut = c.open !== null && !c.open.some(([a, b]) => m >= a && m < b);
                      const key = `${col}:${row}`;
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            if (el) slots.current.set(key, el);
                            else slots.current.delete(key);
                          }}
                          type="button"
                          className={`bk-slot${shut ? ' is-shut' : ''}`}
                          style={{ '--bk-top': m - from } as CSSProperties}
                          tabIndex={at.col === col && at.row === row ? 0 : -1}
                          aria-label={`Add at ${clockLabel(m)} on ${c.resource.name}${shut ? ', outside its hours' : ''}`}
                          onFocus={() => setActive({ col, row })}
                          onKeyDown={(e) => onKey(e, col, row)}
                          onClick={() => props.onSlot(c.resource.id, m)}
                        >
                          <span className="bk-slot-hint" aria-hidden="true">
                            <Plus />
                            {clockLabel(m)}
                          </span>
                        </button>
                      );
                    })
                  : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** Under a column's name: its hours that day, or why it takes no bookings. */
function columnNote(c: Column): string {
  if (!c.resource.active) return 'Archived';
  if (c.open === null) return 'The bot’s hours';
  if (c.open.length === 0) return 'Closed all day';
  return c.open.map(([a, b]) => timeRangeLabel(a, b)).join(', ');
}

/** A booking's time on the shown day: "6–7 pm" (its real start and end, even past midnight). */
function timeOf(booking: Booking, day: string, timeZone: string): string {
  return timeRangeLabel(
    minutesIntoDay(booking.startsAt, day, timeZone),
    minutesIntoDay(booking.endsAt, day, timeZone),
  );
}

/** What a booking is called for screen readers and on hover: who, when, its status, what. */
function cardName(booking: Booking, day: string, timeZone: string): string {
  const look = lookOf(booking);
  return [
    titleOf(booking),
    timeOf(booking, day, timeZone),
    look.label,
    booking.kind === 'booking' ? booking.serviceName : null,
    dayPaymentLookOf(booking)?.label,
    booking.customerNotified === false ? 'customer not told' : null,
  ]
    .filter(Boolean)
    .join(', ');
}

/** How the advance stands, beside the status: its icon and word, in its own tone. */
function PaymentTag(props: { booking: Booking; className: string }) {
  const pay = dayPaymentLookOf(props.booking);
  if (!pay) return null;
  return (
    <span className={`${props.className}${pay.tone ? ` is-${pay.tone}` : ''}`}>
      <pay.icon aria-hidden="true" />
      <span className="bk-card-label">{pay.label}</span>
    </span>
  );
}

function BookingCard(props: {
  placed: Placed;
  from: number;
  day: string;
  timeZone: string;
  open: boolean;
  onOpen: (booking: Booking, from: HTMLElement) => void;
}) {
  const { placed } = props;
  const b = placed.booking;
  const look = lookOf(b);
  const Icon = look.icon;
  const length = Math.max(placed.end - placed.start, MIN_CARD_MINUTES);
  const short = length < 50;
  const name = cardName(b, props.day, props.timeZone);
  return (
    <button
      type="button"
      className={`bk-card is-${look.tone}${short ? ' is-short' : ''}${props.open ? ' is-open' : ''}${placed.cutStart ? ' cut-start' : ''}${placed.cutEnd ? ' cut-end' : ''}`}
      style={
        {
          '--bk-top': placed.start - props.from,
          '--bk-len': length,
          '--bk-lane': placed.lane,
          '--bk-lanes': placed.lanes,
        } as CSSProperties
      }
      aria-label={name}
      title={name}
      data-testid="booking-card"
      data-booking={b.id}
      onClick={(e) => props.onOpen(b, e.currentTarget)}
    >
      {/* The advance shares the status's line, so a card needs no more height for it; short
          cards keep both as icons (their words are in the name and on hover). */}
      <span className="bk-card-status">
        <Icon aria-hidden="true" />
        <span className="bk-card-label">{look.label}</span>
        <PaymentTag booking={b} className="bk-card-pay" />
      </span>
      <span className="bk-card-who">{titleOf(b)}</span>
      <span className="bk-card-time">
        {timeOf(b, props.day, props.timeZone)}
        {b.kind === 'booking' && b.serviceName ? ` · ${b.serviceName}` : ''}
      </span>
      {b.customerNotified === false ? (
        <span className="bk-card-flag">
          <PhoneOff aria-hidden="true" />
          Call them
        </span>
      ) : null}
    </button>
  );
}

/* ───────────── On a phone: the day as a list ───────────── */

function DayList(props: {
  day: string;
  timeZone: string;
  bookings: Booking[];
  openId: string | null;
  onOpen: (booking: Booking, from: HTMLElement) => void;
}) {
  const sorted = soonestFirst(props.bookings);
  if (sorted.length === 0) {
    return (
      <div className="card">
        <EmptyState icon={CalendarDays} title="Nothing booked">
          No bookings or blocks on this day.
        </EmptyState>
      </div>
    );
  }
  return (
    <ol className="bk-list" aria-label={`${dayLabel(props.day)} in time order`}>
      {sorted.map((b) => {
        const look = lookOf(b);
        return (
          <li key={b.id}>
            <button
              type="button"
              className={`bk-row is-${look.tone}${b.id === props.openId ? ' is-open' : ''}`}
              data-testid="booking-card"
              data-booking={b.id}
              onClick={(e) => props.onOpen(b, e.currentTarget)}
            >
              <span className="bk-row-time">{timeOf(b, props.day, props.timeZone)}</span>
              <span className="bk-row-main">
                <strong>{titleOf(b)}</strong>
                <span>
                  {[b.kind === 'booking' ? b.serviceName : null, b.resourceName]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <PaymentTag booking={b} className="bk-row-pay" />
                {b.customerNotified === false ? (
                  <span className="bk-card-flag">
                    <PhoneOff aria-hidden="true" />
                    Customer not told: call them
                  </span>
                ) : null}
              </span>
              <span className="bk-row-status">
                <look.icon aria-hidden="true" />
                {look.label}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/* ───────────── A booking's side panel ───────────── */

type Action =
  | { kind: 'approve' }
  | { kind: 'decline' }
  | { kind: 'cancel'; reason: string }
  | { kind: 'status'; status: 'completed' | 'no_show' }
  | { kind: 'refund' };

/** Whether the customer was told, if the answer says (else the refreshed booking will). */
function toldIn(answer: unknown): boolean | undefined {
  const a = answer as { customerNotified?: boolean; booking?: { customerNotified?: boolean } };
  return a?.customerNotified ?? a?.booking?.customerNotified;
}

/** The booking as an action's answer has it (the booking, or `{ booking }`), as far as it says. */
function answered(answer: unknown): Partial<Booking> {
  const a = (answer ?? {}) as Partial<Booking> & { booking?: Partial<Booking> };
  return a.booking ?? a;
}

/**
 * After the team cancels or declines a booking whose advance was paid, where that money is: the
 * API refunds it in full by itself (§11).
 */
function refundNote(after: Partial<Booking>, amount: string): string {
  switch (after.paymentStatus) {
    case 'refunded':
      return ` Their ${amount} advance goes back to them in 5–7 working days.`;
    case 'refund_pending':
      return ` Their ${amount} advance is being refunded: Razorpay hasn't answered yet; Replyo tries again every minute.`;
    case 'refund_failed':
      return ` Refunding their ${amount} advance failed: an owner or admin can try again with “Refund advance”.`;
    default:
      return '';
  }
}

/** A refund Razorpay turned down comes back as an answer, not an error: to the person, it failed. */
const REFUND_REFUSED =
  'Razorpay didn’t accept the refund just now. Try again in a while; if it keeps failing, check your Razorpay dashboard.';

const CANCELLED_BY = { customer: 'the customer', team: 'your team', system: 'Replyo' } as const;

function BookingPanel(props: {
  botId: string;
  booking: Booking;
  settings: BookingSettings;
  now: number;
  canWork: boolean;
  narrow: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
  /** Fetch the day again, saying nothing: after a refusal, the booking may have moved on. */
  onRefresh: () => void;
}) {
  const b = props.booking;
  const tz = props.settings.timezone;
  const can = useCan();
  // Money leaves the business's account: owners and admins only (§14).
  const canSetup = can('bookings:setup');
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [confirming, setConfirming] = useState<'cancel' | 'decline' | 'unblock' | 'refund' | null>(
    null,
  );
  const [reason, setReason] = useState('');
  const look = lookOf(b);
  const pay = paymentLookOf(b);
  const who = b.customerName?.trim() || 'the customer';
  const when = slotLabel(b.startsAt, b.endsAt, tz);
  const advance = rupees(b.advancePaise);
  const started = props.now >= Date.parse(b.startsAt);
  const ended = props.now >= Date.parse(b.endsAt);
  // Waiting for approval past this, it is declined by itself (§3).
  const decideBy = Date.parse(b.startsAt) - props.settings.minNoticeMinutes * 60_000;
  const fromChat = b.source === 'chat' && b.conversationId !== null;

  // Opening it puts screen readers and the keyboard on its title.
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: props.narrow ? false : true });
    if (!props.narrow) heading.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const act = useMutation({
    mutationFn: async (action: Action): Promise<unknown> => {
      const base = `/api/bots/${props.botId}/bookings/${b.id}`;
      switch (action.kind) {
        case 'approve':
          return post<unknown>(`${base}/approve`);
        case 'decline':
          return post<unknown>(`${base}/decline`);
        case 'cancel':
          return post<unknown>(`${base}/cancel`, action.reason ? { reason: action.reason } : {});
        case 'status':
          return post<unknown>(`${base}/status`, { status: action.status });
        case 'refund': {
          const answer = await post<unknown>(`${base}/refund`);
          if (answered(answer).paymentStatus === 'refund_failed') throw new Error(REFUND_REFUSED);
          return answer;
        }
      }
    },
    onSuccess: (answer, action) => {
      setConfirming(null);
      const after = answered(answer);
      const notTold =
        fromChat && toldIn(answer) === false
          ? ` The app didn’t allow telling ${who} now: call them.`
          : '';
      let message: string;
      if (b.kind === 'block') {
        message = `Removed the block on ${b.resourceName}, ${when}.`;
      } else if (action.kind === 'approve') {
        // With an advance, approving sends the payment link: confirmed once it's paid (§12).
        const payFirst =
          after.status === 'pending_payment'
            ? ` It’s confirmed once they pay the ${rupees(after.advancePaise ?? b.advancePaise)} advance${notTold ? '' : ' through the link in their chat'}.`
            : '';
        message = `Approved ${who}: ${when}.${payFirst}${notTold}`;
      } else if (action.kind === 'decline') {
        message = `Declined ${who}’s booking. The time is free again.${refundNote(after, advance)}${notTold}`;
      } else if (action.kind === 'cancel') {
        message = `Cancelled ${who}’s booking. The time is free again.${refundNote(after, advance)}${notTold}`;
      } else if (action.kind === 'refund') {
        message =
          after.paymentStatus === 'refund_pending'
            ? "Refund started: Razorpay hasn't answered yet; Replyo tries again every minute."
            : `Refund sent: ${advance} goes back to ${who} in 5–7 working days.`;
      } else {
        message =
          action.status === 'completed'
            ? `Marked ${who}’s booking as completed.`
            : `Marked ${who} as a no-show.`;
      }
      props.onDone(message);
    },
    onError: () => props.onRefresh(),
  });

  const busy = act.isPending;
  // The API's refusals in plain words, here and in the dialogs (problemText).
  const problem = act.error
    ? new Error(problemText(act.error, { settings: props.settings }))
    : null;
  const actions: ReactNode[] = [];
  if (props.canWork && b.kind === 'block' && !isGone(b)) {
    actions.push(
      <button
        key="unblock"
        type="button"
        className="secondary"
        disabled={busy}
        onClick={() => {
          act.reset();
          setConfirming('unblock');
        }}
      >
        <X aria-hidden="true" />
        Remove block
      </button>,
    );
  }
  if (props.canWork && b.kind === 'booking') {
    if (b.status === 'pending_approval') {
      actions.push(
        <button
          key="approve"
          type="button"
          disabled={busy}
          onClick={() => act.mutate({ kind: 'approve' })}
        >
          <CircleCheck aria-hidden="true" />
          Approve
        </button>,
        <button
          key="decline"
          type="button"
          className="secondary danger"
          disabled={busy}
          onClick={() => {
            act.reset();
            setConfirming('decline');
          }}
        >
          <X aria-hidden="true" />
          Decline
        </button>,
      );
    }
    if (b.status === 'confirmed' && started) {
      actions.push(
        <button
          key="completed"
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => act.mutate({ kind: 'status', status: 'completed' })}
        >
          <LOOKS.completed.icon aria-hidden="true" />
          Mark completed
        </button>,
        <button
          key="no-show"
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => act.mutate({ kind: 'status', status: 'no_show' })}
        >
          <LOOKS.no_show.icon aria-hidden="true" />
          Mark no-show
        </button>,
      );
    }
    // One waiting for its advance can be cancelled too: its payment link is closed (§12).
    if ((b.status === 'confirmed' || b.status === 'pending_payment') && !started) {
      actions.push(
        <button
          key="cancel"
          type="button"
          className="secondary danger"
          disabled={busy}
          onClick={() => {
            act.reset();
            setReason('');
            setConfirming('cancel');
          }}
        >
          <X aria-hidden="true" />
          Cancel booking
        </button>,
      );
    }
  }
  if (canSetup && canRefund(b)) {
    actions.push(
      <button
        key="refund"
        type="button"
        className="secondary"
        disabled={busy}
        onClick={() => {
          act.reset();
          setConfirming('refund');
        }}
      >
        <RotateCcw aria-hidden="true" />
        Refund advance
      </button>,
    );
  }

  const facts: [string, ReactNode][] = [
    ['When', when],
    ['Resource', b.resourceName],
  ];
  if (b.kind === 'booking') {
    if (b.serviceName) facts.push(['Service', b.serviceName]);
    facts.push(['Price', priceLabel(b.pricePaise)]);
    if (b.advancePaise > 0 || pay) {
      facts.push([
        'Advance',
        <span className="bk-advance-fact" key="advance">
          <span className="bk-price">{advance}</span>
          {pay ? (
            <Badge tone={pay.tone}>
              <pay.icon aria-hidden="true" />
              {pay.label}
            </Badge>
          ) : null}
          {b.paidAt ? <span className="muted">paid {momentLabel(b.paidAt, tz)}</span> : null}
          {b.status === 'pending_payment' && b.holdExpiresAt ? (
            <span className="muted">held until {momentLabel(b.holdExpiresAt, tz)}</span>
          ) : null}
        </span>,
      ]);
    }
    facts.push(['Name', b.customerName?.trim() || '—']);
    if (b.customerPhone) {
      facts.push([
        'Phone',
        <span className="bk-phone" key="phone">
          <a href={`tel:${b.customerPhone.replace(/[^\d+]/g, '')}`}>{b.customerPhone}</a>
          {b.phoneVerified ? (
            <Badge tone="ok">
              <ShieldCheck aria-hidden="true" />
              Verified
            </Badge>
          ) : (
            <Badge>Typed in, not verified</Badge>
          )}
        </span>,
      ]);
    }
    if (b.note?.trim()) facts.push(['Note', b.note]);
  } else if (b.blockReason?.trim()) {
    facts.push(['Reason', b.blockReason]);
  }
  if (b.status === 'held' && b.holdExpiresAt) {
    facts.push(['Held until', momentLabel(b.holdExpiresAt, tz)]);
  }
  if (b.status === 'cancelled' && b.cancelledAt) {
    facts.push([
      'Cancelled',
      `${momentLabel(b.cancelledAt, tz)}${b.cancelledBy ? `, by ${CANCELLED_BY[b.cancelledBy]}` : ''}${b.cancelReason?.trim() ? `: “${b.cancelReason.trim()}”` : ''}`,
    ]);
  }
  facts.push([
    b.kind === 'block' ? 'Blocked' : 'Booked',
    `${momentLabel(b.createdAt, tz)}, ${b.source === 'chat' ? 'in the chat' : 'by your team'}`,
  ]);

  return (
    <aside
      className="bk-panel card"
      aria-labelledby={titleId}
      data-testid="booking-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !confirming && !e.defaultPrevented) {
          e.stopPropagation();
          props.onClose();
        }
      }}
    >
      <div className="bk-panel-head">
        {props.narrow ? (
          <button type="button" className="secondary small" onClick={props.onClose}>
            <ChevronLeft aria-hidden="true" />
            Back to the day
          </button>
        ) : null}
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          {titleOf(b)}
        </h2>
        {props.narrow ? null : (
          <button
            type="button"
            className="ghost icon"
            aria-label="Close"
            title="Close"
            onClick={props.onClose}
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      <p className="bk-panel-status">
        <Badge tone={look.badge}>
          <look.icon aria-hidden="true" />
          {look.label}
        </Badge>
        <span className="bk-ref">{b.reference}</span>
      </p>
      {b.customerNotified === false ? (
        <div className="notice warn bk-call" role="note">
          <PhoneOff aria-hidden="true" />
          <span>
            <strong>
              Customer not told — call them{b.customerPhone ? ` on ${b.customerPhone}` : ''}.
            </strong>{' '}
            Their app didn’t allow a message from us just now.
          </span>
        </div>
      ) : null}
      {b.status === 'pending_approval' ? (
        <p className="small muted">
          Waiting for you since {momentLabel(b.createdAt, tz)}.{' '}
          {props.now < decideBy
            ? `If it isn’t approved by ${momentLabel(new Date(decideBy).toISOString(), tz)}, it is declined and ${who} is told.`
            : `It’s too close to the start now, so it will be declined and ${who} told.`}
          {b.advancePaise > 0
            ? ` Approving sends ${who} a payment link for the ${advance} advance: it’s confirmed once they pay.`
            : ''}
        </p>
      ) : null}
      {b.status === 'held' ? (
        <p className="small muted">
          Held while {who} confirms in the chat. If they don’t, it is free again by itself.
        </p>
      ) : null}
      {b.status === 'pending_payment' ? (
        <p className="small muted">
          Waiting for {who} to pay the {advance} advance through the link in their chat. If it isn’t
          paid in time, the time is free again by itself.
        </p>
      ) : null}
      {b.paymentStatus === 'refund_pending' ? (
        <p className="small muted">
          Razorpay hasn’t confirmed the refund yet: Replyo asks again every minute.
        </p>
      ) : null}
      {b.paymentStatus === 'refund_failed' ? (
        <div className="notice warn bk-call" role="note">
          <TriangleExclamationPoint aria-hidden="true" />
          <span>
            <strong>The refund of {advance} didn’t go through.</strong>{' '}
            {canSetup
              ? 'Try “Refund advance” again in a while, or check your Razorpay dashboard.'
              : 'An owner or admin can try again.'}
          </span>
        </div>
      ) : null}
      <dl className="bk-facts">
        {facts.map(([term, value]) => (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <ReminderList booking={b} settings={props.settings} now={props.now} />
      {actions.length > 0 ? <div className="bk-panel-actions">{actions}</div> : null}
      {b.kind === 'booking' && b.status === 'confirmed' && started && !ended ? (
        <p className="small muted">It has started: mark it once you know how it went.</p>
      ) : null}
      {b.conversationId && can('conversations:read') ? (
        <p className="bk-panel-link">
          <Link to={`/conversations/${b.conversationId}`}>
            <MessageCircle aria-hidden="true" />
            Open the chat
          </Link>
        </p>
      ) : null}
      {confirming ? null : <ErrorNotice error={problem} />}

      <ConfirmDialog
        open={confirming === 'cancel'}
        title={`Cancel ${b.customerName?.trim() ? `${b.customerName.trim()}’s` : 'this'} booking?`}
        confirmLabel="Cancel booking"
        cancelLabel="Keep it"
        danger
        busy={busy}
        error={problem}
        onCancel={() => setConfirming(null)}
        onConfirm={() => act.mutate({ kind: 'cancel', reason: reason.trim() })}
      >
        <p>
          {when} on {b.resourceName} becomes free.{' '}
          {fromChat
            ? `We tell ${who} in their chat if the app allows it now; if not, you’ll see a reminder to call them.`
            : 'It was added by your team, so let them know yourself.'}
        </p>
        {b.paymentStatus === 'paid' ? (
          <p>Their {advance} advance is refunded in full, through Razorpay.</p>
        ) : null}
        <Field label="Reason (optional)" hint="Kept with the booking.">
          <textarea
            rows={2}
            maxLength={300}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'decline'}
        title={`Decline ${b.customerName?.trim() ? `${b.customerName.trim()}’s` : 'this'} booking?`}
        confirmLabel="Decline"
        cancelLabel="Keep it waiting"
        danger
        busy={busy}
        error={problem}
        onCancel={() => setConfirming(null)}
        onConfirm={() => act.mutate({ kind: 'decline' })}
      >
        <p>
          {when} becomes free again, and {who} is told in their chat if the app allows it now.
          {b.paymentStatus === 'paid'
            ? ` Their ${advance} advance is refunded in full, through Razorpay.`
            : ''}
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'unblock'}
        title="Remove this block?"
        confirmLabel="Remove block"
        cancelLabel="Keep it"
        busy={busy}
        error={problem}
        onCancel={() => setConfirming(null)}
        onConfirm={() => act.mutate({ kind: 'cancel', reason: '' })}
      >
        <p>
          {b.resourceName} can be booked again {when}.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'refund'}
        title={`Refund ${advance} to ${who}?`}
        confirmLabel="Refund"
        cancelLabel="Not now"
        busy={busy}
        error={problem}
        onCancel={() => setConfirming(null)}
        onConfirm={() => act.mutate({ kind: 'refund' })}
      >
        <p>
          It goes back to {who} through your Razorpay account, usually in 5–7 working days. A refund
          can’t be undone.
        </p>
        <p>
          {b.status === 'confirmed' && !started
            ? 'The booking stays as it is. To cancel it as well, use “Cancel booking” instead: that refunds the advance by itself.'
            : 'The booking stays as it is.'}
        </p>
      </ConfirmDialog>
    </aside>
  );
}

/* ───────────── Add a booking ───────────── */

/** The resources that do a service, among those in use. */
const doers = (setup: BookingSetup, serviceId: string) => {
  const service = setup.services.find((s) => s.id === serviceId);
  return setup.resources.filter(
    (r) => r.active && (!service || service.resourceIds.includes(r.id)),
  );
};

function AddBookingForm(props: {
  botId: string;
  setup: BookingSetup;
  draft: Draft;
  onDraft: (change: Partial<Draft>) => void;
  onDone: (message: string, date: string) => void;
  /** The time was taken meanwhile: show the day as it is now. */
  onTaken: () => void;
}) {
  const { setup, draft } = props;
  const tz = setup.settings.timezone;
  const freeId = useId();
  const services = setup.services.filter((s) => s.active);
  const [serviceId, setServiceId] = useState(
    () => (services.find((s) => s.resourceIds.includes(draft.resourceId)) ?? services[0])?.id ?? '',
  );
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [note, setNote] = useState('');
  const service = services.find((s) => s.id === serviceId);
  const resources = doers(setup, serviceId);
  const resource = resources.find((r) => r.id === draft.resourceId);
  const start = minutesOf(draft.time);
  const slots = useBookingSlots(props.botId, serviceId, draft.date);
  const free = useMemo(
    () =>
      [
        ...new Set(
          (slots.data?.slots ?? [])
            .filter((s) => s.resourceId === draft.resourceId)
            .map((s) => minutesIntoDay(s.startsAt, draft.date, tz))
            .filter((m) => m >= 0 && m < 1440),
        ),
      ].sort((a, b) => a - b),
    [slots.data, draft.resourceId, draft.date, tz],
  );

  const add = useMutation({
    mutationFn: (ignoreHours: boolean) =>
      post<unknown>(`/api/bots/${props.botId}/bookings`, {
        serviceId,
        resourceId: draft.resourceId,
        startsAt: instantAt(draft.date, start!, tz).toISOString(),
        customerName: name.trim(),
        ...(phone.trim() ? { customerPhone: phone.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(ignoreHours ? { ignoreHours: true } : {}),
      }),
    onSuccess: () => {
      const startsAt = instantAt(draft.date, start!, tz).toISOString();
      const endsAt = instantAt(
        draft.date,
        start! + (service?.durationMinutes ?? 0),
        tz,
      ).toISOString();
      props.onDone(
        `Booked ${name.trim()}: ${slotLabel(startsAt, endsAt, tz)} on ${resource?.name ?? 'it'}.`,
        draft.date,
      );
    },
    onError: (err) => {
      const code = problemCode(err);
      if (code === 'slot_taken' || code === 'not_found') props.onTaken();
    },
  });
  // A new choice clears the last refusal ("taken" no longer applies to another time).
  const change = (patch: Partial<Draft>) => {
    add.reset();
    props.onDraft(patch);
  };

  if (services.length === 0) {
    return (
      <div className="stack">
        <p>No services yet: a booking is for a service, like “Court · 60 min”.</p>
        <Link className="button secondary" to={`/bots/${props.botId}/bookings`}>
          Add one on the bot’s Bookings tab
        </Link>
      </div>
    );
  }

  const ready = service && resource && start !== null && name.trim() !== '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || add.isPending) return;
    add.mutate(false);
  };
  const code = problemCode(add.error);
  return (
    <form className="bk-dialog-form" onSubmit={submit} aria-label="Add booking">
      <div className="bk-fields">
        <Field label="Service">
          <select
            value={serviceId}
            onChange={(e) => {
              const next = e.target.value;
              setServiceId(next);
              const can = doers(setup, next);
              change(
                can.some((r) => r.id === draft.resourceId) ? {} : { resourceId: can[0]?.id ?? '' },
              );
            }}
          >
            {services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {s.durationMinutes} min · {priceLabel(s.pricePaise)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Resource">
          <select
            value={resource ? draft.resourceId : ''}
            onChange={(e) => change({ resourceId: e.target.value })}
          >
            {resource ? null : <option value="">Choose…</option>}
            {resources.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Date">
          <input
            type="date"
            required
            value={draft.date}
            onChange={(e) => {
              if (isDate(e.target.value)) change({ date: e.target.value });
            }}
          />
        </Field>
        <Field
          label="Start time"
          hint={
            service && start !== null
              ? `Until ${clockLabel(start + service.durationMinutes)}${service.bufferMinutes ? `, then ${service.bufferMinutes} min buffer` : ''}.`
              : `On the bot’s clock (${tz}).`
          }
        >
          <input
            type="time"
            required
            value={draft.time}
            onChange={(e) => change({ time: e.target.value })}
          />
        </Field>
      </div>
      {resource ? (
        <div className="bk-free" role="group" aria-labelledby={freeId}>
          <span id={freeId} className="bk-free-label">
            Free on {resource.name}, {dayLabel(draft.date)}
          </span>
          {slots.isPending ? (
            <span className="small muted">Finding free times…</span>
          ) : slots.error ? (
            <span className="small muted">Couldn’t list free times; you can still type one.</span>
          ) : free.length === 0 ? (
            <span className="small muted">No free times left on this day.</span>
          ) : (
            <div className="bk-times">
              {free.map((m) => (
                <button
                  key={m}
                  type="button"
                  className="bk-time"
                  aria-pressed={start === m}
                  onClick={() => change({ time: hhmm(m) })}
                >
                  {clockLabel(m)}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="small warn-text" role="status">
          {resources.length === 0
            ? `No resource in use does ${service?.name ?? 'this service'} yet: add one to it on the bot’s Bookings tab.`
            : `Choose a resource that does ${service?.name ?? 'this service'}.`}
        </p>
      )}
      <fieldset className="bk-fieldset">
        <legend>Customer</legend>
        <div className="bk-fields">
          <Field label="Customer name">
            <input
              type="text"
              required
              maxLength={100}
              autoComplete="off"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Phone (optional)" hint="So you can reach them. Not verified.">
            <input
              type="tel"
              maxLength={20}
              autoComplete="off"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </Field>
        </div>
        <Field
          label="Note (optional)"
          hint="For your team: “Booked by phone”, “Brings own racket”."
        >
          <input
            type="text"
            maxLength={300}
            autoComplete="off"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </fieldset>
      {add.error ? (
        <div className="notice error bk-problem" role="alert">
          <p>{problemText(add.error, { resource: resource?.name, settings: setup.settings })}</p>
          {code === 'outside_hours' ? (
            <button
              type="button"
              className="secondary small"
              disabled={add.isPending}
              onClick={() => add.mutate(true)}
            >
              Book it anyway, outside the hours
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="bk-dialog-actions">
        <button type="submit" disabled={!ready || add.isPending}>
          <CalendarPlus aria-hidden="true" />
          {add.isPending ? 'Adding…' : 'Add booking'}
        </button>
      </div>
    </form>
  );
}

/* ───────────── Block time ───────────── */

function BlockForm(props: {
  botId: string;
  setup: BookingSetup;
  draft: Draft;
  onDraft: (change: Partial<Draft>) => void;
  onDone: (message: string, date: string) => void;
}) {
  const { setup, draft } = props;
  const tz = setup.settings.timezone;
  const resources = setup.resources.filter((r) => r.active);
  const resource = resources.find((r) => r.id === draft.resourceId);
  const start = minutesOf(draft.time);
  // An hour by default, until someone changes the end; 00:00 as the end is midnight.
  const [until, setUntil] = useState<string | null>(null);
  const untilText =
    until ?? (start === null ? '' : hhmm(Math.min(start + 60, 1440)).replace('24:00', '00:00'));
  const typedEnd = minutesOf(untilText);
  const end = typedEnd === 0 ? 1440 : typedEnd;
  const [reason, setReason] = useState('');
  const fits = start !== null && end !== null && end > start;

  const block = useMutation({
    mutationFn: (cancelOverlapping: boolean) =>
      post<unknown>(`/api/bots/${props.botId}/booking-blocks`, {
        resourceId: draft.resourceId,
        startsAt: instantAt(draft.date, start!, tz).toISOString(),
        endsAt: instantAt(draft.date, end!, tz).toISOString(),
        reason: reason.trim(),
        ...(cancelOverlapping ? { cancelOverlapping: true } : {}),
      }),
    onSuccess: (_, cancelled) => {
      const label = slotLabel(
        instantAt(draft.date, start!, tz).toISOString(),
        instantAt(draft.date, end!, tz).toISOString(),
        tz,
      );
      props.onDone(
        cancelled
          ? `Blocked ${resource?.name ?? 'it'}, ${label}. The bookings in the way were cancelled, and their customers told where the app allows.`
          : `Blocked ${resource?.name ?? 'it'}, ${label}.`,
        draft.date,
      );
    },
  });
  const change = (patch: Partial<Draft>) => {
    block.reset();
    props.onDraft(patch);
  };
  const inTheWay = bookingsIn(block.error);
  const many = inTheWay.length !== 1;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!fits || !resource || !reason.trim() || block.isPending) return;
    block.mutate(false);
  };
  return (
    <form className="bk-dialog-form" onSubmit={submit} aria-label="Block time">
      <div className="bk-fields">
        <Field label="Resource">
          <select value={draft.resourceId} onChange={(e) => change({ resourceId: e.target.value })}>
            {resources.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Date">
          <input
            type="date"
            required
            value={draft.date}
            onChange={(e) => {
              if (isDate(e.target.value)) change({ date: e.target.value });
            }}
          />
        </Field>
        <Field label="From">
          <input
            type="time"
            required
            value={draft.time}
            onChange={(e) => change({ time: e.target.value })}
          />
        </Field>
        <Field label="Until" hint="00:00 is midnight.">
          <input
            type="time"
            required
            value={untilText}
            aria-invalid={start !== null && end !== null && !fits}
            onChange={(e) => {
              block.reset();
              setUntil(e.target.value);
            }}
          />
        </Field>
      </div>
      {start !== null && end !== null && !fits ? (
        <p className="small warn-text" role="status">
          It has to end after it starts (on the same day).
        </p>
      ) : null}
      <Field label="Reason" hint="Your team sees it on the day: maintenance, rain, a holiday.">
        <input
          type="text"
          required
          maxLength={120}
          autoComplete="off"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {problemCode(block.error) === 'has_bookings' ? (
        <div className="notice warn bk-problem" role="alert">
          <p>
            <strong>
              {inTheWay.length === 0
                ? 'There are bookings in that time.'
                : many
                  ? `${inTheWay.length} bookings are in that time.`
                  : 'A booking is in that time.'}
            </strong>{' '}
            Keep {many ? 'them' : 'it'} and choose another time, or cancel {many ? 'them' : 'it'}:
            we tell each customer in their chat where the app allows it, and show you whom to call
            where it doesn’t.
          </p>
          <BookingsInTheWay bookings={inTheWay} timeZone={tz} />
          <button
            type="button"
            className="danger"
            disabled={block.isPending}
            onClick={() => block.mutate(true)}
          >
            {many ? 'Cancel them and tell the customers' : 'Cancel it and tell the customer'}
          </button>
        </div>
      ) : block.error ? (
        <div className="notice error bk-problem" role="alert">
          <p>{problemText(block.error, { resource: resource?.name, settings: setup.settings })}</p>
        </div>
      ) : null}
      <div className="bk-dialog-actions">
        <button type="submit" disabled={!fits || !resource || !reason.trim() || block.isPending}>
          <Ban aria-hidden="true" />
          {block.isPending ? 'Blocking…' : 'Block it'}
        </button>
      </div>
    </form>
  );
}
