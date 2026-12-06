import '../styles/bookings.css';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArchiveArrowUp,
  CalendarCheck,
  CalendarDays,
  CalendarOff,
  CircleCheck,
  Copy,
  CreditCard,
  FlaskConical,
  KeyRound,
  ListChecks,
  Pencil,
  Plug,
  Plus,
  Store,
  Tag,
  TriangleExclamationPoint,
  Unplug,
  X,
} from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate } from 'react-router';
import { del, patch, post, put } from '../api';
import {
  ADVANCE_KINDS,
  advanceFormOf,
  advanceFrom,
  advanceLabel,
  bookingsIn,
  DEFAULT_SETTINGS,
  LIMITS,
  paymentsProblem,
  problemCode,
  problemText,
  soonestFirst,
  spanOf,
  useBookingPayments,
  useBookingSetup,
  WEEKDAYS,
  weeklySummary,
  type AdvanceForm,
  type NumberRule,
} from '../bookings';
import {
  minutesInWords,
  paiseOf,
  rupees,
  rupeesInput,
  slotLabel,
  wallClock,
  when,
} from '../format';
import { useCan } from '../session';
import type {
  Booking,
  BookingPayments,
  BookingResource,
  BookingService,
  BookingSettings,
  BookingSetup,
  HoursInterval,
  OpeningHours,
  Weekday,
} from '../types';
import { Badge, ConfirmDialog, CopyButton, ErrorNotice, Field, Loading, NOT_A_LOGIN } from '../ui';
import { CardHead, useBotId, useFirstTab } from './bot';
import { RemindersCard } from './bot-reminders';

/**
 * The bot's Bookings tab (docs/BOOKINGS.md): the switch, the rules (§2), the account's Razorpay
 * for advances (§11), what can be booked (services) and what gets busy (resources). Owners and
 * admins change it (`bookings:setup`); agents see it as it is. Each change is saved on its own,
 * and shows in everyone's dashboard at once (the live hint `booking.updated`).
 */
export function BookingsTab() {
  const botId = useBotId();
  const can = useCan();
  const firstTab = useFirstTab(botId);
  if (!can('bookings:read')) return <Navigate to={firstTab} replace />;
  // Another bot is another form.
  return <BookingSetupView key={botId} botId={botId} />;
}

function BookingSetupView(props: { botId: string }) {
  const { botId } = props;
  const can = useCan();
  const canSetup = can('bookings:setup');
  const setup = useBookingSetup(botId);
  if (setup.isPending) return <Loading what="the booking setup" />;
  if (setup.error) return <ErrorNotice error={setup.error} />;
  const data = setup.data;
  const settings = data.settings ?? DEFAULT_SETTINGS;
  return (
    <div className="stack bk-setup">
      {canSetup ? null : (
        <div className="notice" role="note">
          Only owners and admins can change how bookings work. You can see the setup here, and work
          with bookings on the <Link to={`/bookings?bot=${botId}`}>Bookings</Link> page.
        </div>
      )}
      <BookingSwitch botId={botId} setup={data} settings={settings} canSetup={canSetup} />
      <RulesCard botId={botId} settings={settings} canSetup={canSetup} />
      <PaymentsCard canSetup={canSetup} />
      <RemindersCard botId={botId} settings={settings} canSetup={canSetup} />
      <ResourcesCard
        botId={botId}
        resources={data.resources}
        services={data.services}
        botHours={data.botHours}
        timeZone={settings.timezone}
        canSetup={canSetup}
      />
      <ServicesCard
        botId={botId}
        services={data.services}
        resources={data.resources}
        canSetup={canSetup}
      />
    </div>
  );
}

/** After any change: the setup again, and the free times "Add booking" offers. */
function useRefreshSetup(botId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['booking-setup', botId] });
    void queryClient.invalidateQueries({ queryKey: ['booking-slots', botId] });
  };
}

/** Saved rules shown at once, before the setup comes back (no flash of the old ones). */
function useShowRules(botId: string) {
  const queryClient = useQueryClient();
  return (rules: Partial<BookingSettings>) =>
    queryClient.setQueryData<BookingSetup>(['booking-setup', botId], (old) =>
      old ? { ...old, settings: { ...(old.settings ?? DEFAULT_SETTINGS), ...rules } } : old,
    );
}

/** The rules as PUT /booking-setup/settings takes them (the time zone is the bot's, not sent). */
const rulesOf = (s: BookingSettings) => ({
  enabled: s.enabled,
  windowDays: s.windowDays,
  minNoticeMinutes: s.minNoticeMinutes,
  holdMinutes: s.holdMinutes,
  cancelDeadlineMinutes: s.cancelDeadlineMinutes,
  refundDeadlineMinutes: s.refundDeadlineMinutes,
  maxActivePerCustomer: s.maxActivePerCustomer,
  approvalRequired: s.approvalRequired,
});

/* ───────────── The switch ───────────── */

function BookingSwitch(props: {
  botId: string;
  setup: BookingSetup;
  settings: BookingSettings;
  canSetup: boolean;
}) {
  const { botId, settings } = props;
  const queryClient = useQueryClient();
  const refresh = useRefreshSetup(botId);
  const show = useShowRules(botId);
  const switchId = useId();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      put<BookingSettings>(`/api/bots/${botId}/booking-setup/settings`, {
        ...rulesOf(settings),
        enabled,
      }),
    onSuccess: (_, enabled) => {
      show({ enabled });
      refresh();
      // The bot's `bookings` skill follows the switch: so does the Bookings page's bot picker.
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
      void queryClient.invalidateQueries({ queryKey: ['bot', botId] });
    },
  });
  // While it saves, the switch shows where it's going.
  const on = toggle.isPending ? (toggle.variables ?? settings.enabled) : settings.enabled;
  const services = props.setup.services.filter((s) => s.active).length;
  const resources = props.setup.resources.filter((r) => r.active).length;
  const Icon = on ? CalendarCheck : CalendarOff;
  return (
    <section className="card" data-testid="bookings-switch">
      <div className="builder-status">
        <span className={`builder-status-icon ${on ? 'ok' : ''}`} aria-hidden="true">
          <Icon />
        </span>
        <div className="builder-status-text">
          <div className="builder-status-line">
            <h2>Bookings</h2>
            <Badge tone={on ? 'ok' : ''}>
              <span className="builder-dot" aria-hidden="true" />
              {on ? 'On' : 'Off'}
            </Badge>
          </div>
          <p>
            {on
              ? 'People can pick a time in the chat, and your team adds bookings on the Bookings page.'
              : 'Let people book a time in the chat: a court, a table, a chair, an appointment.'}
          </p>
        </div>
        {props.canSetup ? (
          <span className="bk-switch">
            <input
              id={switchId}
              type="checkbox"
              role="switch"
              checked={on}
              disabled={toggle.isPending}
              onChange={(e) => {
                toggle.reset();
                toggle.mutate(e.target.checked);
              }}
            />
            <label htmlFor={switchId}>Take bookings</label>
          </span>
        ) : null}
      </div>
      {on && (services === 0 || resources === 0) ? (
        <div className="notice warn bk-switch-note" role="note">
          Nothing can be booked yet: add {resources === 0 ? 'a resource' : null}
          {resources === 0 && services === 0 ? ' and ' : null}
          {services === 0 ? 'a service' : null} below.
        </div>
      ) : null}
      {settings.enabled && services > 0 && resources > 0 ? (
        <p className="bk-switch-link">
          <Link to={`/bookings?bot=${botId}`}>
            <CalendarDays aria-hidden="true" />
            See the day’s bookings
          </Link>
        </p>
      ) : null}
      <ErrorNotice error={toggle.error} />
    </section>
  );
}

/* ───────────── The rules (§2) ───────────── */

interface RulesForm {
  windowDays: string;
  minNoticeMinutes: string;
  holdMinutes: string;
  cancelDeadlineMinutes: string;
  refundDeadlineMinutes: string;
  maxActivePerCustomer: string;
  approvalRequired: boolean;
}

const rulesFormOf = (s: BookingSettings): RulesForm => ({
  windowDays: String(s.windowDays),
  minNoticeMinutes: String(s.minNoticeMinutes),
  holdMinutes: String(s.holdMinutes),
  cancelDeadlineMinutes: String(s.cancelDeadlineMinutes),
  refundDeadlineMinutes: String(s.refundDeadlineMinutes),
  maxActivePerCustomer: String(s.maxActivePerCustomer),
  approvalRequired: s.approvalRequired,
});

const RULE_KEYS = Object.keys(LIMITS) as NumberRule[];

/** A whole number within the rule's range, or null. */
function ruleValue(key: NumberRule, text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text);
  const { min, max } = LIMITS[key];
  return value >= min && value <= max ? value : null;
}

/** Each number: its label and unit in the form, a plain explanation, and how it reads when set. */
const RULES: Record<
  NumberRule,
  { label: string; unit: string; hint: (n: number) => ReactNode; read: (n: number) => string }
> = {
  windowDays: {
    label: 'How far ahead people can book',
    unit: 'days',
    hint: () => 'Up to this many days from today. 1 to 90 days.',
    read: (n) => `${n} ${n === 1 ? 'day' : 'days'}`,
  },
  minNoticeMinutes: {
    label: 'Minimum notice',
    unit: 'minutes',
    hint: (n) =>
      `Nothing starts sooner than this from now${n > 0 ? ` (${minutesInWords(n)})` : ''}. 0 to 2,880 minutes (2 days).`,
    read: (n) => (n === 0 ? 'None' : minutesInWords(n)),
  },
  holdMinutes: {
    label: 'Hold a picked time for',
    unit: 'minutes',
    hint: () =>
      'While someone confirms, nobody else can take their time. Then it is free again. 2 to 30 minutes.',
    read: (n) => minutesInWords(n),
  },
  cancelDeadlineMinutes: {
    label: 'Customers can cancel or move until',
    unit: 'minutes before',
    hint: (n) =>
      `${n > 0 ? `${minutesInWords(n)} before the start. ` : 'Right up to the start. '}After that, the bot gives them your contact. 0 to 10,080 minutes (a week).`,
    read: (n) => (n === 0 ? 'Up to the start' : `${minutesInWords(n)} before the start`),
  },
  // Only for services with an advance (§11). The team cancelling always refunds in full.
  refundDeadlineMinutes: {
    label: 'Refund deadline',
    unit: 'minutes before',
    hint: (n) =>
      `${n > 0 ? `A customer who cancels at least ${minutesInWords(n)} before the start gets the advance back; later, it is kept.` : 'A customer who cancels any time before the start gets the advance back.'} 0 to 10,080 minutes (a week).`,
    read: (n) => (n === 0 ? 'Up to the start' : `${minutesInWords(n)} before the start`),
  },
  maxActivePerCustomer: {
    label: 'Upcoming bookings one person can have',
    unit: 'at a time',
    hint: () =>
      'Held, waiting and confirmed bookings in one chat, so nobody takes the whole day. 1 to 10.',
    read: (n) => `${n} at a time`,
  },
};

function RulesCard(props: { botId: string; settings: BookingSettings; canSetup: boolean }) {
  const { botId, settings } = props;
  const refresh = useRefreshSetup(botId);
  const show = useShowRules(botId);
  const titleId = useId();
  const [form, setForm] = useState<RulesForm>(() => rulesFormOf(settings));
  /** The saved rules the form was last lined up with: what the person changed is measured from it. */
  const [base, setBase] = useState(settings);
  const [saved, setSaved] = useState(false);

  // A change made elsewhere (the switch, a teammate) shows here at once: fields the person
  // hasn't touched take the new values; their own unsaved edits stay.
  useEffect(() => {
    if (settings === base) return;
    const before = rulesFormOf(base);
    const after = rulesFormOf(settings);
    setForm((current) => {
      const next = { ...current };
      for (const key of Object.keys(after) as (keyof RulesForm)[]) {
        if (current[key] === before[key]) (next as Record<string, unknown>)[key] = after[key];
      }
      return next;
    });
    setBase(settings);
  }, [settings, base]);

  const save = useMutation({
    mutationFn: (rules: ReturnType<typeof rulesOf>) =>
      put<BookingSettings>(`/api/bots/${botId}/booking-setup/settings`, rules),
    onSuccess: (_, rules) => {
      setSaved(true);
      show(rules);
      refresh();
    },
  });

  if (!props.canSetup) {
    return (
      <section className="card">
        <CardHead
          icon={ListChecks}
          title="Rules"
          description={`How far ahead, how soon, and how long people have. Times are in ${settings.timezone}.`}
        />
        <dl className="bk-rules">
          {RULE_KEYS.map((key) => (
            <div key={key}>
              <dt>{RULES[key].label}</dt>
              <dd>{RULES[key].read(settings[key])}</dd>
            </div>
          ))}
          <div>
            <dt>Approve each booking</dt>
            <dd>{settings.approvalRequired ? 'Yes' : 'No: bookings are confirmed at once'}</dd>
          </div>
        </dl>
      </section>
    );
  }

  const set = <K extends keyof RulesForm>(key: K, value: RulesForm[K]) => {
    setSaved(false);
    setForm({ ...form, [key]: value });
  };
  const values = Object.fromEntries(RULE_KEYS.map((key) => [key, ruleValue(key, form[key])])) as {
    [K in NumberRule]: number | null;
  };
  const wrong = RULE_KEYS.filter((key) => values[key] === null);
  const dirty =
    RULE_KEYS.some((key) => values[key] !== settings[key]) ||
    form.approvalRequired !== settings.approvalRequired;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (wrong.length > 0 || save.isPending) return;
    save.mutate({
      ...rulesOf(settings),
      windowDays: values.windowDays!,
      minNoticeMinutes: values.minNoticeMinutes!,
      holdMinutes: values.holdMinutes!,
      cancelDeadlineMinutes: values.cancelDeadlineMinutes!,
      refundDeadlineMinutes: values.refundDeadlineMinutes!,
      maxActivePerCustomer: values.maxActivePerCustomer!,
      approvalRequired: form.approvalRequired,
    });
  };

  return (
    <form className="card" onSubmit={submit} aria-labelledby={titleId}>
      <CardHead
        icon={ListChecks}
        title={<span id={titleId}>Rules</span>}
        description={`How far ahead, how soon, and how long people have. Times are in ${settings.timezone}, the bot's time zone.`}
      />
      <div className="builder-field-grid">
        {RULE_KEYS.map((key) => {
          const rule = RULES[key];
          const value = values[key];
          return (
            <Field
              key={key}
              label={`${rule.label} (${rule.unit})`}
              hint={rule.hint(value ?? settings[key])}
            >
              <input
                type="number"
                inputMode="numeric"
                required
                min={LIMITS[key].min}
                max={LIMITS[key].max}
                step={1}
                value={form[key]}
                aria-invalid={value === null}
                onChange={(e) => set(key, e.target.value)}
              />
            </Field>
          );
        })}
      </div>
      <div className="builder-options bk-approval">
        <label className="check builder-option">
          <input
            type="checkbox"
            checked={form.approvalRequired}
            onChange={(e) => set('approvalRequired', e.target.checked)}
          />
          <span className="builder-option-icon" aria-hidden="true">
            <CircleCheck />
          </span>
          <span className="builder-option-text">
            <strong>Approve each booking yourself</strong>
            <small>
              New bookings wait on the Bookings page until you approve or decline them; the customer
              is told either way. One still waiting{' '}
              {values.minNoticeMinutes
                ? `${minutesInWords(values.minNoticeMinutes)} before it starts`
                : 'when it starts'}{' '}
              is declined, and the customer told.
            </small>
          </span>
        </label>
      </div>
      <div className="bk-form-foot">
        {wrong.length > 0 ? (
          <span className="small warn-text" role="status">
            {RULES[wrong[0]!].label}: a whole number from {LIMITS[wrong[0]!].min} to{' '}
            {LIMITS[wrong[0]!].max.toLocaleString('en-IN')}.
          </span>
        ) : (
          <span className="builder-savebar-status" role="status">
            {saved && !dirty ? (
              <>
                <CircleCheck aria-hidden="true" />
                Saved. The bot uses the new rules from its next answer.
              </>
            ) : dirty ? (
              <>
                <span className="builder-dot" aria-hidden="true" />
                You have changes that aren't saved yet.
              </>
            ) : null}
          </span>
        )}
        <button type="submit" disabled={save.isPending || wrong.length > 0}>
          {save.isPending ? 'Saving…' : 'Save rules'}
        </button>
      </div>
      <ErrorNotice error={save.error} />
    </form>
  );
}

/* ───────────── Payments: the account's own Razorpay, for advances (§11) ───────────── */

/** The card's address on the page: the services' warnings link to it. */
const PAYMENTS_CARD = 'booking-payments';

/** What Razorpay gives (the key id and secret) and what the owner makes up (the webhook secret). */
interface Keys {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

const NO_KEYS: Keys = { keyId: '', keySecret: '', webhookSecret: '' };

/**
 * One payment account for the whole account, shown on every bot's tab: the business's own
 * Razorpay, so the money goes to them, never through Replyo. Test mode only (D-111). Owners and
 * admins connect and disconnect it; agents see whether it is there.
 */
function PaymentsCard(props: { canSetup: boolean }) {
  const { canSetup } = props;
  const queryClient = useQueryClient();
  const payments = useBookingPayments();
  const titleId = useId();
  const [disconnecting, setDisconnecting] = useState(false);
  // Said once Razorpay has accepted new keys, until they are disconnected.
  const [accepted, setAccepted] = useState(false);
  const disconnect = useMutation({
    mutationFn: () => del<BookingPayments>('/api/booking-payments'),
    onSuccess: (next) => {
      setDisconnecting(false);
      setAccepted(false);
      queryClient.setQueryData(['booking-payments'], next);
    },
  });
  const p = payments.data;
  const failing = p?.connected === true && p.status === 'failing';
  // Refused while advances wait to be paid or refunded: trying again changes nothing until then.
  const blocked = problemCode(disconnect.error) === 'payments_pending';
  const onAccepted = () => setAccepted(true);

  return (
    <section
      id={PAYMENTS_CARD}
      className="card bk-payments"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-testid="booking-payments"
    >
      <CardHead
        icon={CreditCard}
        title={<span id={titleId}>Payments</span>}
        description="Customers pay an advance through your own Razorpay account, so the money goes straight to you. Test mode only; one account serves all your bots."
        actions={
          !p ? null : !p.connected ? (
            <Badge>Not connected</Badge>
          ) : failing ? (
            <Badge tone="bad">
              <span className="builder-dot" aria-hidden="true" />
              Has a problem
            </Badge>
          ) : (
            <Badge tone="ok">
              <span className="builder-dot" aria-hidden="true" />
              Connected
            </Badge>
          )
        }
      />
      {payments.isPending ? <Loading what="the payment account" /> : null}
      <ErrorNotice error={payments.error} />
      {accepted && p?.connected && !failing ? (
        <div className="notice ok builder-notice" role="status">
          <CircleCheck aria-hidden="true" />
          <span className="builder-notice-body">
            Razorpay accepted the keys. They are kept encrypted, and the secrets are never shown
            again.
          </span>
        </div>
      ) : null}
      {!p ? null : p.connected ? (
        <>
          <div className="builder-account">
            <span className="builder-account-name">
              <KeyRound aria-hidden="true" />
              <span className="bk-pay-key">{p.keyId ?? 'Razorpay'}</span>
            </span>
            <Badge tone="accent">
              <FlaskConical aria-hidden="true" />
              Test mode
            </Badge>
            {canSetup ? (
              <button
                type="button"
                className="danger small"
                onClick={() => {
                  disconnect.reset();
                  setDisconnecting(true);
                }}
              >
                <Unplug aria-hidden="true" />
                Disconnect
              </button>
            ) : null}
          </div>
          {failing ? (
            <div className="notice warn builder-notice">
              <TriangleExclamationPoint aria-hidden="true" />
              <div className="builder-notice-body">
                <p>
                  <strong>Payments aren’t working.</strong>{' '}
                  {p.lastError ?? 'Razorpay refused Replyo’s last request with these keys.'}
                </p>
                <p>
                  {canSetup
                    ? 'Reconnecting with working keys fixes it.'
                    : 'An owner or admin can fix it by reconnecting with working keys.'}{' '}
                  Until then, customers can’t pay advances.
                </p>
              </div>
            </div>
          ) : null}
          {failing && canSetup ? <KeysForm again onAccepted={onAccepted} /> : null}
          <WebhookAddress url={p.webhookUrl} />
          {p.connectedAt ? (
            <p className="small muted bk-pay-since">Keys saved {when(p.connectedAt)}.</p>
          ) : null}
        </>
      ) : canSetup ? (
        <>
          {/* Each step is one span: the list's items are grids (the website steps), which
              would put a bold word or a code on a line of its own. */}
          <ol className="builder-steps" role="list">
            <li>
              <span>
                In Razorpay’s dashboard, switch to <strong>Test mode</strong>, open Settings → API
                keys and generate a key. Copy its key id (it starts with <code>rzp_test_</code>) and
                its key secret.
              </span>
            </li>
            <li>
              <span>
                Make up a webhook secret: a long phrase nobody could guess. Razorpay asks for the
                same one when you add Replyo’s webhook address, which shows here once you’re
                connected.
              </span>
            </li>
            <li>
              <span>
                Paste all three below. Replyo checks them with Razorpay before saving them.
              </span>
            </li>
          </ol>
          <KeysForm again={false} onAccepted={onAccepted} />
        </>
      ) : (
        <p className="muted">Only owners and admins can connect Razorpay.</p>
      )}
      <ConfirmDialog
        open={disconnecting}
        title="Disconnect Razorpay?"
        confirmLabel="Disconnect"
        cancelLabel={blocked ? 'Close' : undefined}
        danger
        busy={disconnect.isPending || blocked}
        error={blocked || !disconnect.error ? null : new Error(problemText(disconnect.error))}
        onCancel={() => setDisconnecting(false)}
        onConfirm={() => disconnect.mutate()}
      >
        {blocked ? (
          <div className="notice warn" role="alert">
            <p>{problemText(disconnect.error)}</p>
          </div>
        ) : (
          <p>
            Services that ask for an advance, on every bot, stop taking bookings in the chat until
            Razorpay is connected again. Advances already paid stay in your Razorpay account.
          </p>
        )}
      </ConfirmDialog>
    </section>
  );
}

/**
 * The three keys, in password boxes. Razorpay checks the key id and secret before anything is
 * kept; a live key is refused (test mode only). The boxes are emptied once it's saved: the
 * secrets are never shown again.
 */
function KeysForm(props: { again: boolean; onAccepted: () => void }) {
  const queryClient = useQueryClient();
  const [keys, setKeys] = useState<Keys>(NO_KEYS);
  const connect = useMutation({
    mutationFn: (sent: Keys) => put<BookingPayments>('/api/booking-payments', sent),
    onSuccess: (next) => {
      setKeys(NO_KEYS);
      queryClient.setQueryData(['booking-payments'], next);
      props.onAccepted();
    },
  });
  const set = (key: keyof Keys, value: string) => {
    // A refusal was about what was typed before.
    if (connect.isError) connect.reset();
    setKeys({ ...keys, [key]: value });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (connect.isPending) return;
    connect.mutate({
      keyId: keys.keyId.trim(),
      keySecret: keys.keySecret.trim(),
      webhookSecret: keys.webhookSecret.trim(),
    });
  };
  const box = (key: keyof Keys) => (
    <input
      type="password"
      autoComplete="new-password"
      {...NOT_A_LOGIN}
      spellCheck={false}
      required
      value={keys[key]}
      onChange={(e) => set(key, e.target.value)}
    />
  );
  return (
    <form
      className="builder-connect bk-keys"
      onSubmit={submit}
      aria-label={props.again ? 'Reconnect Razorpay' : 'Connect Razorpay'}
    >
      <div className="builder-field-grid">
        <Field label="Key id">{box('keyId')}</Field>
        <Field label="Key secret">{box('keySecret')}</Field>
      </div>
      <Field label="Webhook secret">{box('webhookSecret')}</Field>
      <p className="small muted">
        Kept encrypted once Razorpay accepts them. Replyo never shows the secrets again.
      </p>
      <ErrorNotice error={connect.error ? new Error(problemText(connect.error)) : null} />
      <button type="submit" disabled={connect.isPending}>
        <Plug aria-hidden="true" />
        {connect.isPending
          ? 'Checking with Razorpay…'
          : props.again
            ? 'Reconnect'
            : 'Connect Razorpay'}
      </button>
    </form>
  );
}

/** Where Razorpay tells Replyo of a payment at once; without it, the minute check finds it. */
function WebhookAddress(props: { url: string | null }) {
  if (!props.url) {
    return (
      <p className="small muted">
        Razorpay has no address to tell this Replyo of payments, so they arrive within a minute
        instead: Replyo checks every minute.
      </p>
    );
  }
  return (
    <div className="bk-webhook">
      <div className="bk-webhook-row">
        <Field label="Webhook address">
          <input
            type="text"
            readOnly
            spellCheck={false}
            value={props.url}
            onFocus={(e) => e.currentTarget.select()}
          />
        </Field>
        <CopyButton value={props.url} />
      </div>
      <p className="small muted">
        In Razorpay, open Settings → Webhooks and add this address with the same webhook secret, for
        the event <code>payment_link.paid</code>. Without it, payments still arrive within a minute:
        Replyo checks every minute.
      </p>
    </div>
  );
}

/* ───────────── Resources ───────────── */

/** Bookings a refusal came with, soonest first (a block over them, a resource archived). */
export function BookingsInTheWay(props: { bookings: Booking[]; timeZone: string }) {
  if (props.bookings.length === 0) return null;
  const shown = soonestFirst(props.bookings).slice(0, 8);
  return (
    <ul className="bk-in-the-way">
      {shown.map((b) => (
        <li key={b.id}>
          <strong>
            {b.kind === 'block'
              ? `Blocked${b.blockReason?.trim() ? `: ${b.blockReason.trim()}` : ''}`
              : b.customerName?.trim() || b.reference}
          </strong>
          <span>
            {slotLabel(b.startsAt, b.endsAt, props.timeZone)}
            {b.kind === 'booking' && b.serviceName ? ` · ${b.serviceName}` : ''}
          </span>
        </li>
      ))}
      {props.bookings.length > shown.length ? (
        <li className="muted">and {props.bookings.length - shown.length} more</li>
      ) : null}
    </ul>
  );
}

function ResourcesCard(props: {
  botId: string;
  resources: BookingResource[];
  services: BookingService[];
  botHours: OpeningHours | null | undefined;
  timeZone: string;
  canSetup: boolean;
}) {
  const { botId, canSetup } = props;
  const refresh = useRefreshSetup(botId);
  const titleId = useId();
  const [editing, setEditing] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<BookingResource | null>(null);
  const archive = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${botId}/booking-resources/${id}`),
    onSuccess: () => {
      setArchiving(null);
      refresh();
    },
  });
  const restore = useMutation({
    mutationFn: (r: BookingResource) =>
      patch(`/api/bots/${botId}/booking-resources/${r.id}`, {
        name: r.name,
        hours: r.hours,
        active: true,
      }),
    onSuccess: refresh,
  });
  const active = props.resources.filter((r) => r.active);
  const archived = props.resources.filter((r) => !r.active);
  const inTheWay = bookingsIn(archive.error);
  const blocked = problemCode(archive.error) === 'has_bookings';
  const firstAhead = soonestFirst(inTheWay)[0];
  // Services that only this resource can do stop being bookable with it.
  const orphaned = archiving
    ? props.services.filter(
        (s) => s.active && s.resourceIds.length === 1 && s.resourceIds[0] === archiving.id,
      )
    : [];

  return (
    <section className="card" aria-labelledby={titleId}>
      <CardHead
        icon={Store}
        title={
          <span id={titleId}>
            Resources
            {active.length > 0 ? <span className="builder-count">{active.length}</span> : null}
          </span>
        }
        description="What gets busy when someone books: a turf, a court, a chair, a doctor. One booking at a time each."
        actions={
          canSetup && editing !== 'new' ? (
            <button type="button" className="secondary small" onClick={() => setEditing('new')}>
              <Plus aria-hidden="true" />
              Add resource
            </button>
          ) : null
        }
      />
      {editing === 'new' ? (
        <ResourceForm
          botId={botId}
          botHours={props.botHours}
          onDone={() => setEditing(null)}
          onSaved={refresh}
        />
      ) : null}
      {active.length === 0 && editing !== 'new' ? (
        <p className="builder-none">
          <Store aria-hidden="true" />
          No resources yet.{canSetup ? ' Add the first thing people can book.' : ''}
        </p>
      ) : null}
      {active.length > 0 ? (
        <ul className="bk-items">
          {active.map((r) =>
            editing === r.id ? (
              <li key={r.id} className="bk-item is-editing">
                <ResourceForm
                  botId={botId}
                  resource={r}
                  botHours={props.botHours}
                  onDone={() => setEditing(null)}
                  onSaved={refresh}
                />
              </li>
            ) : (
              <li key={r.id} className="bk-item" data-testid="booking-resource">
                <div className="bk-item-text">
                  <strong>{r.name}</strong>
                  <span className="bk-item-sub">
                    {r.hours ? `Own hours: ${weeklySummary(r.hours)}` : 'Uses the bot’s hours'}
                  </span>
                </div>
                {canSetup ? (
                  <div className="builder-row-actions">
                    <button
                      type="button"
                      className="secondary small"
                      aria-label={`Edit ${r.name}`}
                      onClick={() => setEditing(r.id)}
                    >
                      <Pencil aria-hidden="true" />
                      <span className="builder-btn-label">Edit</span>
                    </button>
                    <button
                      type="button"
                      className="secondary danger small"
                      aria-label={`Archive ${r.name}`}
                      onClick={() => {
                        archive.reset();
                        setArchiving(r);
                      }}
                    >
                      <Archive aria-hidden="true" />
                      <span className="builder-btn-label">Archive</span>
                    </button>
                  </div>
                ) : null}
              </li>
            ),
          )}
        </ul>
      ) : null}
      {archived.length > 0 ? (
        <details className="bk-archived">
          <summary>Archived ({archived.length})</summary>
          <ul className="bk-items">
            {archived.map((r) => (
              <li key={r.id} className="bk-item is-archived">
                <div className="bk-item-text">
                  <strong>{r.name}</strong>
                  <span className="bk-item-sub">Archived: no new bookings</span>
                </div>
                {canSetup ? (
                  <div className="builder-row-actions">
                    <button
                      type="button"
                      className="secondary small"
                      aria-label={`Bring back ${r.name}`}
                      disabled={restore.isPending}
                      onClick={() => restore.mutate(r)}
                    >
                      <ArchiveArrowUp aria-hidden="true" />
                      <span className="builder-btn-label">Bring back</span>
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <ErrorNotice error={restore.error} />
        </details>
      ) : null}
      <ConfirmDialog
        open={archiving !== null}
        title={`Archive ${archiving?.name ?? 'this resource'}?`}
        confirmLabel="Archive"
        cancelLabel={blocked ? 'Close' : undefined}
        danger
        // Refused while it has bookings ahead: trying again changes nothing.
        busy={archive.isPending || blocked}
        error={blocked ? null : archive.error}
        onCancel={() => setArchiving(null)}
        onConfirm={() => archiving && archive.mutate(archiving.id)}
      >
        {blocked ? (
          <div className="notice warn" role="alert">
            <p>
              <strong>It has bookings coming up.</strong> Cancel them on the Bookings page first, or
              archive it once they are over.
            </p>
            <BookingsInTheWay bookings={inTheWay} timeZone={props.timeZone} />
            <p>
              <Link
                to={`/bookings?bot=${botId}${firstAhead ? `&date=${wallClock(firstAhead.startsAt, props.timeZone).date}` : ''}`}
              >
                Open {firstAhead ? 'the first one' : 'the Bookings page'}
              </Link>
            </p>
          </div>
        ) : (
          <>
            <p>Nobody can book it from now on. Bookings it already had stay in your records.</p>
            {orphaned.length > 0 ? (
              <p>
                Only it does {orphaned.map((s) => s.name).join(', ')}, so{' '}
                {orphaned.length === 1 ? 'that service' : 'those services'} can’t be booked until
                another resource does {orphaned.length === 1 ? 'it' : 'them'}.
              </p>
            ) : null}
          </>
        )}
      </ConfirmDialog>
    </section>
  );
}

type Week = Record<Weekday, HoursInterval[]>;

const DEFAULT_SPAN: HoursInterval = ['09:00', '21:00'];

const everyDay = (span: HoursInterval = DEFAULT_SPAN): Week =>
  Object.fromEntries(WEEKDAYS.map((d) => [d.key, [[...span]]])) as Week;

/** The week as the editor shows it: every day, closed ones empty; "24:00" shows as "00:00". */
function weekOf(hours: OpeningHours | null): Week {
  if (!hours) return everyDay();
  return Object.fromEntries(
    WEEKDAYS.map((d) => [
      d.key,
      (hours.weekly[d.key] ?? []).map(([start, end]): HoursInterval => [
        start,
        end === '24:00' ? '00:00' : end,
      ]),
    ]),
  ) as Week;
}

/** What's wrong with the week, if anything, in words. */
function weekProblem(week: Week): string | null {
  let open = false;
  for (const day of WEEKDAYS) {
    for (const [start, end] of week[day.key]) {
      if (!start || !end) return `${day.long}: fill in both times, or remove that line.`;
      if (start === end && start !== '00:00') {
        return `${day.long}: it opens and closes at the same time.`;
      }
      open = true;
    }
  }
  return open ? null : 'Open it on at least one day, or use the bot’s hours.';
}

/** The week as the API keeps it: closed days left out; 00:00 to 00:00 is open all day. */
function weeklyOf(week: Week): OpeningHours['weekly'] {
  const weekly: OpeningHours['weekly'] = {};
  for (const day of WEEKDAYS) {
    const spans = week[day.key].map(([start, end]): HoursInterval =>
      start === '00:00' && end === '00:00' ? ['00:00', '24:00'] : [start, end],
    );
    if (spans.length > 0) weekly[day.key] = spans;
  }
  return weekly;
}

function ResourceForm(props: {
  botId: string;
  resource?: BookingResource;
  botHours: OpeningHours | null | undefined;
  onDone: () => void;
  onSaved: () => void;
}) {
  const original = props.resource;
  const groupName = useId();
  const [name, setName] = useState(original?.name ?? '');
  // New resources start with hours of their own: the bot's are set outside the dashboard.
  const [own, setOwn] = useState(original ? original.hours !== null : true);
  const [week, setWeek] = useState<Week>(() => weekOf(original?.hours ?? null));
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const hours: OpeningHours | null = own
        ? {
            // Holidays and special days set elsewhere stay as they are.
            ...(original?.hours ?? {}),
            weekly: weeklyOf(week),
          }
        : null;
      const body = { name: name.trim(), hours };
      return original
        ? patch(`/api/bots/${props.botId}/booking-resources/${original.id}`, body)
        : post(`/api/bots/${props.botId}/booking-resources`, body);
    },
    onSuccess: () => {
      props.onSaved();
      props.onDone();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const wrong = own ? weekProblem(week) : null;
    setProblem(wrong);
    if (wrong || save.isPending) return;
    save.mutate();
  };
  return (
    <form
      className="bk-form"
      onSubmit={submit}
      aria-label={original ? `Edit ${original.name}` : 'Add a resource'}
    >
      <Field label="Name" hint="What your team and customers call it: Turf A, Court 2, Dr. Rao.">
        <input
          type="text"
          required
          maxLength={80}
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <fieldset className="bk-fieldset">
        <legend>When it can be booked</legend>
        <label className="check">
          <input
            type="radio"
            name={groupName}
            checked={own}
            onChange={() => {
              setOwn(true);
              setProblem(null);
            }}
          />
          <span>
            Its own hours
            <small className="bk-choice-note">A week of hours for this one.</small>
          </span>
        </label>
        <label className="check">
          <input
            type="radio"
            name={groupName}
            checked={!own}
            onChange={() => {
              setOwn(false);
              setProblem(null);
            }}
          />
          <span>
            The bot’s hours
            <small className="bk-choice-note">
              {props.botHours
                ? weeklySummary(props.botHours)
                : 'The opening hours set for the bot, which it also tells customers.'}
            </small>
          </span>
        </label>
      </fieldset>
      {own ? <WeekEditor week={week} onChange={setWeek} /> : null}
      {problem ? (
        <p className="small warn-text" role="alert">
          {problem}
        </p>
      ) : null}
      <ErrorNotice error={save.error} />
      <div className="row">
        <button type="submit" disabled={save.isPending || !name.trim()}>
          {save.isPending ? 'Saving…' : original ? 'Save resource' : 'Add resource'}
        </button>
        <button type="button" className="secondary" onClick={props.onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * A week of opening hours: each day open or closed, with up to four spans (a lunch break, an
 * evening shift). A span ending before it starts runs past midnight; 00:00 to 00:00 is all day.
 */
export function WeekEditor(props: { week: Week; onChange: (week: Week) => void }) {
  const { week } = props;
  const setDay = (day: Weekday, spans: HoursInterval[]) =>
    props.onChange({ ...week, [day]: spans });
  // A day switched on starts like the nearest open day before it.
  const like = (day: Weekday): HoursInterval[] => {
    const index = WEEKDAYS.findIndex((d) => d.key === day);
    for (let i = index - 1; i >= 0; i -= 1) {
      const spans = week[WEEKDAYS[i]!.key];
      if (spans.length > 0) return spans.map(([a, b]): HoursInterval => [a, b]);
    }
    return [[...DEFAULT_SPAN]];
  };
  const monday = week.mon;
  return (
    <div className="bk-week">
      {WEEKDAYS.map((day) => {
        const spans = week[day.key];
        const open = spans.length > 0;
        return (
          <div key={day.key} className="bk-week-day" role="group" aria-label={day.long}>
            <label className="check bk-week-open">
              <input
                type="checkbox"
                checked={open}
                onChange={(e) => setDay(day.key, e.target.checked ? like(day.key) : [])}
              />
              <span>{day.long}</span>
            </label>
            <div className="bk-week-spans">
              {open ? (
                spans.map(([start, end], index) => {
                  const which = spans.length > 1 ? ` (${index + 1})` : '';
                  const span = start && end ? spanOf([start, end]) : null;
                  const overnight = span !== null && span[1] > 1440;
                  const change = (at: 0 | 1, value: string) =>
                    setDay(
                      day.key,
                      spans.map((s, i): HoursInterval =>
                        i === index ? (at === 0 ? [value, s[1]] : [s[0], value]) : s,
                      ),
                    );
                  return (
                    <span key={index} className="bk-week-span">
                      <input
                        type="time"
                        required
                        aria-label={`${day.long} opens${which}`}
                        value={start}
                        onChange={(e) => change(0, e.target.value)}
                      />
                      <span aria-hidden="true">to</span>
                      <input
                        type="time"
                        required
                        aria-label={`${day.long} closes${which}`}
                        value={end}
                        onChange={(e) => change(1, e.target.value)}
                      />
                      {overnight ? <small className="muted">next day</small> : null}
                      {spans.length > 1 ? (
                        <button
                          type="button"
                          className="ghost icon small"
                          aria-label={`Remove ${day.long} hours${which}`}
                          title="Remove these hours"
                          onClick={() =>
                            setDay(
                              day.key,
                              spans.filter((_, i) => i !== index),
                            )
                          }
                        >
                          <X aria-hidden="true" />
                        </button>
                      ) : null}
                    </span>
                  );
                })
              ) : (
                <span className="bk-week-closed">Closed</span>
              )}
              {open && spans.length < 4 ? (
                <button
                  type="button"
                  className="link small bk-week-more"
                  aria-label={`Add more hours on ${day.long}`}
                  onClick={() => setDay(day.key, [...spans, ['', '']])}
                >
                  <Plus aria-hidden="true" />
                  More hours
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
      <div className="bk-week-foot">
        <button
          type="button"
          className="secondary small"
          disabled={monday.length === 0}
          onClick={() =>
            props.onChange(
              Object.fromEntries(
                WEEKDAYS.map((d) => [d.key, monday.map(([a, b]): HoursInterval => [a, b])]),
              ) as Week,
            )
          }
        >
          <Copy aria-hidden="true" />
          Use Monday’s hours every day
        </button>
        <small className="muted">
          A time ending before it starts runs past midnight; 00:00 to 00:00 is open all day.
        </small>
      </div>
    </div>
  );
}

/* ───────────── Services ───────────── */

/** "60 min · a start every 30 min · 10 min to clean up" */
export function serviceTiming(s: BookingService): string {
  return [
    `${s.durationMinutes} min`,
    s.stepMinutes !== s.durationMinutes ? `a start every ${s.stepMinutes} min` : null,
    s.bufferMinutes > 0 ? `${s.bufferMinutes} min buffer after` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export const priceLabel = (paise: number | null) =>
  paise === null ? '—' : paise === 0 ? 'Free' : rupees(paise);

function ServicesCard(props: {
  botId: string;
  services: BookingService[];
  resources: BookingResource[];
  canSetup: boolean;
}) {
  const { botId, canSetup } = props;
  const refresh = useRefreshSetup(botId);
  const titleId = useId();
  const [editing, setEditing] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<BookingService | null>(null);
  const archive = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${botId}/booking-services/${id}`),
    onSuccess: () => {
      setArchiving(null);
      refresh();
    },
  });
  const active = props.services.filter((s) => s.active);
  const archived = props.services.filter((s) => !s.active);
  const resources = props.resources.filter((r) => r.active);
  const nameOf = (id: string) => props.resources.find((r) => r.id === id)?.name ?? 'Removed';
  const canAdd = canSetup && editing !== 'new' && resources.length > 0;
  // A service that asks for an advance can't be booked in the chat without a working payment
  // account (§11): said once above the list, with the way to the Payments card, and on each one.
  const payments = useBookingPayments();
  const missing = paymentsProblem(payments.data);
  const stuck = missing ? active.filter((s) => s.advancePaise > 0) : [];
  return (
    <section className="card" aria-labelledby={titleId}>
      <CardHead
        icon={Tag}
        title={
          <span id={titleId}>
            Services
            {active.length > 0 ? <span className="builder-count">{active.length}</span> : null}
          </span>
        }
        description="What customers book: how long it takes, when it can start, its price, and which resources do it."
        actions={
          canAdd ? (
            <button type="button" className="secondary small" onClick={() => setEditing('new')}>
              <Plus aria-hidden="true" />
              Add service
            </button>
          ) : null
        }
      />
      {stuck.length > 0 ? (
        <div className="notice warn builder-notice" role="status">
          <TriangleExclamationPoint aria-hidden="true" />
          <span className="builder-notice-body">
            {missing === 'failing'
              ? 'Advances can’t be taken right now: Razorpay isn’t accepting the saved keys.'
              : 'Advances can’t be taken yet: no Razorpay account is connected.'}{' '}
            <a href={`#${PAYMENTS_CARD}`}>Go to Payments</a>
          </span>
        </div>
      ) : null}
      {editing === 'new' ? (
        <ServiceForm
          botId={botId}
          resources={resources}
          payments={missing}
          onDone={() => setEditing(null)}
          onSaved={refresh}
        />
      ) : null}
      {active.length === 0 && editing !== 'new' ? (
        <p className="builder-none">
          <Tag aria-hidden="true" />
          {resources.length === 0
            ? 'No services yet. Add a resource first: a service needs something to happen on.'
            : `No services yet.${canSetup ? ' Add what people can book.' : ''}`}
        </p>
      ) : null}
      {active.length > 0 ? (
        <ul className="bk-items">
          {active.map((s) => {
            if (editing === s.id) {
              return (
                <li key={s.id} className="bk-item is-editing">
                  <ServiceForm
                    botId={botId}
                    service={s}
                    resources={resources}
                    payments={missing}
                    onDone={() => setEditing(null)}
                    onSaved={refresh}
                  />
                </li>
              );
            }
            const advance = advanceLabel(s);
            return (
              <li key={s.id} className="bk-item" data-testid="booking-service">
                <div className="bk-item-text">
                  <span className="bk-item-title">
                    <strong>{s.name}</strong>
                    <span className="bk-price">{priceLabel(s.pricePaise)}</span>
                    {advance ? <span className="bk-advance">{advance}</span> : null}
                  </span>
                  <span className="bk-item-sub">{serviceTiming(s)}</span>
                  {s.description ? <span className="bk-item-sub">{s.description}</span> : null}
                  <span className="bk-item-sub">
                    On {s.resourceIds.map(nameOf).join(', ') || 'no resource yet'}
                  </span>
                  {missing && s.advancePaise > 0 ? (
                    <span className="bk-item-flag">
                      <TriangleExclamationPoint aria-hidden="true" />
                      {missing === 'failing'
                        ? "Needs an advance, but Razorpay isn't accepting the saved keys: customers can't pay it until that's fixed."
                        : "Needs an advance, but no Razorpay account is connected: it can't be booked in the chat yet."}
                    </span>
                  ) : null}
                </div>
                {canSetup ? (
                  <div className="builder-row-actions">
                    <button
                      type="button"
                      className="secondary small"
                      aria-label={`Edit ${s.name}`}
                      onClick={() => setEditing(s.id)}
                    >
                      <Pencil aria-hidden="true" />
                      <span className="builder-btn-label">Edit</span>
                    </button>
                    <button
                      type="button"
                      className="secondary danger small"
                      aria-label={`Archive ${s.name}`}
                      onClick={() => {
                        archive.reset();
                        setArchiving(s);
                      }}
                    >
                      <Archive aria-hidden="true" />
                      <span className="builder-btn-label">Archive</span>
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {archived.length > 0 ? (
        <details className="bk-archived">
          <summary>Archived ({archived.length})</summary>
          <ul className="bk-items">
            {archived.map((s) => (
              <li key={s.id} className="bk-item is-archived">
                <div className="bk-item-text">
                  <strong>{s.name}</strong>
                  <span className="bk-item-sub">
                    {serviceTiming(s)} · {priceLabel(s.pricePaise)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <ConfirmDialog
        open={archiving !== null}
        title={`Archive ${archiving?.name ?? 'this service'}?`}
        confirmLabel="Archive"
        danger
        busy={archive.isPending}
        error={archive.error}
        onCancel={() => setArchiving(null)}
        onConfirm={() => archiving && archive.mutate(archiving.id)}
      >
        <p>
          People can’t book it from now on. Bookings already made keep its name and price as they
          were.
        </p>
      </ConfirmDialog>
    </section>
  );
}

/** Minutes typed in a box: a whole number within the range, or null. */
function minutesValue(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

function ServiceForm(props: {
  botId: string;
  service?: BookingService;
  resources: BookingResource[];
  /** Why advances can't be taken now, if they can't: said beside the choice. */
  payments: 'not_connected' | 'failing' | null;
  onDone: () => void;
  onSaved: () => void;
}) {
  const original = props.service;
  const [name, setName] = useState(original?.name ?? '');
  const [description, setDescription] = useState(original?.description ?? '');
  const [duration, setDuration] = useState(String(original?.durationMinutes ?? 60));
  const [step, setStep] = useState(String(original?.stepMinutes ?? 60));
  const [buffer, setBuffer] = useState(String(original?.bufferMinutes ?? 0));
  const [price, setPrice] = useState(original ? rupeesInput(original.pricePaise) : '');
  const [advance, setAdvance] = useState<AdvanceForm>(() => advanceFormOf(original?.advance));
  // A new service starts on every resource there is; an edit, on its own.
  const [picked, setPicked] = useState<string[]>(
    original?.resourceIds ?? props.resources.map((r) => r.id),
  );
  // Archived resources can't take bookings: they drop out when it's saved.
  const resourceIds = picked.filter((id) => props.resources.some((r) => r.id === id));
  // Until someone sets the step, it follows the duration (a 90-minute game: a start every 90).
  const [stepTouched, setStepTouched] = useState(
    original ? original.stepMinutes !== original.durationMinutes : false,
  );
  const durationMinutes = minutesValue(duration, 5, 1440);
  const stepMinutes = minutesValue(step, 5, 1440);
  const bufferMinutes = minutesValue(buffer, 0, 1440);
  const pricePaise = paiseOf(price);
  // A free service takes no advance: the choice is kept, but none is what's shown and saved.
  const free = pricePaise === 0;
  const kind = free ? 'none' : advance.kind;
  const asked = advanceFrom(advance, pricePaise);
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        description: description.trim(),
        durationMinutes: durationMinutes!,
        stepMinutes: stepMinutes!,
        bufferMinutes: bufferMinutes!,
        pricePaise: pricePaise!,
        resourceIds,
        advance: asked.advance!,
      };
      return original
        ? patch(`/api/bots/${props.botId}/booking-services/${original.id}`, body)
        : post(`/api/bots/${props.botId}/booking-services`, body);
    },
    onSuccess: () => {
      props.onSaved();
      props.onDone();
    },
  });
  const problem =
    durationMinutes === null
      ? 'Duration: a whole number of minutes, from 5 to 1,440.'
      : stepMinutes === null
        ? 'Start every: a whole number of minutes, from 5 to 1,440.'
        : bufferMinutes === null
          ? 'Buffer: a whole number of minutes, from 0 to 1,440.'
          : price.trim() !== '' && pricePaise === null
            ? 'Price: rupees, like 1200 or 99.50.'
            : asked.problem !== null
              ? asked.problem
              : resourceIds.length === 0
                ? 'Choose at least one resource that does it.'
                : null;
  // Only once something is typed, like the price: an empty box is just not filled in yet.
  const advanceWrong =
    asked.problem !== null && (kind === 'fixed' ? advance.amount : advance.percent).trim() !== '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problem || pricePaise === null || save.isPending) return;
    save.mutate();
  };
  return (
    <form
      className="bk-form"
      onSubmit={submit}
      aria-label={original ? `Edit ${original.name}` : 'Add a service'}
    >
      <div className="builder-field-grid">
        <Field label="Name" hint="As customers would ask for it: 5-a-side match, Haircut.">
          <input
            type="text"
            required
            maxLength={80}
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Price (₹)" hint="People see it before they confirm. 0 if it’s free.">
          <input
            type="text"
            inputMode="decimal"
            required
            autoComplete="off"
            placeholder="1200"
            value={price}
            aria-invalid={price.trim() !== '' && pricePaise === null}
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
      </div>
      <div className="builder-field-grid">
        <Field
          label="Advance"
          hint={
            free
              ? 'A free service takes no advance.'
              : 'Paid in the chat, through your Razorpay account, before the booking is confirmed.'
          }
        >
          <select
            value={kind}
            disabled={free}
            onChange={(e) =>
              setAdvance({ ...advance, kind: e.target.value as AdvanceForm['kind'] })
            }
          >
            {ADVANCE_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </Field>
        {kind === 'fixed' ? (
          <Field label="Advance amount (₹)" hint="From ₹1 up to the price.">
            <input
              type="text"
              inputMode="decimal"
              required
              autoComplete="off"
              placeholder="500"
              value={advance.amount}
              aria-invalid={advanceWrong}
              onChange={(e) => setAdvance({ ...advance, amount: e.target.value })}
            />
          </Field>
        ) : kind === 'percent' ? (
          <Field label="Advance (%)" hint="Of the price, rounded up to whole rupees.">
            <input
              type="number"
              inputMode="numeric"
              required
              min={1}
              max={100}
              step={1}
              placeholder="30"
              value={advance.percent}
              aria-invalid={advanceWrong}
              onChange={(e) => setAdvance({ ...advance, percent: e.target.value })}
            />
          </Field>
        ) : null}
      </div>
      {kind !== 'none' && props.payments ? (
        <p className="small bk-advance-note">
          <TriangleExclamationPoint aria-hidden="true" />
          {props.payments === 'failing'
            ? 'Razorpay isn’t accepting the saved keys: until it does, customers can’t pay this advance.'
            : 'No Razorpay account is connected yet: until one is (under Payments, above), this service can’t be booked in the chat.'}
        </p>
      ) : null}
      <Field label="Description" hint="Optional: one line the bot can use to describe it.">
        <input
          type="text"
          maxLength={300}
          autoComplete="off"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <div className="bk-field-row">
        <Field label="Duration (minutes)" hint="How long one booking lasts.">
          <input
            type="number"
            inputMode="numeric"
            required
            min={5}
            max={1440}
            step={1}
            value={duration}
            aria-invalid={durationMinutes === null}
            onChange={(e) => {
              setDuration(e.target.value);
              if (!stepTouched) setStep(e.target.value);
            }}
          />
        </Field>
        <Field
          label="Start every (minutes)"
          hint={
            stepMinutes && stepMinutes < 60
              ? `Starts like 6:00, 6:${String(stepMinutes).padStart(2, '0')}…`
              : 'A new start time this often: 60 gives 6, 7, 8 pm.'
          }
        >
          <input
            type="number"
            inputMode="numeric"
            required
            min={5}
            max={1440}
            step={1}
            value={step}
            aria-invalid={stepMinutes === null}
            onChange={(e) => {
              setStepTouched(true);
              setStep(e.target.value);
            }}
          />
        </Field>
        <Field label="Buffer after (minutes)" hint="Time to clean up or change over. 0 for none.">
          <input
            type="number"
            inputMode="numeric"
            required
            min={0}
            max={1440}
            step={1}
            value={buffer}
            aria-invalid={bufferMinutes === null}
            onChange={(e) => setBuffer(e.target.value)}
          />
        </Field>
      </div>
      <fieldset className="bk-fieldset">
        <legend>Which resources do it</legend>
        {props.resources.length === 0 ? (
          <p className="small muted">Add a resource first.</p>
        ) : (
          <div className="bk-checks">
            {props.resources.map((r) => (
              <label key={r.id} className="check">
                <input
                  type="checkbox"
                  checked={resourceIds.includes(r.id)}
                  onChange={(e) =>
                    setPicked(
                      e.target.checked
                        ? [...resourceIds, r.id]
                        : resourceIds.filter((id) => id !== r.id),
                    )
                  }
                />
                <span>{r.name}</span>
              </label>
            ))}
          </div>
        )}
        <small className="bk-fieldset-hint">
          When several are free at once, a customer gets the one with the fewest bookings that day.
        </small>
      </fieldset>
      {problem && (name || price) ? (
        <p className="small warn-text" role="status">
          {problem}
        </p>
      ) : null}
      <ErrorNotice error={save.error} />
      <div className="row">
        <button
          type="submit"
          disabled={save.isPending || problem !== null || !name.trim() || pricePaise === null}
        >
          {save.isPending ? 'Saving…' : original ? 'Save service' : 'Add service'}
        </button>
        <button type="button" className="secondary" onClick={props.onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
