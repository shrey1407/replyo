import '../styles/builder.css';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  CalendarDays,
  Check,
  Contact,
  Copy,
  FileText,
  Headset,
  MessageCircleQuestionMark,
  Rocket,
  Share2,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useParams } from 'react-router';
import { get } from '../api';
import { templateLabel, when } from '../format';
import { useCan } from '../session';
import type { Bot, Template } from '../types';
import { Badge, BotAvatar, ErrorNotice, Loading } from '../ui';
import { STATUS_LABEL, STATUS_TONE, useBots } from './bots';

export function useBotId(): string {
  const { botId } = useParams();
  if (!botId) throw new Error('no bot in the address');
  return botId;
}

export function useBot(botId: string) {
  return useQuery({ queryKey: ['bot', botId], queryFn: () => get<Bot>(`/api/bots/${botId}`) });
}

const TEMPLATE_ICONS: Record<Template, LucideIcon> = {
  qa: MessageCircleQuestionMark,
  support: Headset,
  leads: Contact,
  custom: Sparkles,
};

type Can = (permission: string) => boolean;

/** The builder's tabs, and who may see each one. */
const TABS: { path: string; label: string; icon: LucideIcon; show: (can: Can) => boolean }[] = [
  { path: '', label: 'Content', icon: FileText, show: (can) => can('content:read') },
  {
    path: 'settings',
    label: 'Settings',
    icon: SlidersHorizontal,
    show: (can) => can('bots:write'),
  },
  // Services, resources and rules; agents see them, owners and admins change them.
  {
    path: 'bookings',
    label: 'Bookings',
    icon: CalendarDays,
    show: (can) => can('bookings:read'),
  },
  { path: 'publish', label: 'Publish', icon: Rocket, show: () => true },
  {
    path: 'gaps',
    label: 'Gap list',
    icon: MessageCircleQuestionMark,
    show: (can) => can('content:read'),
  },
];

const tabUrl = (botId: string, path: string) => `/bots/${botId}${path ? `/${path}` : ''}`;

/** Where someone lands on a tab their role can't open: the first tab they can see. */
export function useFirstTab(botId: string): string {
  const can = useCan();
  const first = TABS.find((tab) => tab.show(can)) ?? TABS.find((tab) => tab.path === 'publish')!;
  return tabUrl(botId, first.path);
}

/** One bot: its face, name, type and status, and the builder's tabs. */
export function BotLayout() {
  const botId = useBotId();
  const can = useCan();
  const bot = useBot(botId);
  if (bot.isPending) return <Loading what="the bot" />;
  if (bot.error) return <ErrorNotice error={bot.error} />;
  const b = bot.data;
  const TemplateIcon = TEMPLATE_ICONS[b.template];
  return (
    <div className="builder">
      <header className="builder-header">
        <BotAvatar name={b.name} appearance={b.appearance} size={48} />
        <div className="builder-header-text">
          <div className="builder-title">
            <h1>{b.name}</h1>
            <Badge tone={STATUS_TONE[b.status]}>
              <span className="builder-dot" aria-hidden="true" />
              {STATUS_LABEL[b.status]}
            </Badge>
          </div>
          <p className="builder-meta">
            <TemplateIcon aria-hidden="true" />
            {templateLabel(b.template)}
          </p>
        </div>
      </header>
      {can('bots:write') ? <NextStep bot={b} /> : null}
      <nav className="tabs builder-tabs" aria-label="Bot">
        {TABS.filter((tab) => tab.show(can)).map((tab) => (
          <NavLink key={tab.label} to={tabUrl(botId, tab.path)} end={tab.path === ''}>
            <tab.icon aria-hidden="true" />
            {tab.label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </div>
  );
}

/**
 * What to do next with this bot, until it's answering people somewhere: give it content, try it
 * and go live, then share it. One step at a time, with a button straight to where it's done.
 */
function NextStep(props: { bot: Bot }) {
  const bots = useBots();
  const summary = bots.data?.bots.find((b) => b.id === props.bot.id);
  if (!summary) return null;
  const id = props.bot.id;
  const step =
    summary.sources.ready === 0
      ? {
          n: 1,
          icon: FileText,
          title: 'Give it something to answer from',
          text: 'A few paragraphs, a PDF or a web page. The bot only answers from what you give it.',
          to: tabUrl(id, ''),
          action: 'Add content',
        }
      : props.bot.status !== 'live'
        ? {
            n: 2,
            icon: Rocket,
            title: 'Try it, then put it live',
            text: 'Ask it a few questions in the test chat. Until it is live, customers get no answers.',
            to: tabUrl(id, 'publish'),
            action: 'Try it and go live',
          }
        : summary.channels.length === 0
          ? {
              n: 3,
              icon: Share2,
              title: 'Let people reach it',
              text: 'Share its link, add it to your website in three steps, or connect Telegram.',
              to: tabUrl(id, 'publish'),
              action: 'Share it',
            }
          : null;
  if (!step) return null;
  return (
    <aside className="builder-next" aria-label="Next step for this bot">
      <span className="builder-next-icon" aria-hidden="true">
        <step.icon />
      </span>
      <div className="builder-next-body">
        <span className="builder-next-count">Step {step.n} of 3</span>
        <strong>{step.title}</strong>
        <span className="muted small">{step.text}</span>
      </div>
      <Link className="button small" to={step.to}>
        {step.action}
        <ArrowRight aria-hidden="true" />
      </Link>
      <Link className="builder-next-help small" to="/help#first-bot">
        How it works
      </Link>
    </aside>
  );
}

/* ───────────── Parts the builder's tabs share ───────────── */

/** A card's head: an icon, its title, one line on what it's for, and its actions. */
export function CardHead(props: {
  icon: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  tone?: 'ok' | 'warn' | 'bad' | 'muted';
}) {
  const Icon = props.icon;
  return (
    <div className="builder-card-head">
      <span className={`builder-card-icon ${props.tone ?? ''}`} aria-hidden="true">
        <Icon />
      </span>
      <div className="builder-card-title">
        <h2>{props.title}</h2>
        {props.description ? <p>{props.description}</p> : null}
      </div>
      {props.actions ? <div className="builder-card-actions">{props.actions}</div> : null}
    </div>
  );
}

/** Copies a value and says so, with an icon; small, to sit beside the value. */
export function CopyValue(props: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="secondary small"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(props.value)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? 'Copied' : (props.label ?? 'Copy')}
    </button>
  );
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/** "just now", "5 minutes ago", "yesterday"; past a week, the date. */
function ago(iso: string, now: number): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return '—';
  // A clock a little ahead of this one still reads as "just now", never "in a minute".
  const seconds = Math.min(0, (time - now) / 1000);
  if (seconds > -45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes > -60) return relative.format(minutes, 'minute');
  const hours = Math.round(seconds / 3600);
  if (hours > -24) return relative.format(hours, 'hour');
  const days = Math.round(seconds / 86_400);
  if (days > -7) return relative.format(days, 'day');
  return dateOnly.format(new Date(time));
}

/** The time now, again every half minute, so "5 minutes ago" stays true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A time as people say it ("5 minutes ago"), with the exact date and time on hover. */
export function TimeAgo(props: { iso: string | null | undefined; empty?: string }) {
  const now = useNow();
  if (!props.iso) return <>{props.empty ?? '—'}</>;
  return (
    <time dateTime={props.iso} title={when(props.iso)}>
      {ago(props.iso, now)}
    </time>
  );
}
