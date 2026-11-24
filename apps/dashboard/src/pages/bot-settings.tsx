import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { del, patch } from '../api';
import { TEMPLATES } from '../format';
import { useCan } from '../session';
import type { Bot, Skills, Template } from '../types';
import { BotAvatar, ConfirmDialog, ErrorNotice, Field, Loading } from '../ui';
import { useBot, useBotId } from './bot';

const TONES = ['friendly', 'professional', 'warm and simple', 'short and direct'];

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

/** Make it yours: words, looks and skills. Each setting says what it changes. */
export function Settings() {
  const botId = useBotId();
  const can = useCan();
  const bot = useBot(botId);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState<Form | null>(null);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (bot.data && !form) setForm(formOf(bot.data));
  }, [bot.data, form]);

  const save = useMutation({
    mutationFn: (f: Form) =>
      patch<Bot>(`/api/bots/${botId}`, {
        name: f.name,
        handle: f.handle,
        template: f.template,
        description: f.description,
        instructions: f.instructions,
        tone: f.tone,
        language: f.language,
        greeting: f.greeting,
        fallbackContact: f.fallbackContact,
        ...(f.template === 'custom' ? { grounded: f.grounded } : {}),
        healthTopics: f.healthTopics,
        skills: f.skills,
        // An empty box keeps the budget as it is; it never becomes "nothing a day".
        ...(f.budgetUsd.trim() !== '' && Number.isFinite(Number(f.budgetUsd))
          ? { dailyBudgetMicroUsd: Math.round(Number(f.budgetUsd) * 1_000_000) }
          : {}),
        appearance: {
          accentColor: f.accentColor,
          avatarUrl: f.avatarUrl.trim() || null,
          position: f.position,
        },
      }),
    onSuccess: (next) => {
      setForm(formOf(next));
      setSaved(true);
      queryClient.setQueryData(['bot', botId], next);
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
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
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(form);
  };

  return (
    <form onSubmit={submit} className="stack" style={{ maxWidth: 760 }}>
      <ErrorNotice error={save.error} />
      {saved ? (
        <div className="notice ok" role="status">
          Saved. The bot uses the new settings from its next answer.
        </div>
      ) : null}

      <section className="card">
        <h2>Basics</h2>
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
          hint="Its public name in links: lowercase letters, digits and hyphens."
        >
          <input
            type="text"
            required
            value={form.handle}
            onChange={(e) => set('handle', e.target.value)}
          />
        </Field>
        <Field label="Type" hint="Changing the type resets its skills to that type's starting set.">
          <select
            value={form.template}
            onChange={(e) => set('template', e.target.value as Template)}
          >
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
        <h2>How it talks</h2>
        <Field label="Greeting" hint="The first thing it says.">
          <input
            type="text"
            maxLength={500}
            value={form.greeting}
            onChange={(e) => set('greeting', e.target.value)}
          />
        </Field>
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
        <h2>Skills</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={form.skills.handoff === true}
            onChange={(e) => setSkill('handoff', e.target.checked)}
          />
          <span>
            <strong>Hand over to a person</strong> — people can ask for your team (“Talk to a
            person”, /human).
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.skills.tickets === true}
            onChange={(e) => setSkill('tickets', e.target.checked)}
          />
          <span>
            <strong>Support tickets</strong>{' '}
            <span className="muted">(arrives with customer care, Phase 5)</span>
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.skills.orders === true}
            onChange={(e) => setSkill('orders', e.target.checked)}
          />
          <span>
            <strong>Order status</strong>{' '}
            <span className="muted">(arrives with customer care, Phase 5)</span>
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.skills.leads === true}
            onChange={(e) => setSkill('leads', e.target.checked)}
          />
          <span>
            <strong>Lead capture</strong>{' '}
            <span className="muted">(arrives with lead capture, Phase 5)</span>
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.healthTopics}
            onChange={(e) => set('healthTopics', e.target.checked)}
          />
          <span>
            <strong>Health topics</strong> — never diagnoses or suggests doses; points to a doctor.
          </span>
        </label>
        {form.template === 'custom' ? (
          <label className="check">
            <input
              type="checkbox"
              checked={!form.grounded}
              onChange={(e) => set('grounded', !e.target.checked)}
            />
            <span>
              <strong>Use general knowledge</strong> — only start-from-scratch bots may answer
              beyond your content.
            </span>
          </label>
        ) : (
          <p className="muted small">
            This type answers only from your content, or says it doesn't know.
          </p>
        )}
      </section>

      <section className="card">
        <h2>Looks</h2>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <BotAvatar
            name={form.name}
            appearance={{ accentColor: form.accentColor, avatarUrl: form.avatarUrl }}
            size={56}
          />
          <div style={{ flex: 1 }}>
            <Field label="Colour">
              <input
                type="color"
                value={form.accentColor}
                onChange={(e) => set('accentColor', e.target.value)}
              />
            </Field>
            <Field label="Picture" hint="An https:// image address, or leave empty for initials.">
              <input
                type="url"
                value={form.avatarUrl}
                onChange={(e) => set('avatarUrl', e.target.value)}
                placeholder="https://…"
              />
            </Field>
            <Field label="Chat bubble position" hint="On websites, once the web kit arrives.">
              <select
                value={form.position}
                onChange={(e) => set('position', e.target.value as 'left' | 'right')}
              >
                <option value="right">Bottom right</option>
                <option value="left">Bottom left</option>
              </select>
            </Field>
          </div>
        </div>
      </section>

      <section className="card">
        <h2>Daily AI budget</h2>
        <Field
          label="US$ a day"
          hint="Past this, the bot answers politely that it can't right now, until midnight."
        >
          <input
            type="number"
            min={0}
            step={0.5}
            value={form.budgetUsd}
            onChange={(e) => set('budgetUsd', e.target.value)}
          />
        </Field>
      </section>

      <div className="row">
        <button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save settings'}
        </button>
      </div>

      {can('bots:delete') ? (
        <section className="card">
          <h2>Delete this bot</h2>
          <p className="muted">
            It stops answering at once, its channels are disconnected and its content removed. Its
            conversations stay until your retention period ends.
          </p>
          <ErrorNotice error={remove.error} />
          <button type="button" className="danger" onClick={() => setDeleting(true)}>
            Delete bot
          </button>
        </section>
      ) : null}
      <ConfirmDialog
        open={deleting}
        title={`Delete ${form.name}?`}
        confirmLabel="Delete bot"
        typeToConfirm="delete"
        danger
        busy={remove.isPending}
        onCancel={() => setDeleting(false)}
        onConfirm={() => remove.mutate()}
      >
        <p>This can't be undone.</p>
      </ConfirmDialog>
    </form>
  );
}
