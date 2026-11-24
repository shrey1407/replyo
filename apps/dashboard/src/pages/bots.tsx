import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { get, post } from '../api';
import { TEMPLATES, templateLabel } from '../format';
import { useCan } from '../session';
import type { Bot, BotSummary, Template } from '../types';
import { Badge, BotAvatar, Empty, ErrorNotice, Field, Loading } from '../ui';

export const STATUS_TONE = { live: 'ok', draft: 'warn', paused: '' } as const;
export const STATUS_LABEL = { live: 'Live', draft: 'Draft', paused: 'Paused' } as const;

export function useBots() {
  return useQuery({
    queryKey: ['bots'],
    queryFn: () => get<{ bots: BotSummary[] }>('/api/bots'),
  });
}

/** The account's bots. */
export function Bots() {
  const can = useCan();
  const { data, error, isPending } = useBots();
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Bots</h1>
        {can('bots:write') ? (
          <Link className="button" to="/bots/new">
            New bot
          </Link>
        ) : null}
      </div>
      <ErrorNotice error={error} />
      {isPending ? <Loading what="your bots" /> : null}
      {data && data.bots.length === 0 ? (
        <Empty>No bots yet. Make one from a type: it takes a minute.</Empty>
      ) : null}
      <div className="grid">
        {data?.bots.map((bot) => (
          <Link key={bot.id} to={`/bots/${bot.id}`} className="card" data-testid="bot-card">
            <div className="row">
              <BotAvatar name={bot.name} appearance={bot.appearance} />
              <div>
                <h2 style={{ margin: 0 }}>{bot.name}</h2>
                <span className="muted small">{templateLabel(bot.template)}</span>
              </div>
            </div>
            <p className="row" style={{ marginTop: '0.75rem' }}>
              <Badge tone={STATUS_TONE[bot.status]}>{STATUS_LABEL[bot.status]}</Badge>
              <span className="muted small">
                {bot.sources.ready} of {bot.sources.total} sources ready
                {bot.sources.failed ? ` · ${bot.sources.failed} failed` : ''}
              </span>
            </p>
            <p className="muted small" style={{ margin: 0 }}>
              {bot.channels.length === 0
                ? 'Not connected yet'
                : bot.channels
                    .map(
                      (c) => `${c.type === 'telegram' ? 'Telegram' : 'WhatsApp'} ${c.displayName}`,
                    )
                    .join(' · ')}
            </p>
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Make a bot from one of the four types (D-050); a type is only a starting point. */
export function NewBot() {
  const [template, setTemplate] = useState<Template>('qa');
  const [name, setName] = useState('');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: () => post<Bot>('/api/bots', { name, template }),
    onSuccess: (bot) => {
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
      void navigate(`/bots/${bot.id}`);
    },
  });
  return (
    <form
      className="stack"
      style={{ maxWidth: 720 }}
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <h1>New bot</h1>
      <ErrorNotice error={create.error} />
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, marginBottom: '0.5rem' }}>What kind of bot?</legend>
        <div className="grid">
          {TEMPLATES.map((t) => (
            <label
              key={t.value}
              className="card"
              style={{
                cursor: 'pointer',
                borderColor: template === t.value ? 'var(--accent)' : undefined,
              }}
            >
              <input
                type="radio"
                name="template"
                value={t.value}
                checked={template === t.value}
                onChange={() => setTemplate(t.value)}
              />{' '}
              <strong>{t.label}</strong>
              <p className="muted small" style={{ margin: '0.4rem 0 0' }}>
                {t.description}
              </p>
            </label>
          ))}
        </div>
      </fieldset>
      <Field label="Name" hint="What people see, e.g. “Kurta Corner Help”.">
        <input
          type="text"
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <div className="row">
        <button type="submit" disabled={create.isPending || !name.trim()}>
          Create bot
        </button>
        <Link to="/">Cancel</Link>
      </div>
    </form>
  );
}
