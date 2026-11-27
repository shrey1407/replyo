import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AtSign,
  Bot as BotIcon,
  ChevronLeft,
  Clock,
  CornerUpLeft,
  Languages,
  Mail,
  MessagesSquare,
  Phone,
  Search,
  SearchX,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEvent,
} from 'react';
import { Link, useParams } from 'react-router';
import { get, post } from '../api';
import { channelLabel, plainText, when } from '../format';
import type { ChannelType, ConversationDetail, ConversationItem, Message, Page } from '../types';
import { Badge, ChannelIcon, Chip, Empty, ErrorNotice, Loading, PageHeader, SafeLink } from '../ui';
import { useBots } from './bots';
import { ContactPrivacy } from './privacy';
import '../styles/chats.css';

/*
 * The chat screens share one layout (styles/chats.css): a "desk" with the list of chats on the
 * left, the open chat in the middle (who, the messages, and in the inbox the team's controls and
 * reply box) and its details on the right, under it on medium screens. On a phone the list and
 * the chat take turns. The inbox (inbox.tsx) builds on the pieces exported here.
 */

/* ───────────────────────── Shared with the inbox ───────────────────────── */

/** The time now, refreshed every half minute so "5m" ages while the page is open. */
export function useNow(every = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const dayMonth = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const dayMonthYear = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const weekdayDay = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});
const weekdayDayYear = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/** How long ago: short for a list ("5m", "3h", "2d", "3 Nov") and in words for screen readers. */
export function ago(iso: string, now: number): { short: string; long: string } {
  const then = new Date(iso);
  const minutes = Math.max(0, Math.floor((now - then.getTime()) / 60_000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (minutes < 1) return { short: 'now', long: 'just now' };
  if (hours < 1) return { short: `${minutes}m`, long: relative.format(-minutes, 'minute') };
  if (days < 1) return { short: `${hours}h`, long: relative.format(-hours, 'hour') };
  if (days < 7) return { short: `${days}d`, long: relative.format(-days, 'day') };
  const sameYear = then.getFullYear() === new Date(now).getFullYear();
  const date = (sameYear ? dayMonth : dayMonthYear).format(then);
  return { short: date, long: date };
}

/** A time in a list: short on screen, in words for screen readers, exact on hover. */
export function Ago(props: { iso: string; now: number; label?: string; late?: boolean }) {
  const { short, long } = ago(props.iso, props.now);
  return (
    <time
      className={`chats-time${props.late ? ' late' : ''}`}
      dateTime={props.iso}
      title={`${props.label ?? ''}${when(props.iso)}`}
    >
      <span aria-hidden="true">{short}</span>
      <span className="visually-hidden">{long}</span>
    </time>
  );
}

/** Initials from a name: the first letter of up to two words (emoji and Hindi included). */
function initialsOf(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => {
      const chars = Array.from(word);
      return chars.find((ch) => /[\p{L}\p{N}]/u.test(ch)) ?? chars[0] ?? '';
    });
  return letters.join('').toUpperCase() || '?';
}

/** One of four soft colours, always the same for the same name. */
function toneOf(name: string): number {
  let sum = 0;
  for (const ch of name) sum = (sum + (ch.codePointAt(0) ?? 0)) % 997;
  return sum % 4;
}

/**
 * A customer's initials in a circle, with the app they wrote from as a small badge. Decorative:
 * the name (and the app, in words) are always written next to it.
 */
export function PersonAvatar(props: { name: string; app?: ChannelType; size?: 'sm' | 'lg' }) {
  return (
    <span
      className={`chats-avatar${props.size ? ` ${props.size}` : ''}`}
      data-tone={toneOf(props.name)}
      aria-hidden="true"
    >
      {initialsOf(props.name)}
      {props.app ? (
        <span className="chats-avatar-app" data-app={props.app} title={channelLabel(props.app)}>
          <ChannelIcon type={props.app} size={10} />
        </span>
      ) : null}
    </span>
  );
}

/** Which bot's chats to show. */
export function BotFilter(props: { value: string; onChange: (botId: string) => void }) {
  const bots = useBots();
  return (
    <select aria-label="Bot" value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      <option value="">All bots</option>
      {bots.data?.bots.map((b) => (
        <option key={b.id} value={b.id}>
          {b.name}
        </option>
      ))}
    </select>
  );
}

/** The chat pane before a chat is picked (hidden on phones, where the list is the page). */
export function NoChatOpen(props: { icon: LucideIcon; children: ReactNode }) {
  return (
    <div className="chats-chat chats-chat-empty">
      <Empty icon={props.icon}>{props.children}</Empty>
    </div>
  );
}

/** What a message without words was, in words. */
const KIND_LABEL: Record<string, string> = {
  text: 'A message',
  image: 'A photo',
  voice: 'A voice message',
  video: 'A video',
  document: 'A file',
  sticker: 'A sticker',
  location: 'A location',
  contact: 'A contact card',
  unsupported: 'A kind of message Replyo can’t show',
};
export const kindLabel = (kind: string) => KIND_LABEL[kind] ?? `A ${kind} message`;

/* ───────────────────────── The conversations page ───────────────────────── */

/** Every chat of every bot, across channels, newest first, searchable (ARCHITECTURE §11). */
export function Conversations() {
  const { conversationId } = useParams();
  return (
    <div className={`chats-page${conversationId ? ' is-open' : ''}`}>
      <PageHeader title="Conversations" description="Every chat with every bot, newest first." />
      <div className="chats-desk">
        <ConversationList openId={conversationId} />
        {conversationId ? (
          <ConversationView key={conversationId} id={conversationId} backTo="/conversations" />
        ) : (
          <NoChatOpen icon={MessagesSquare}>Pick a conversation to read it.</NoChatOpen>
        )}
      </div>
    </div>
  );
}

function ConversationList(props: { openId?: string }) {
  const [botId, setBotId] = useState('');
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const now = useNow();
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);

  const list = useInfiniteQuery({
    queryKey: ['conversations', botId, q],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (botId) params.set('botId', botId);
      if (q) params.set('q', q);
      if (pageParam) params.set('cursor', pageParam);
      return get<Page<ConversationItem>>(`/api/conversations?${params.toString()}`);
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="chats-list">
      <div className="chats-list-head">
        <div className="chats-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label="Search conversations"
            placeholder="Search names and messages"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        <BotFilter value={botId} onChange={setBotId} />
      </div>
      <div className="chats-list-body">
        <ErrorNotice error={list.error} />
        {list.isPending ? <Loading /> : null}
        {!list.isPending && !list.error && items.length === 0 ? (
          <Empty icon={q ? SearchX : MessagesSquare}>
            {q ? 'Nothing matches.' : 'No conversations yet.'}
          </Empty>
        ) : null}
        <nav aria-label="Conversations">
          {items.map((c) => (
            <ConversationRow key={c.id} c={c} active={c.id === props.openId} now={now} />
          ))}
        </nav>
        {list.hasNextPage ? (
          <div className="chats-more">
            <button
              type="button"
              className="secondary small"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              Show older
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ConversationRow(props: { c: ConversationItem; active: boolean; now: number }) {
  const { c } = props;
  // A person's name is plain text, whatever it contains (EC-G07).
  const name = c.contact.displayName ?? c.contact.username ?? 'Someone';
  const last = c.lastMessage;
  const preview = last
    ? last.text
      ? last.direction === 'outbound'
        ? plainText(last.text)
        : last.text
      : kindLabel(last.kind)
    : '';
  return (
    <Link
      to={`/conversations/${c.id}`}
      className={`chats-item${props.active ? ' active' : ''}`}
      aria-current={props.active ? 'page' : undefined}
      data-testid="conversation-item"
    >
      <PersonAvatar name={name} app={c.channelType} />
      <span className="chats-item-body">
        <span className="chats-item-top">
          <span className="chats-item-name">{name}</span>
          <span className="visually-hidden">, {channelLabel(c.channelType)}, </span>
          <Ago iso={c.lastMessageAt} now={props.now} label="Last message " />
        </span>
        <span className="chats-item-preview">
          {last?.direction === 'outbound' ? (
            <>
              <CornerUpLeft className="chats-item-reply" aria-hidden="true" />
              <span className="visually-hidden">Reply: </span>
            </>
          ) : null}
          {preview}
        </span>
        <span className="chats-item-meta">
          <span className="chats-item-bot">{c.botName}</span>
          {c.mode === 'human' ? <Badge tone="warn">With your team</Badge> : null}
          {c.contact.optedOut ? <Badge tone="bad">Opted out</Badge> : null}
          {c.contact.blocked ? <Badge tone="bad">Blocked the bot</Badge> : null}
        </span>
      </span>
    </Link>
  );
}

/* ───────────────────────── One open chat ───────────────────────── */

/**
 * One chat as the desk's middle pane: who it is, the messages, and (from the inbox) the team's
 * bar and reply box; beside it, the contact's details and their data rights. Keyed by the
 * conversation where it's used, so nothing typed or done in one chat shows in the next.
 */
export function ConversationView(props: {
  id: string;
  /** Where "Back to list" goes on a phone. */
  backTo: string;
  canRetry?: boolean;
  /** The inbox's bar under the header: who has the chat, and the buttons to take or resolve it. */
  bar?: ReactNode;
  /** The inbox's reply box, pinned under the messages. */
  composer?: ReactNode;
  /** More cards beside the chat (the inbox's notes). */
  details?: ReactNode;
}) {
  const detail = useQuery({
    queryKey: ['conversation', props.id],
    queryFn: () => get<ConversationDetail>(`/api/conversations/${props.id}`),
  });
  if (detail.isPending || detail.error) {
    return (
      <section className="chats-chat" aria-label="Chat">
        <BackBar to={props.backTo} />
        <div className="chats-pane-note">
          {detail.isPending ? (
            <Loading what="the conversation" />
          ) : (
            <ErrorNotice error={detail.error} />
          )}
        </div>
      </section>
    );
  }
  const c = detail.data;
  const name = c.contact.displayName ?? c.contact.username ?? 'Someone';

  return (
    <>
      <section className="chats-chat" aria-label={`Chat with ${name}`}>
        <BackBar to={props.backTo} />
        <header className="chats-head">
          <PersonAvatar name={name} size="lg" />
          <div className="chats-head-text">
            <h2>{name}</h2>
            <div className="chats-head-meta">
              <Chip icon={<ChannelIcon type={c.channelType} />}>{channelLabel(c.channelType)}</Chip>
              <Chip icon={<BotIcon aria-hidden="true" size={14} />}>{c.botName}</Chip>
              {c.contact.username ? (
                <span className="chats-handle">@{c.contact.username}</span>
              ) : null}
            </div>
          </div>
          <div className="chats-head-badges">
            {c.mode === 'human' && !props.bar ? <Badge tone="warn">With your team</Badge> : null}
            {c.contact.optedOutAt ? <Badge tone="bad">Opted out</Badge> : null}
            {c.contact.blockedAt ? <Badge tone="bad">Blocked the bot</Badge> : null}
            {c.channelStatus === 'disconnected' ? <Badge>Channel disconnected</Badge> : null}
          </div>
        </header>
        {props.bar}
        <Thread
          conversationId={props.id}
          customer={c.contact.displayName ?? c.contact.username}
          canRetry={props.canRetry}
        />
        {props.composer}
      </section>
      <aside className="chats-details" aria-label={`About ${name}`}>
        {props.details}
        <ContactCard conversation={c} />
        <ContactPrivacy key={c.contact.id} conversation={c} />
      </aside>
    </>
  );
}

/** On a phone the chat replaces the list: this goes back to it. */
function BackBar(props: { to: string }) {
  return (
    <div className="chats-backbar">
      <Link to={props.to} className="button ghost small">
        <ChevronLeft aria-hidden="true" />
        Back to list
      </Link>
    </div>
  );
}

/** Delivery, as each app reports it ("read" only where the app says so). */
const DELIVERY: Record<string, string> = {
  queued: 'sending…',
  sending: 'sending…',
  sent: '✓ sent',
  delivered: '✓✓ delivered',
  read: '✓✓ read',
  failed: 'not delivered',
  cancelled: 'not sent',
};

/** Why a reply didn't arrive, in words (the app's own code when it's one we don't know). */
const FAILURES: Record<string, string> = {
  blocked: 'they blocked the bot',
  deactivated: 'their account is gone',
  chat_not_found: 'the chat no longer exists',
  forbidden: 'the app refused it',
  too_long: 'too long for the app',
  bad_formatting: 'the app rejected its formatting',
  bad_request: 'the app rejected it',
  invalid_message: 'the app rejected it',
  token_rejected: 'the app rejected the bot’s token',
  channel_paused: 'the channel is paused',
  web_chat_off: 'the web chat is off',
  retries_exhausted: 'the app kept failing',
  window_closed: 'over 24 hours since they last wrote',
  undeliverable: 'they can’t get WhatsApp messages',
  media_error: 'the file couldn’t be sent',
};
const failure = (code: string | null) => (code ? (FAILURES[code] ?? code) : 'error');

const AUTHOR_LABEL: Record<Message['author'], string> = {
  customer: 'Customer',
  ai: 'Bot',
  agent: 'Team',
  system: 'Replyo',
};

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "Today", "Yesterday", "Mon, 23 Nov": the line between days in a thread. */
function dayLabel(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const days = Math.round((startOfDay(today) - startOfDay(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return (date.getFullYear() === today.getFullYear() ? weekdayDay : weekdayDayYear).format(date);
}

/**
 * The messages, oldest first. It opens at the newest and follows new ones while you're at the
 * bottom; older pages load above without moving what you're reading. Only messages that arrive
 * while the chat is open are in the live log, so opening a chat or loading older messages isn't
 * read out by screen readers, but a new message is.
 */
function Thread(props: { conversationId: string; customer: string | null; canRetry?: boolean }) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: (messageId: string) => post(`/api/messages/${messageId}/retry`),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: ['messages', props.conversationId] }),
  });
  const messages = useInfiniteQuery({
    queryKey: ['messages', props.conversationId],
    queryFn: ({ pageParam }) =>
      get<Page<Message>>(
        `/api/conversations/${props.conversationId}/messages${pageParam ? `?before=${pageParam}` : ''}`,
      ),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const thread = useMemo(
    () => (messages.data?.pages.flatMap((p) => p.items) ?? []).slice().reverse(),
    [messages.data],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** At (or near) the newest message: then new ones are followed. */
  const atBottom = useRef(true);
  /** While older messages load: how far the view was from the bottom, to stay there. */
  const fromBottom = useRef<number | null>(null);
  /** The newest message when the chat opened ('' if it had none): later ones are "live". */
  const opened = useRef<string | null>(null);
  if (opened.current === null && messages.data) opened.current = thread.at(-1)?.id ?? '';

  const firstId = thread[0]?.id;
  const last = thread.at(-1);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (fromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - fromBottom.current;
      fromBottom.current = null;
    } else if (atBottom.current || last?.author === 'agent') {
      el.scrollTop = el.scrollHeight;
    }
  }, [firstId, last?.id, last?.author]);

  // Photos load and panes resize after the first layout: stay at the bottom through that.
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    const follow = new ResizeObserver(() => {
      if (atBottom.current && fromBottom.current === null) el.scrollTop = el.scrollHeight;
    });
    follow.observe(inner);
    follow.observe(el);
    return () => follow.disconnect();
  }, []);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  };
  const showEarlier = () => {
    const el = scroller.current;
    if (el) fromBottom.current = el.scrollHeight - el.scrollTop;
    atBottom.current = false;
    void messages.fetchNextPage().then((result) => {
      if (result.isError) fromBottom.current = null;
    });
  };

  // Split at the newest message seen on opening, with a line wherever the day changes.
  const openedAt = opened.current ? thread.findIndex((m) => m.id === opened.current) : -1;
  const liveFrom = opened.current === '' ? 0 : openedAt === -1 ? thread.length : openedAt + 1;
  const history: ReactNode[] = [];
  const live: ReactNode[] = [];
  let lastDay = '';
  thread.forEach((m, index) => {
    const into = index < liveFrom ? history : live;
    const day = new Date(m.createdAt).toDateString();
    if (day !== lastDay) {
      lastDay = day;
      into.push(
        <div key={`day-${day}`} className="chats-day">
          <span>{dayLabel(m.createdAt)}</span>
        </div>,
      );
    }
    into.push(
      <Bubble
        key={m.id}
        m={m}
        customer={props.customer}
        canRetry={props.canRetry}
        retrying={retry.isPending}
        onRetry={(id) => retry.mutate(id)}
      />,
    );
  });

  return (
    <div className="chats-scroll" ref={scroller} onScroll={onScroll}>
      <div className="chats-scroll-inner" ref={content}>
        {messages.hasNextPage ? (
          <div className="chats-earlier">
            <button
              type="button"
              className="secondary small"
              onClick={showEarlier}
              disabled={messages.isFetchingNextPage}
            >
              Show earlier messages
            </button>
          </div>
        ) : null}
        <ErrorNotice error={messages.error} />
        {messages.isPending ? (
          <Loading what="the messages" />
        ) : (
          <div className="thread">
            <div className="chats-history">{history}</div>
            <div className="chats-live" role="log" aria-label="New messages">
              {live}
            </div>
          </div>
        )}
        <ErrorNotice error={retry.error} />
      </div>
    </div>
  );
}

/** One message: the customer's on the left, the bot's and the team's on the right. */
function Bubble(props: {
  m: Message;
  customer: string | null;
  canRetry?: boolean;
  retrying: boolean;
  onRetry: (messageId: string) => void;
}) {
  const { m } = props;
  const side =
    m.direction === 'inbound'
      ? 'in'
      : m.author === 'system' && m.purpose !== 'conversation'
        ? 'system'
        : 'out';
  // Customers' words are shown exactly as text; our own replies are stored as Telegram HTML,
  // so only their text is taken out (never rendered as HTML).
  const text = m.text === null ? null : m.direction === 'outbound' ? plainText(m.text) : m.text;
  const failed = m.status === 'failed';
  const author = m.agentName
    ? `${m.agentName} (team)`
    : m.author === 'customer'
      ? (props.customer ?? AUTHOR_LABEL.customer)
      : AUTHOR_LABEL[m.author];
  const className = [
    'bubble',
    side,
    side === 'out' && m.author === 'agent' ? 'chats-team' : '',
    side !== 'in' && failed ? 'chats-failed' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={className} data-testid="message">
      {m.forwarded ? <span className="chats-forwarded">Forwarded</span> : null}
      {m.media ? <MediaView messageId={m.id} kind={m.kind} media={m.media} /> : null}
      {text ?? (m.media ? null : <span className="chats-kind">{kindLabel(m.kind)}</span>)}
      {m.sources.length > 0 ? (
        <span className="meta">
          From:{' '}
          {m.sources.map((s, i) => (
            <span key={`${s.title}-${i}`}>
              {i > 0 ? ', ' : ''}
              {s.url ? <SafeLink href={s.url}>{s.title}</SafeLink> : s.title}
              {s.page ? ` (p. ${s.page})` : ''}
            </span>
          ))}
        </span>
      ) : null}
      <span className="meta">
        <span className="chats-author">{author}</span> ·{' '}
        <time dateTime={m.createdAt} title={when(m.createdAt)}>
          {clock.format(new Date(m.createdAt))}
        </time>
        {m.editedAt ? ' · edited' : ''}
        {m.direction === 'outbound' ? ` · ${DELIVERY[m.status] ?? m.status}` : ''}
        {failed ? ` (${failure(m.errorCode)})` : ''}
        {failed && m.direction === 'outbound' && props.canRetry ? (
          <>
            {' '}
            <button
              type="button"
              className="link"
              disabled={props.retrying}
              onClick={() => props.onRetry(m.id)}
            >
              Send again
            </button>
          </>
        ) : null}
      </span>
    </div>
  );
}

/** What a photo or file is called in "Download the …". */
const KIND_NOUN: Record<string, string> = {
  image: 'photo',
  voice: 'voice message',
  video: 'video',
  document: 'file',
  sticker: 'sticker',
};

/**
 * A photo or file a customer sent (D-105): fetched from the app through our API only when
 * shown. Pictures appear inline; anything else is a download, never opened in the page.
 */
function MediaView(props: {
  messageId: string;
  kind: string;
  media: NonNullable<Message['media']>;
}) {
  const [failed, setFailed] = useState(false);
  const url = `/api/messages/${props.messageId}/media`;
  const size = props.media.size ? ` (${Math.max(1, Math.round(props.media.size / 1024))} KB)` : '';
  if (props.media.picture && !failed) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="media">
        <img
          src={url}
          alt={`A ${props.kind === 'sticker' ? 'sticker' : 'photo'} they sent`}
          loading="lazy"
          onError={() => setFailed(true)}
          data-testid="media-photo"
        />
      </a>
    );
  }
  return (
    <span className="media">
      {failed ? <span className="chats-kind">The app no longer has this photo. </span> : null}
      <a href={url} download data-testid="media-file">
        Download {props.media.fileName ?? `the ${KIND_NOUN[props.kind] ?? props.kind}`}
        {size}
      </a>
    </span>
  );
}

/** A language code as its name ("hi" → "Hindi"), or the code if the browser doesn't know it. */
function languageName(code: string | null): string | null {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(undefined, { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** What the app told us about the person, and when the chat started. */
function ContactCard(props: { conversation: ConversationDetail }) {
  const c = props.conversation;
  const contact = c.contact;
  const language = languageName(contact.languageCode);
  return (
    <section className="card chats-card">
      <h3>
        <UserRound aria-hidden="true" />
        Contact
      </h3>
      <dl className="chats-facts">
        {contact.username ? (
          <Fact icon={AtSign} label="Username">
            @{contact.username}
          </Fact>
        ) : null}
        {contact.phone ? (
          <Fact icon={Phone} label="Phone">
            {contact.phone}
            {contact.phoneVerified ? (
              <>
                {' '}
                <Badge tone="ok">Verified</Badge>
              </>
            ) : null}
          </Fact>
        ) : null}
        {contact.email ? (
          <Fact icon={Mail} label="Email">
            {contact.email}
          </Fact>
        ) : null}
        {language ? (
          <Fact icon={Languages} label="Language">
            {language}
          </Fact>
        ) : null}
        <Fact icon={Clock} label="Chat started">
          {when(c.createdAt)}
        </Fact>
      </dl>
    </section>
  );
}

function Fact(props: { icon: LucideIcon; label: string; children: ReactNode }) {
  const Icon = props.icon;
  return (
    <div className="chats-fact">
      <dt>
        <Icon aria-hidden="true" />
        {props.label}
      </dt>
      <dd>{props.children}</dd>
    </div>
  );
}
