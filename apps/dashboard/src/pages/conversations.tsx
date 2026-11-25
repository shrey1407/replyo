import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { get, post } from '../api';
import { channelLabel, plainText, when } from '../format';
import type { ConversationDetail, ConversationItem, Message, Page } from '../types';
import { Badge, Empty, ErrorNotice, Loading, SafeLink } from '../ui';
import { useBots } from './bots';
import { ContactPrivacy } from './privacy';

/** Every chat of every bot, across channels, newest first, searchable (ARCHITECTURE §11). */
export function Conversations() {
  const { conversationId } = useParams();
  const bots = useBots();
  const [botId, setBotId] = useState('');
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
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
    <div>
      <h1>Conversations</h1>
      <div className="split">
        <aside className="card">
          <div className="stack">
            <input
              type="search"
              aria-label="Search conversations"
              placeholder="Search names and messages"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
            <select aria-label="Bot" value={botId} onChange={(e) => setBotId(e.target.value)}>
              <option value="">All bots</option>
              {bots.data?.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <ErrorNotice error={list.error} />
          {list.isPending ? <Loading /> : null}
          {!list.isPending && items.length === 0 ? (
            <Empty>{q ? 'Nothing matches.' : 'No conversations yet.'}</Empty>
          ) : null}
          <nav aria-label="Conversations" style={{ marginTop: '0.75rem' }}>
            {items.map((c) => (
              <Link
                key={c.id}
                to={`/conversations/${c.id}`}
                className={`conversation-item ${c.id === conversationId ? 'active' : ''}`}
                data-testid="conversation-item"
              >
                <span className="row" style={{ justifyContent: 'space-between' }}>
                  {/* A person's name is plain text, whatever it contains (EC-G07). */}
                  <strong>{c.contact.displayName ?? c.contact.username ?? 'Someone'}</strong>
                  <span className="small muted">{when(c.lastMessageAt)}</span>
                </span>
                <span className="small muted">
                  {c.botName} · {channelLabel(c.channelType)}
                  {c.contact.optedOut ? ' · opted out' : ''}
                  {c.contact.blocked ? ' · blocked the bot' : ''}
                </span>
                <span className="preview">
                  {c.lastMessage?.text
                    ? c.lastMessage.direction === 'outbound'
                      ? plainText(c.lastMessage.text)
                      : c.lastMessage.text
                    : c.lastMessage
                      ? `(${c.lastMessage.kind})`
                      : ''}
                </span>
              </Link>
            ))}
          </nav>
          {list.hasNextPage ? (
            <button
              type="button"
              className="secondary"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              Show older
            </button>
          ) : null}
        </aside>
        <section>
          {conversationId ? (
            <ConversationView id={conversationId} />
          ) : (
            <div className="card">
              <Empty>Pick a conversation to read it.</Empty>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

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
      {failed ? <span className="muted small">The app no longer has this photo. </span> : null}
      <a href={url} download data-testid="media-file">
        Download{' '}
        {props.media.fileName ?? (props.kind === 'image' ? 'the photo' : `the ${props.kind}`)}
        {size}
      </a>
    </span>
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

const AUTHOR_LABEL: Record<Message['author'], string> = {
  customer: 'Customer',
  ai: 'Bot',
  agent: 'Team',
  system: 'Replyo',
};

/** One chat's messages. The inbox adds its work panel below them (`children`). */
export function ConversationView(props: { id: string; children?: ReactNode; canRetry?: boolean }) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: (messageId: string) => post(`/api/messages/${messageId}/retry`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['messages', props.id] }),
  });
  const detail = useQuery({
    queryKey: ['conversation', props.id],
    queryFn: () => get<ConversationDetail>(`/api/conversations/${props.id}`),
  });
  const messages = useInfiniteQuery({
    queryKey: ['messages', props.id],
    queryFn: ({ pageParam }) =>
      get<Page<Message>>(
        `/api/conversations/${props.id}/messages${pageParam ? `?before=${pageParam}` : ''}`,
      ),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  if (detail.isPending) return <Loading what="the conversation" />;
  if (detail.error) return <ErrorNotice error={detail.error} />;
  const c = detail.data;
  const thread = (messages.data?.pages.flatMap((p) => p.items) ?? []).slice().reverse();
  const name = c.contact.displayName ?? c.contact.username ?? 'Someone';

  return (
    <div className="stack">
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0 }}>{name}</h2>
            <span className="muted small">
              {c.botName} · {channelLabel(c.channelType)}
              {c.contact.username ? ` · @${c.contact.username}` : ''}
              {c.contact.phone ? ` · ${c.contact.phone}` : ''}
            </span>
          </div>
          <div className="row">
            {c.mode === 'human' ? <Badge tone="warn">With your team</Badge> : null}
            {c.contact.optedOutAt ? <Badge tone="bad">Opted out</Badge> : null}
            {c.contact.blockedAt ? <Badge tone="bad">Blocked the bot</Badge> : null}
            {c.channelStatus === 'disconnected' ? <Badge>Channel disconnected</Badge> : null}
          </div>
        </div>
      </div>
      <div className="card">
        <ErrorNotice error={messages.error} />
        {messages.hasNextPage ? (
          <button
            type="button"
            className="link"
            onClick={() => void messages.fetchNextPage()}
            disabled={messages.isFetchingNextPage}
          >
            Show earlier messages
          </button>
        ) : null}
        <div className="thread" aria-live="polite">
          {thread.map((m) => {
            const side =
              m.direction === 'inbound'
                ? 'in'
                : m.author === 'system' && m.purpose !== 'conversation'
                  ? 'system'
                  : 'out';
            // Customers' words are shown exactly as text; our own replies are stored as
            // Telegram HTML, so only their text is taken out (never rendered as HTML).
            const text =
              m.text === null
                ? `(${m.kind})`
                : m.direction === 'outbound'
                  ? plainText(m.text)
                  : m.text;
            return (
              <div key={m.id} className={`bubble ${side}`} data-testid="message">
                {m.forwarded ? <span className="muted small">Forwarded · </span> : null}
                {m.media ? <MediaView messageId={m.id} kind={m.kind} media={m.media} /> : null}
                {m.media && m.text === null ? null : text}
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
                  {m.agentName ? `${m.agentName} (team)` : AUTHOR_LABEL[m.author]} ·{' '}
                  {when(m.createdAt)}
                  {m.editedAt ? ' · edited' : ''}
                  {m.direction === 'outbound' ? ` · ${DELIVERY[m.status] ?? m.status}` : ''}
                  {m.status === 'failed' ? ` (${m.errorCode ?? 'error'})` : ''}
                  {m.status === 'failed' && m.direction === 'outbound' && props.canRetry ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="link"
                        disabled={retry.isPending}
                        onClick={() => retry.mutate(m.id)}
                      >
                        Send again
                      </button>
                    </>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <ErrorNotice error={retry.error} />
      {props.children}
      <ContactPrivacy conversation={c} />
    </div>
  );
}
