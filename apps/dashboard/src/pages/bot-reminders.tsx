import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  BellOff,
  BellRing,
  ChevronDown,
  CircleCheck,
  MessageSquareText,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { put } from '../api';
import {
  REMINDER_HOURS,
  reminderLines,
  reminderName,
  useBookingTemplates,
  type ReminderLine,
} from '../bookings';
import type {
  Booking,
  BookingSettings,
  BookingSetup,
  BookingTemplates,
  WhatsAppTemplate,
} from '../types';
import { Badge, ErrorNotice, Field, Loading } from '../ui';
import { CardHead } from './bot';

/**
 * The bot's reminders, and the account's WhatsApp templates (docs/BOOKINGS.md §15), in the
 * bot's Bookings tab. Reminders are the bot's: one 24 hours before, one some hours before (on,
 * and 2, unless changed). Templates are the account's — they belong to its WhatsApp account at
 * Meta — and only matter for WhatsApp customers who last wrote more than 24 hours ago, when
 * WhatsApp takes nothing else. Owners and admins change both; agents see them.
 */
export function RemindersCard(props: {
  botId: string;
  settings: BookingSettings;
  canSetup: boolean;
}) {
  const { settings } = props;
  const titleId = useId();
  return (
    <section className="card" aria-labelledby={titleId} data-testid="booking-reminders">
      <CardHead
        icon={BellRing}
        title={<span id={titleId}>Reminders</span>}
        description="A reminder in the customer’s own chat before their booking, with how to cancel or move it."
      />
      {props.canSetup ? (
        <ReminderForm botId={props.botId} settings={settings} />
      ) : (
        <dl className="bk-rules">
          <div>
            <dt>A day before</dt>
            <dd>{settings.remindDayBefore ? 'Yes, 24 hours before' : 'No'}</dd>
          </div>
          <div>
            <dt>On the day</dt>
            <dd>
              {settings.remindHoursBefore > 0
                ? reminderName('hours', settings.remindHoursBefore)
                : 'No'}
            </dd>
          </div>
        </dl>
      )}
      <p className="small muted bk-reminder-how">
        On Telegram they arrive at once; in the web chat they wait until the customer opens it; on
        WhatsApp they go as a normal message within 24 hours of the customer’s last message, and
        after that only with the account’s reminder template, below. A booking made less than an
        hour before a reminder’s time doesn’t get that one: the confirmation is enough.
      </p>
      <TemplatesSection canSetup={props.canSetup} />
    </section>
  );
}

function ReminderForm(props: { botId: string; settings: BookingSettings }) {
  const { botId, settings } = props;
  const queryClient = useQueryClient();
  const [dayBefore, setDayBefore] = useState(settings.remindDayBefore);
  const [hours, setHours] = useState(String(settings.remindHoursBefore));
  const [saved, setSaved] = useState(false);
  // A change made elsewhere (a teammate) shows here, unless the form has edits of its own.
  const [base, setBase] = useState(settings);
  useEffect(() => {
    if (settings === base) return;
    if (dayBefore === base.remindDayBefore) setDayBefore(settings.remindDayBefore);
    if (hours === String(base.remindHoursBefore)) setHours(String(settings.remindHoursBefore));
    setBase(settings);
  }, [settings, base, dayBefore, hours]);

  const hoursValue = /^\d{1,2}$/.test(hours.trim()) ? Number(hours) : null;
  const valid =
    hoursValue !== null && hoursValue >= REMINDER_HOURS.min && hoursValue <= REMINDER_HOURS.max;
  const dirty = dayBefore !== settings.remindDayBefore || hoursValue !== settings.remindHoursBefore;

  const save = useMutation({
    mutationFn: (reminders: Pick<BookingSettings, 'remindDayBefore' | 'remindHoursBefore'>) => {
      // Every setting as it is, with the reminders changed (the time zone is read-only).
      const { timezone: _readOnly, ...rest } = settings;
      return put<BookingSettings>(`/api/bots/${botId}/booking-setup/settings`, {
        ...rest,
        ...reminders,
      });
    },
    onSuccess: (answer) => {
      setSaved(true);
      queryClient.setQueryData<BookingSetup>(['booking-setup', botId], (old) =>
        old ? { ...old, settings: answer } : old,
      );
      void queryClient.invalidateQueries({ queryKey: ['booking-setup', botId] });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || save.isPending) return;
    save.mutate({ remindDayBefore: dayBefore, remindHoursBefore: hoursValue });
  };

  return (
    <form onSubmit={submit} aria-label="Reminders">
      <div className="builder-options bk-approval">
        <label className="check builder-option">
          <input
            type="checkbox"
            checked={dayBefore}
            onChange={(e) => {
              setSaved(false);
              setDayBefore(e.target.checked);
            }}
          />
          <span className="builder-option-icon" aria-hidden="true">
            <BellRing />
          </span>
          <span className="builder-option-text">
            <strong>Remind them a day before</strong>
            <small>24 hours before the start.</small>
          </span>
        </label>
      </div>
      <div className="builder-field-grid">
        <Field
          label="And again, hours before (hours)"
          hint={
            valid && hoursValue === 0
              ? 'No second reminder. 0 to 12 hours.'
              : `${valid ? reminderName('hours', hoursValue) : 'Some hours before'} the start. 0 to 12 hours; 0 for none.`
          }
        >
          <input
            type="number"
            inputMode="numeric"
            required
            min={REMINDER_HOURS.min}
            max={REMINDER_HOURS.max}
            step={1}
            value={hours}
            aria-invalid={!valid}
            onChange={(e) => {
              setSaved(false);
              setHours(e.target.value);
            }}
          />
        </Field>
      </div>
      <div className="bk-form-foot">
        {!valid ? (
          <span className="small warn-text" role="status">
            Hours before: a whole number from 0 to 12.
          </span>
        ) : (
          <span className="builder-savebar-status" role="status">
            {saved && !dirty ? (
              <>
                <CircleCheck aria-hidden="true" />
                Saved. Reminders from now on follow it.
              </>
            ) : dirty ? (
              <>
                <span className="builder-dot" aria-hidden="true" />
                You have changes that aren't saved yet.
              </>
            ) : null}
          </span>
        )}
        <button type="submit" disabled={save.isPending || !valid || !dirty}>
          {save.isPending ? 'Saving…' : 'Save reminders'}
        </button>
      </div>
      <ErrorNotice error={save.error} />
    </form>
  );
}

/* ───────────── A booking's reminders, in the Bookings page's side panel ───────────── */

const LINE_LOOK: Record<ReminderLine['state'], { icon: LucideIcon; badge: string; tone: string }> =
  {
    sent: { icon: BellRing, badge: 'Reminded', tone: 'ok' },
    failed: { icon: BellOff, badge: 'Not delivered', tone: 'warn' },
    skipped: { icon: BellOff, badge: 'Not reminded', tone: 'warn' },
    planned: { icon: Bell, badge: 'To come', tone: '' },
    none: { icon: BellOff, badge: '', tone: '' },
  };

/**
 * "Reminded" / "Not reminded" for each reminder of a booking (§15): what happened, or what will;
 * nothing for a block, or a booking with no reminders to tell about.
 */
export function ReminderList(props: { booking: Booking; settings: BookingSettings; now: number }) {
  const lines = reminderLines(props.booking, props.settings, props.now);
  const titleId = useId();
  if (lines.length === 0) return null;
  return (
    <section
      className="bk-reminders"
      aria-labelledby={titleId}
      data-testid="booking-reminders-list"
    >
      <h3 id={titleId}>Reminders</h3>
      <ul>
        {lines.map((line) => {
          const look = LINE_LOOK[line.state];
          return (
            <li key={line.kind} className={`is-${line.state}`}>
              <look.icon aria-hidden="true" />
              <span>
                <strong>{line.name}</strong> {/* "None" is in the words already. */}
                {line.state === 'none' ? null : <Badge tone={look.tone}>{look.badge}</Badge>}
                <span className="bk-reminder-text">{line.text}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/* ───────────── The account's WhatsApp templates ───────────── */

const NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
/** The languages people approve these in most; any WhatsApp code works. */
const LANGUAGES = ['en', 'en_US', 'en_GB', 'hi'];

type Key = 'reminder' | 'update';
const WHAT: Record<Key, { title: string; when: string }> = {
  reminder: {
    title: 'Reminder template',
    when: 'Sends the reminders to WhatsApp customers who last wrote more than 24 hours ago.',
  },
  update: {
    title: 'Updates template',
    when: 'Tells those customers when your team approves, declines or cancels their booking. Without it, the Bookings page asks you to call them.',
  },
};

interface Row {
  name: string;
  language: string;
}

const rowOf = (template: WhatsAppTemplate | null): Row => ({
  name: template?.name ?? '',
  language: template?.language ?? 'en',
});

/** A row as the API takes it: null when the name is empty (no template). */
function templateOf(row: Row): WhatsAppTemplate | null | 'invalid' {
  const name = row.name.trim();
  const language = row.language.trim();
  if (!name) return null;
  return NAME.test(name) && LANGUAGE.test(language) ? { name, language } : 'invalid';
}

function TemplatesSection(props: { canSetup: boolean }) {
  const templates = useBookingTemplates();
  const headingId = useId();
  return (
    <div className="bk-templates" aria-labelledby={headingId} role="group">
      <h3 id={headingId}>
        <MessageSquareText aria-hidden="true" />
        WhatsApp templates <span className="muted small">for the whole account</span>
      </h3>
      <p className="small muted">
        More than 24 hours after a customer last wrote, WhatsApp only lets a business send a
        template Meta has approved. Create these two in WhatsApp Manager (category Utility), then
        enter their names and languages here. They're used by every bot in this account.
      </p>
      {templates.isPending ? (
        <Loading what="the templates" />
      ) : templates.error ? (
        <ErrorNotice error={templates.error} />
      ) : (
        <TemplatesForm data={templates.data} canSetup={props.canSetup} />
      )}
    </div>
  );
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function TemplatesForm(props: { data: BookingTemplates; canSetup: boolean }) {
  const { data } = props;
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<Record<Key, Row>>({
    reminder: rowOf(data.reminder),
    update: rowOf(data.update),
  });
  const [saved, setSaved] = useState(false);
  // Saved elsewhere (a teammate, another tab): rows nobody touched here take the new values.
  const [base, setBase] = useState(data);
  useEffect(() => {
    if (data === base) return;
    setRows((current) => ({
      reminder: same(current.reminder, rowOf(base.reminder))
        ? rowOf(data.reminder)
        : current.reminder,
      update: same(current.update, rowOf(base.update)) ? rowOf(data.update) : current.update,
    }));
    setBase(data);
  }, [data, base]);
  const values = { reminder: templateOf(rows.reminder), update: templateOf(rows.update) };
  const wrong = (['reminder', 'update'] as const).filter((key) => values[key] === 'invalid');
  const dirty = !same(values.reminder, data.reminder) || !same(values.update, data.update);

  const save = useMutation({
    mutationFn: (body: Record<Key, WhatsAppTemplate | null>) =>
      put<BookingTemplates>('/api/booking-templates', body),
    onSuccess: (answer) => {
      setSaved(true);
      queryClient.setQueryData(['booking-templates'], answer);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (wrong.length > 0 || save.isPending) return;
    save.mutate({
      reminder: values.reminder as WhatsAppTemplate | null,
      update: values.update as WhatsAppTemplate | null,
    });
  };
  const set = (key: Key, change: Partial<Row>) => {
    setSaved(false);
    setRows({ ...rows, [key]: { ...rows[key], ...change } });
  };

  const listId = useId();
  return (
    <form onSubmit={submit} aria-label="WhatsApp templates">
      <datalist id={listId}>
        {LANGUAGES.map((code) => (
          <option key={code} value={code} />
        ))}
      </datalist>
      {(['reminder', 'update'] as const).map((key) => {
        const current = data[key];
        const guide = data.guide[key];
        return (
          <div key={key} className="bk-template" data-testid={`template-${key}`}>
            <div className="bk-template-head">
              <strong>{WHAT[key].title}</strong>
              <Badge tone={current ? 'ok' : ''}>
                {current ? `${current.name} · ${current.language}` : 'Not set'}
              </Badge>
            </div>
            <p className="small muted">{WHAT[key].when}</p>
            {props.canSetup ? (
              <div className="bk-template-fields">
                <Field
                  label="Template name"
                  hint={`As in WhatsApp Manager, e.g. ${guide.suggestedName}. Empty: none.`}
                >
                  <input
                    type="text"
                    value={rows[key].name}
                    spellCheck={false}
                    autoCapitalize="off"
                    placeholder={guide.suggestedName}
                    aria-invalid={values[key] === 'invalid' && !NAME.test(rows[key].name.trim())}
                    onChange={(e) => set(key, { name: e.target.value })}
                  />
                </Field>
                <Field label="Language" hint="The code it was approved in: en, en_US, hi…">
                  <input
                    type="text"
                    value={rows[key].language}
                    list={listId}
                    spellCheck={false}
                    autoCapitalize="off"
                    aria-invalid={
                      values[key] === 'invalid' && !LANGUAGE.test(rows[key].language.trim())
                    }
                    onChange={(e) => set(key, { language: e.target.value })}
                  />
                </Field>
              </div>
            ) : null}
            <details className="bk-template-guide">
              <summary>
                What to submit to Meta
                <ChevronDown aria-hidden="true" className="settings-chevron" />
              </summary>
              <dl className="bk-facts">
                <div>
                  <dt>Name</dt>
                  <dd>
                    <code>{guide.suggestedName}</code>
                  </dd>
                </div>
                <div>
                  <dt>Category</dt>
                  <dd>{guide.category}</dd>
                </div>
                <div>
                  <dt>English (en)</dt>
                  <dd>
                    <code>{guide.body.en}</code>
                  </dd>
                </div>
                <div>
                  <dt>Hindi (hi)</dt>
                  <dd>
                    <code>{guide.body.hi}</code>
                  </dd>
                </div>
                <div>
                  <dt>Samples</dt>
                  <dd>
                    {guide.samples.en.map((sample, i) => (
                      <span key={i} className="bk-template-sample">
                        {`{{${i + 1}}}`} {sample}
                      </span>
                    ))}
                  </dd>
                </div>
              </dl>
              <p className="small muted">
                Keep the blanks in this order; the words around them can be your own. Replyo fills
                them in, in the language you approved.
              </p>
            </details>
          </div>
        );
      })}
      {props.canSetup ? (
        <div className="bk-form-foot">
          {wrong.length > 0 ? (
            <span className="small warn-text" role="status">
              {WHAT[wrong[0]!].title}: a name of lowercase letters, digits and _, and a language
              code like en or en_US.
            </span>
          ) : (
            <span className="builder-savebar-status" role="status">
              {saved && !dirty ? (
                <>
                  <CircleCheck aria-hidden="true" />
                  Saved for every bot in the account.
                </>
              ) : dirty ? (
                <>
                  <span className="builder-dot" aria-hidden="true" />
                  You have changes that aren't saved yet.
                </>
              ) : null}
            </span>
          )}
          <button type="submit" disabled={save.isPending || wrong.length > 0 || !dirty}>
            {save.isPending ? 'Saving…' : 'Save templates'}
          </button>
        </div>
      ) : null}
      <ErrorNotice error={save.error} />
    </form>
  );
}
