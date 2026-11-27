import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot as BotIcon,
  Contact,
  Headset,
  MessageCircleQuestionMark,
  Plus,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { get, post } from '../api';
import { channelName, TEMPLATES, templateLabel } from '../format';
import { useCan } from '../session';
import type { Bot, BotSummary, Template } from '../types';
import {
  Badge,
  BotAvatar,
  ChannelIcon,
  Chip,
  Empty,
  ErrorNotice,
  Field,
  Loading,
  PageHeader,
} from '../ui';
import { OnboardingChecklist } from './sign-up';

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
      <PageHeader
        title="Bots"
        description="Each bot answers from your content on its own link, your website, Telegram and WhatsApp."
        actions={
          can('bots:write') ? (
            <Link className="button" to="/bots/new">
              <Plus aria-hidden="true" />
              New bot
            </Link>
          ) : null
        }
      />
      {can('bots:write') ? <OnboardingChecklist /> : null}
      <ErrorNotice error={error} />
      {isPending ? <Loading what="your bots" /> : null}
      {data && data.bots.length === 0 ? (
        <div className="card">
          <Empty icon={BotIcon}>No bots yet. Make one from a type: it takes a minute.</Empty>
        </div>
      ) : null}
      <div className="grid">
        {data?.bots.map((bot) => {
          const { ready, total, failed } = bot.sources;
          return (
            <Link
              key={bot.id}
              to={`/bots/${bot.id}`}
              className="card bot-card"
              data-testid="bot-card"
            >
              <div className="bot-card-head">
                <BotAvatar name={bot.name} appearance={bot.appearance} size={40} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2>{bot.name}</h2>
                  <span className="muted small">{templateLabel(bot.template)}</span>
                </div>
                <Badge tone={STATUS_TONE[bot.status]}>{STATUS_LABEL[bot.status]}</Badge>
              </div>
              <div className="bot-card-sources">
                <span className="small">
                  {ready} of {total} sources ready
                  {failed ? <span className="warn-text"> · {failed} failed</span> : null}
                </span>
                <div className="meter" aria-hidden="true">
                  <div style={{ width: `${total ? (ready / total) * 100 : 0}%` }} />
                </div>
              </div>
              <div className="chips">
                {bot.channels.length === 0 ? (
                  <span className="muted small">Not connected yet</span>
                ) : (
                  bot.channels.map((c) => (
                    <Chip key={`${c.type}:${c.displayName}`} icon={<ChannelIcon type={c.type} />}>
                      {channelName(c)}
                    </Chip>
                  ))
                )}
              </div>
            </Link>
          );
        })}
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
      style={{ maxWidth: 760 }}
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <PageHeader
        title="New bot"
        description="Pick a type to start from. You can change everything about it later."
      />
      <ErrorNotice error={create.error} />
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="visually-hidden">What kind of bot?</legend>
        <div className="choices">
          {TEMPLATES.map((t) => {
            const Icon = TEMPLATE_ICONS[t.value];
            return (
              <label key={t.value} className="card choice">
                <span className="choice-icon" aria-hidden="true">
                  <Icon />
                </span>
                <span style={{ flex: 1 }}>
                  <strong>{t.label}</strong>
                  <span className="muted small" style={{ display: 'block', marginTop: 2 }}>
                    {t.description}
                  </span>
                </span>
                <input
                  type="radio"
                  name="template"
                  value={t.value}
                  checked={template === t.value}
                  onChange={() => setTemplate(t.value)}
                />
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="card">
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
            {create.isPending ? 'Creating…' : 'Create bot'}
          </button>
          <Link className="button ghost" to="/">
            Cancel
          </Link>
        </div>
      </div>
    </form>
  );
}

const TEMPLATE_ICONS: Record<Template, LucideIcon> = {
  qa: MessageCircleQuestionMark,
  support: Headset,
  leads: Contact,
  custom: Sparkles,
};
