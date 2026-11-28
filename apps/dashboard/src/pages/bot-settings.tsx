import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Bot as BotIcon,
  CircleCheck,
  Contact,
  Headset,
  HeartPulse,
  Lightbulb,
  Lock,
  MessageCircle,
  MessageSquareText,
  PackageSearch,
  Palette,
  Ticket,
  Trash,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { del, patch } from '../api';
import { TEMPLATES } from '../format';
import { useCan } from '../session';
import type { Bot, Skills, Template } from '../types';
import { BotAvatar, ConfirmDialog, ErrorNotice, Field, Loading } from '../ui';
import { CardHead, useBot, useBotId, useFirstTab } from './bot';
import { useBots } from './bots';

const TONES = ['friendly', 'professional', 'warm and simple', 'short and direct'];

const SKILL_KEYS = ['handoff', 'tickets', 'orders', 'leads'] as const;

const SKILLS: { key: keyof Skills; title: string; description: string; icon: LucideIcon }[] = [
  {
    key: 'handoff',
    title: 'Hand over to a person',
    description: 'People can ask for your team (“Talk to a person”, /human).',
    icon: Headset,
  },
  {
    key: 'tickets',
    title: 'Support tickets',
    description: 'Raises a numbered ticket your team follows up on when someone has a problem.',
    icon: Ticket,
  },
  {
    key: 'orders',
    title: 'Order status',
    description: "Looks up the customer's own orders: where they are and how to track them.",
    icon: PackageSearch,
  },
  {
    key: 'leads',
    title: 'Lead capture',
    description: 'Asks interested people for their name and phone, with their consent.',
    icon: Contact,
  },
];

/** Each type's starting skills, as GET /api/bots sends them. */
type Presets = Partial<Record<Template, { grounded: boolean; skills: Skills }>>;

interface Form {
  name: string;
  handle: string;
  template: Template;
  description: string;
  instructions: string;
  tone: string;
  language: Bot['language'];
  greeting: string;
  fallbackContact: string;
  grounded: boolean;
  healthTopics: boolean;
  skills: Skills;
  budgetUsd: string;
  accentColor: string;
  avatarUrl: string;
  position: 'left' | 'right';
}

const formOf = (bot: Bot): Form => ({
  name: bot.name,
  handle: bot.handle,
  template: bot.template,
  description: bot.description ?? '',
  instructions: bot.instructions ?? '',
  tone: bot.tone ?? '',
  language: bot.language,
  greeting: bot.greeting ?? '',
  fallbackContact: bot.fallbackContact ?? '',
  grounded: bot.grounded,
  healthTopics: bot.healthTopics,
  skills: bot.skills,
  budgetUsd: String(bot.dailyBudgetMicroUsd / 1_000_000),
  accentColor: bot.appearance.accentColor ?? '#4f46e5',
  avatarUrl: bot.appearance.avatarUrl ?? '',
  position: bot.appearance.position ?? 'right',
});

const sameSkills = (a: Skills, b: Skills) =>
  SKILL_KEYS.every((key) => (a[key] === true) === (b[key] === true));

const sameField = (key: keyof Form, a: Form, b: Form) =>
  key === 'skills' ? sameSkills(a.skills, b.skills) : a[key] === b[key];

const sameForm = (a: Form, b: Form) =>
  (Object.keys(a) as (keyof Form)[]).every((key) => sameField(key, a, b));

/** The form once the saved bot went from `before` to `after`: fields not edited here follow it. */
function follow(form: Form, before: Form, after: Form): Form {
  const next = { ...form };
  const take = <K extends keyof Form>(key: K) => {
    next[key] = after[key];
  };
  for (const key of Object.keys(after) as (keyof Form)[]) {
    if (sameField(key, form, before)) take(key);
  }
  return next;
}

/**
 * What the server starts from for a type: the bot's saved skills while the type stays, else the
 * new type's starting set (it resets them). Unknown presets fall back to the saved skills.
 */
function startOf(
  template: Template,
  saved: Bot,
  presets: Presets | undefined,
): { skills: Skills; grounded: boolean } {
  const preset = template !== saved.template ? presets?.[template] : undefined;
  return preset ?? { skills: saved.skills, grounded: saved.grounded };
}

/** Make it yours: words, looks and skills. Each setting says what it changes. */
export function Settings() {
  const botId = useBotId();
  const can = useCan();
  const firstTab = useFirstTab(botId);
  if (!can('bots:write')) return <Navigate to={firstTab} replace />;
  // Another bot is another form.
  return <SettingsTab key={botId} botId={botId} />;
}

function SettingsTab(props: { botId: string }) {
  const { botId } = props;
  const can = useCan();
  const bot = useBot(botId);
  const bots = useBots();
  const presets = (bots.data as { templates?: Presets } | undefined)?.templates;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState<Form | null>(null);
  /** The saved bot the form was last lined up with: what the person changed is measured from it. */
  const [base, setBase] = useState<Bot | null>(null);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // A change made elsewhere (the assistant, another tab, a teammate) shows here at once: fields
  // the person hasn't touched take the new values; their own unsaved edits stay.
  useEffect(() => {
    const latest = bot.data;
    if (!latest || latest === base) return;
    setForm((current) =>
      current && base ? follow(current, formOf(base), formOf(latest)) : formOf(latest),
    );
    setBase(latest);
  }, [bot.data, base]);

  const save = useMutation({
    mutationFn: (f: Form) => {
      const start = bot.data
        ? startOf(f.template, bot.data, presets)
        : { skills: f.skills, grounded: f.grounded };
      // Only the skills changed here: the rest stay as the server has them (or, after a change
      // of type, as that type starts), never the old type's skills carried over.
      const changed = SKILL_KEYS.filter(
        (key) => (f.skills[key] === true) !== (start.skills[key] === true),
      );
      return patch<Bot>(`/api/bots/${botId}`, {
        name: f.name,
        // Only a changed handle is sent, so a fixed one (D-119) never stops the rest saving.
        ...(bot.data && !bot.data.handleLocked && f.handle !== bot.data.handle
          ? { handle: f.handle }
          : {}),
        template: f.template,
        description: f.description,
        instructions: f.instructions,
        tone: f.tone,
        language: f.language,
        greeting: f.greeting,
        fallbackContact: f.fallbackContact,
        ...(f.template === 'custom' && f.grounded !== start.grounded
          ? { grounded: f.grounded }
          : {}),
        healthTopics: f.healthTopics,
        ...(changed.length > 0
          ? { skills: Object.fromEntries(changed.map((key) => [key, f.skills[key] === true])) }
          : {}),
        // An empty box keeps the budget as it is; it never becomes "nothing a day".
        ...(f.budgetUsd.trim() !== '' && Number.isFinite(Number(f.budgetUsd))
          ? { dailyBudgetMicroUsd: Math.round(Number(f.budgetUsd) * 1_000_000) }
          : {}),
        appearance: {
          accentColor: f.accentColor,
          avatarUrl: f.avatarUrl.trim() || null,
          position: f.position,
        },
      });
    },
    onSuccess: (next) => {
      setForm(formOf(next));
      setSaved(true);
      queryClient.setQueryData(['bot', botId], next);
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
      // The Publish tab's link and QR code carry the handle: never show the old one.
      void queryClient.invalidateQueries({ queryKey: ['web', botId] });
    },
  });
  const remove = useMutation({
    mutationFn: () => del(`/api/bots/${botId}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
      void navigate('/');
    },
  });

  if (!form) return <Loading what="settings" />;
  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setSaved(false);
    setForm({ ...form, [key]: value });
  };
  const setSkill = (key: keyof Skills, value: boolean) =>
    set('skills', { ...form.skills, [key]: value });
  // A new type starts from its own skills (back to the saved ones for the bot's own type).
  const setTemplate = (template: Template) => {
    const start = bot.data ? startOf(template, bot.data, presets) : null;
    setSaved(false);
    setForm({
      ...form,
      template,
      ...(start ? { skills: { ...start.skills }, grounded: start.grounded } : {}),
    });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(form);
  };
  // Fixed once people may have its link (D-119): shown, but not for changing.
  const handleLocked = bot.data?.handleLocked === true;
  const dirty = bot.data
    ? !sameForm(handleLocked ? { ...form, handle: bot.data.handle } : form, formOf(bot.data))
    : false;

  return (
    <div className="stack builder-settings">
      <form onSubmit={submit} className="stack">
        <section className="card" data-testid="bot-basics">
          <CardHead
            icon={BotIcon}
            title="Basics"
            description="Its name, the name in its links, its type and what it's about."
          />
          <div className="builder-field-grid">
            <Field label="Name">
              <input
                type="text"
                required
                maxLength={80}
                value={form.name}
                onChange={(e) => set('name', e.target.value)}
              />
            </Field>
            <Field
              label="Handle"
              hint={
                handleLocked ? (
                  <span className="builder-fixed-hint" data-testid="handle-fixed">
                    <Lock aria-hidden="true" />
                    Fixed: it has been live or connected, so people may already have its link. Its
                    name can still change.
                  </span>
                ) : (
                  'Its public name in links: lowercase letters, digits and hyphens. Changing it changes its link and QR code.'
                )
              }
            >
              <input
                type="text"
                required
                readOnly={handleLocked}
                value={handleLocked ? (bot.data?.handle ?? form.handle) : form.handle}
                onChange={(e) => set('handle', e.target.value)}
              />
            </Field>
          </div>
          <Field
            label="Type"
            hint="Changing the type resets its skills to that type's starting set."
          >
            <select value={form.template} onChange={(e) => setTemplate(e.target.value as Template)}>
              {TEMPLATES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="What it's about"
            hint="One or two sentences the bot uses to introduce itself."
          >
            <textarea
              maxLength={2000}
              value={form.description}
              onChange={(e) => set('description', e.target.value)}
            />
          </Field>
        </section>

        <section className="card">
          <CardHead
            icon={MessageSquareText}
            title="How it talks"
            description="Its first words, its tone and language, and rules in your own words."
          />
          <Field label="Greeting" hint="The first thing it says.">
            <input
              type="text"
              maxLength={500}
              value={form.greeting}
              onChange={(e) => set('greeting', e.target.value)}
            />
          </Field>
          <div className="builder-field-grid">
            <Field label="Tone">
              <input
                type="text"
                list="tones"
                maxLength={200}
                value={form.tone}
                onChange={(e) => set('tone', e.target.value)}
              />
              <datalist id="tones">
                {TONES.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
            <Field label="Language">
              <select
                value={form.language}
                onChange={(e) => set('language', e.target.value as Bot['language'])}
              >
                <option value="auto">Reply in the person's language</option>
                <option value="en">Always English</option>
                <option value="hi">Always Hindi</option>
              </select>
            </Field>
          </div>
          <Field
            label="Instructions"
            hint="Extra rules in your own words, e.g. “Mention our Diwali sale”. Safety rules always come first."
          >
            <textarea
              maxLength={2000}
              value={form.instructions}
              onChange={(e) => set('instructions', e.target.value)}
            />
          </Field>
          <Field
            label="Your contact, for “I don't know”"
            hint="Shared when the bot can't help and there's no person to hand over to."
          >
            <input
              type="text"
              maxLength={300}
              value={form.fallbackContact}
              onChange={(e) => set('fallbackContact', e.target.value)}
            />
          </Field>
        </section>

        <section className="card">
          <CardHead
            icon={Zap}
            title="Skills"
            description="What it can do besides answering from your content."
          />
          <div className="builder-options">
            {SKILLS.map((skill) => (
              <label key={skill.key} className="check builder-option">
                <input
                  type="checkbox"
                  checked={form.skills[skill.key] === true}
                  onChange={(e) => setSkill(skill.key, e.target.checked)}
                />
                <span className="builder-option-icon" aria-hidden="true">
                  <skill.icon />
                </span>
                <span className="builder-option-text">
                  <strong>{skill.title}</strong>
                  <small>{skill.description}</small>
                </span>
              </label>
            ))}
            <label className="check builder-option">
              <input
                type="checkbox"
                checked={form.healthTopics}
                onChange={(e) => set('healthTopics', e.target.checked)}
              />
              <span className="builder-option-icon" aria-hidden="true">
                <HeartPulse />
              </span>
              <span className="builder-option-text">
                <strong>Health topics</strong>
                <small>Never diagnoses or suggests doses; points to a doctor.</small>
              </span>
            </label>
            {form.template === 'custom' ? (
              <label className="check builder-option">
                <input
                  type="checkbox"
                  checked={!form.grounded}
                  onChange={(e) => set('grounded', !e.target.checked)}
                />
                <span className="builder-option-icon" aria-hidden="true">
                  <Lightbulb />
                </span>
                <span className="builder-option-text">
                  <strong>Use general knowledge</strong>
                  <small>Only start-from-scratch bots may answer beyond your content.</small>
                </span>
              </label>
            ) : (
              <div className="builder-option is-note">
                <span className="builder-option-icon" aria-hidden="true">
                  <Lock />
                </span>
                <span className="builder-option-text">
                  <strong>Answers only from your content</strong>
                  <small>This type answers only from your content, or says it doesn't know.</small>
                </span>
              </div>
            )}
          </div>
        </section>

        <section className="card">
          <CardHead
            icon={Palette}
            title="Looks"
            description="Its colour and picture in the chat, and where the bubble sits."
          />
          <div className="builder-looks">
            <div>
              <Field label="Colour">
                <span className="builder-color">
                  <input
                    type="color"
                    value={form.accentColor}
                    onChange={(e) => set('accentColor', e.target.value)}
                  />
                  <code>{form.accentColor}</code>
                </span>
              </Field>
              <Field label="Picture" hint="An https:// image address, or leave empty for initials.">
                <input
                  type="url"
                  value={form.avatarUrl}
                  onChange={(e) => set('avatarUrl', e.target.value)}
                  placeholder="https://…"
                />
              </Field>
              <Field
                label="Chat bubble position"
                hint="Where the chat bubble sits on your website."
              >
                <select
                  value={form.position}
                  onChange={(e) => set('position', e.target.value as 'left' | 'right')}
                >
                  <option value="right">Bottom right</option>
                  <option value="left">Bottom left</option>
                </select>
              </Field>
            </div>
            <LooksPreview form={form} />
          </div>
        </section>

        <section className="card builder-budget">
          <CardHead
            icon={Wallet}
            title="Daily AI budget"
            description="A limit on what the bot spends on AI each day."
          />
          <Field
            label="US$ a day"
            hint="Past this, the bot answers politely that it can't right now, until midnight."
          >
            <input
              type="number"
              min={0}
              step={0.01}
              value={form.budgetUsd}
              onChange={(e) => set('budgetUsd', e.target.value)}
            />
          </Field>
        </section>

        <div className="builder-savebar">
          <ErrorNotice error={save.error} />
          <div className="builder-savebar-row">
            <span className="builder-savebar-status" role="status">
              {saved ? (
                <>
                  <CircleCheck aria-hidden="true" />
                  Saved. The bot uses the new settings from its next answer.
                </>
              ) : dirty ? (
                <>
                  <span className="builder-dot" aria-hidden="true" />
                  You have changes that aren't saved yet.
                </>
              ) : null}
            </span>
            <button type="submit" disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save settings'}
            </button>
          </div>
        </div>
      </form>

      {can('bots:delete') ? (
        <section className="card builder-danger">
          <CardHead
            icon={Trash}
            tone="bad"
            title="Delete this bot"
            description="It stops answering at once, its channels are disconnected and its content removed. Its conversations stay until your retention period ends."
            actions={
              <button
                type="button"
                className="danger"
                onClick={() => {
                  remove.reset();
                  setDeleting(true);
                }}
              >
                Delete bot
              </button>
            }
          />
        </section>
      ) : null}
      <ConfirmDialog
        open={deleting}
        title={`Delete ${form.name}?`}
        confirmLabel="Delete bot"
        typeToConfirm="delete"
        danger
        busy={remove.isPending}
        error={remove.error}
        onCancel={() => setDeleting(false)}
        onConfirm={() => remove.mutate()}
      >
        <p>This can't be undone.</p>
      </ConfirmDialog>
    </div>
  );
}

/** A small chat in the bot's colour, so a change shows before it's saved. Decoration only. */
function LooksPreview(props: { form: Form }) {
  const { form } = props;
  return (
    <div
      className="builder-preview"
      style={{ '--builder-accent': form.accentColor } as CSSProperties}
      aria-hidden="true"
    >
      <span className="builder-preview-label">Preview</span>
      <div className="builder-preview-window">
        <div className="builder-preview-head">
          <BotAvatar
            name={form.name}
            appearance={{ accentColor: form.accentColor, avatarUrl: form.avatarUrl }}
            size={26}
          />
          <span>{form.name.trim() || 'Your bot'}</span>
        </div>
        <div className="builder-preview-body">
          <span className="builder-preview-bubble bot">
            {form.greeting.trim() || 'Hi! How can I help you today?'}
          </span>
          <span className="builder-preview-bubble me">Do you deliver on Sundays?</span>
        </div>
      </div>
      <span className={`builder-preview-launcher ${form.position}`}>
        <MessageCircle />
      </span>
    </div>
  );
}
