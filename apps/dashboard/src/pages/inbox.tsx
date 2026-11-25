import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { get, post } from '../api';
import { channelLabel, plainText, when } from '../format';
import { useCan, useMe } from '../session';
import type { ConversationWork, InboxFilter, InboxItem, Lead } from '../types';
import { Badge, Empty, ErrorNotice, Loading } from '../ui';
import { useBots } from './bots';
import { ConversationView } from './conversations';

/**
 * The team inbox (Phase 5's screens, D-103): chats handed to a person, oldest waiting first.
 * Claim one, reply under each app's rules, keep notes, then hand it back to the AI or resolve
 * it. Everything updates live; a browser notification says when someone new is waiting.
 */

const TABS: { filter: InboxFilter; label: string }[] = [
  { filter: 'waiting', label: 'Waiting' },
  { filter: 'mine', label: 'Mine' },
  { filter: 'open', label: 'All open' },
  { filter: 'done', label: 'Done' },
];

export const REASONS: Record<InboxItem['reason'], string> = {
  asked: 'Asked for a person',
  ai: 'The AI handed it over',
  unsure: 'The AI was not sure twice',
  repeated: 'Asked the same thing three times',
  angry: 'Seemed upset',
  tool_failing: 'A lookup kept failing',
  budget: 'The daily AI budget ran out',
  taken_over: 'Taken over by the team',
};

/** The waiting count for the nav, and a browser notification when it goes up. */
export function useInboxCounts(enabled: boolean) {
  const counts = useQuery({
    queryKey: ['inbox', 'counts'],
    queryFn: () => get<{ waiting: number; mine: number }>('/api/inbox/counts'),
    enabled,
    refetchInterval: 60_000,
  });
  const previous = useRef<number | null>(null);
  const waiting = counts.data?.waiting;
  useEffect(() => {
    if (waiting === undefined) return;
    if (
      previous.current !== null &&
      waiting > previous.current &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      // No names or messages in the notification: it can show on a locked screen.
      new Notification('A customer is waiting', {
        body: 'Open the Replyo inbox to help them.',
        tag: 'replyo-inbox',
      });
    }
    previous.current = waiting;
  }, [waiting]);
  return counts.data;
}

export function Inbox() {
  const { conversationId } = useParams();
  const can = useCan();
  const bots = useBots();
  const [filter, setFilter] = useState<InboxFilter>('waiting');
  const [botId, setBotId] = useState('');
  const list = useQuery({
    queryKey: ['inbox', filter, botId],
    queryFn: () =>
      get<{ items: InboxItem[] }>(`/api/inbox?filter=${filter}${botId ? `&botId=${botId}` : ''}`),
  });
  const items = list.data?.items ?? [];
  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Inbox</h1>
        <NotificationsButton />
      </div>
      <div className="split">
        <aside className="card">
          <div className="row" role="tablist" aria-label="Which chats">
            {TABS.map((t) => (
              <button
                key={t.filter}
                type="button"
                role="tab"
                aria-selected={filter === t.filter}
                className={filter === t.filter ? '' : 'secondary'}
                onClick={() => setFilter(t.filter)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <select
            aria-label="Bot"
            value={botId}
            onChange={(e) => setBotId(e.target.value)}
            style={{ marginTop: '0.6rem' }}
          >
            <option value="">All bots</option>
            {bots.data?.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <ErrorNotice error={list.error} />
          {list.isPending ? <Loading /> : null}
          {!list.isPending && items.length === 0 ? (
            <Empty>
              {filter === 'waiting' ? 'Nobody is waiting. The bots have it.' : 'Nothing here.'}
            </Empty>
          ) : null}
          <nav aria-label="Chats" style={{ marginTop: '0.75rem' }}>
            {items.map((item) => (
              <Link
                key={item.handoffId}
                to={`/inbox/${item.conversationId}`}
                className={`conversation-item ${item.conversationId === conversationId ? 'active' : ''}`}
                data-testid="inbox-item"
              >
                <span className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{item.contactName ?? 'Someone'}</strong>
                  <span className="small muted">since {when(item.waitingSince)}</span>
                </span>
                <span className="small muted">
                  {item.botName} · {channelLabel(item.channelType)} · {REASONS[item.reason]}
                  {item.claimedBy ? ` · ${item.claimedBy.name}` : ''}
                </span>
                <span className="preview">
                  {item.lastMessage?.text
                    ? item.lastMessage.author === 'customer'
                      ? item.lastMessage.text
                      : plainText(item.lastMessage.text)
                    : ''}
                </span>
              </Link>
            ))}
          </nav>
        </aside>
        <section>
          {conversationId ? (
            <ConversationView id={conversationId} canRetry={can('inbox:work')}>
              <WorkPanel conversationId={conversationId} />
            </ConversationView>
          ) : (
            <div className="card">
              <Empty>Pick a chat to help with it.</Empty>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function NotificationsButton() {
  const [permission, setPermission] = useState(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );
  if (permission !== 'default') return null;
  return (
    <button
      type="button"
      className="secondary"
      onClick={() => void Notification.requestPermission().then(setPermission)}
    >
      Notify me when someone is waiting
    </button>
  );
}

/** The team's side of one chat: who has it, the AI's summary, notes, and the reply box. */
function WorkPanel(props: { conversationId: string }) {
  const id = props.conversationId;
  const can = useCan();
  const me = useMe().data;
  const queryClient = useQueryClient();
  const work = useQuery({
    queryKey: ['work', id],
    queryFn: () => get<ConversationWork>(`/api/conversations/${id}/work`),
  });
  const refresh = () => {
    for (const key of ['work', 'messages', 'inbox', 'conversation']) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
  const act = useMutation({
    mutationFn: (action: 'claim' | 'hand-back' | 'resolve') =>
      post(`/api/conversations/${id}/${action}`),
    onSuccess: refresh,
  });
  const assign = useMutation({
    mutationFn: (userId: string) => post(`/api/conversations/${id}/assign`, { userId }),
    onSuccess: refresh,
  });
  if (work.isPending) return <Loading what="the chat's details" />;
  if (work.error) return <ErrorNotice error={work.error} />;
  const w = work.data;
  const handoff = w.handoff && !w.handoff.endedAt ? w.handoff : null;
  const mine = handoff?.claimedBy?.id === me?.user.id;
  const canWork = can('inbox:work');

  return (
    <div className="stack">
      <div className="card stack" data-testid="work-panel">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            {handoff ? (
              <>
                <Badge tone="warn">{REASONS[handoff.reason]}</Badge>{' '}
                <span className="small muted">since {when(handoff.createdAt)}</span>
                <p style={{ margin: '0.4rem 0 0' }}>
                  {handoff.claimedBy ? (
                    <>
                      With <strong>{mine ? 'you' : handoff.claimedBy.name}</strong>
                    </>
                  ) : (
                    'Waiting for someone from the team'
                  )}
                </p>
              </>
            ) : (
              <span className="muted">
                {w.status === 'resolved'
                  ? 'Resolved. If they write again, the AI answers.'
                  : 'The AI is handling this chat.'}
              </span>
            )}
          </div>
          {canWork ? (
            <div className="row">
              {handoff && !mine ? (
                <button type="button" disabled={act.isPending} onClick={() => act.mutate('claim')}>
                  {handoff.claimedBy ? 'Take it' : "I'll take it"}
                </button>
              ) : null}
              {!handoff && w.status !== 'resolved' ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={act.isPending}
                  onClick={() => act.mutate('claim')}
                >
                  Take over from the AI
                </button>
              ) : null}
              {handoff ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={act.isPending}
                  onClick={() => act.mutate('hand-back')}
                >
                  Back to the AI
                </button>
              ) : null}
              {w.status !== 'resolved' ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={act.isPending}
                  onClick={() => act.mutate('resolve')}
                >
                  Resolve
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {handoff?.summary ? (
          <div className="notice" data-testid="handoff-summary">
            <strong>Summary:</strong> {handoff.summary}
          </div>
        ) : null}
        {handoff && can('inbox:assign') ? (
          <label className="row small">
            Give to
            <select
              aria-label="Give this chat to"
              value={handoff.claimedBy?.id ?? ''}
              onChange={(e) => e.target.value && assign.mutate(e.target.value)}
              style={{ width: 'auto' }}
            >
              <option value="">Nobody yet</option>
              {w.team.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <ErrorNotice error={act.error ?? assign.error} />
      </div>
      {canWork ? <Composer conversationId={id} work={w} onSent={refresh} /> : null}
      <Notes conversationId={id} work={w} canWrite={canWork} onSaved={refresh} />
    </div>
  );
}

function Composer(props: { conversationId: string; work: ConversationWork; onSent: () => void }) {
  const [text, setText] = useState('');
  const send = useMutation({
    mutationFn: (value: string) =>
      post<{ messageId: string }>(`/api/conversations/${props.conversationId}/reply`, {
        text: value,
      }),
    onSuccess: () => {
      setText('');
      props.onSent();
    },
  });
  const rule = props.work.reply;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) send.mutate(text.trim());
  };
  return (
    <form className="card stack" onSubmit={submit}>
      {!rule.allowed ? (
        <div className="notice warn" role="status">
          {rule.message}
        </div>
      ) : null}
      <textarea
        aria-label="Your reply"
        placeholder={
          props.work.mode === 'ai'
            ? 'Write to take this chat over from the AI'
            : 'Write to the customer'
        }
        rows={3}
        maxLength={4_000}
        value={text}
        disabled={!rule.allowed}
        onChange={(e) => setText(e.target.value)}
      />
      <ErrorNotice error={send.error} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="submit" disabled={!rule.allowed || send.isPending || !text.trim()}>
          {send.isPending ? 'Sending…' : 'Send'}
        </button>
      </div>
    </form>
  );
}

function Notes(props: {
  conversationId: string;
  work: ConversationWork;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const [text, setText] = useState('');
  const save = useMutation({
    mutationFn: (value: string) =>
      post(`/api/conversations/${props.conversationId}/notes`, { text: value }),
    onSuccess: () => {
      setText('');
      props.onSaved();
    },
  });
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>Notes for the team</h3>
      <p className="muted small" style={{ margin: 0 }}>
        Only your team sees these; the customer never does.
      </p>
      {props.work.notes.length === 0 ? <p className="muted small">No notes yet.</p> : null}
      <ul className="list">
        {props.work.notes.map((n) => (
          <li key={n.id} data-testid="note">
            {n.text}
            <span className="meta muted small">
              {' '}
              — {n.author?.name ?? 'Someone'}, {when(n.createdAt)}
            </span>
          </li>
        ))}
      </ul>
      {props.canWrite ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) save.mutate(text.trim());
          }}
        >
          <input
            type="text"
            aria-label="New note"
            placeholder="A note for the team"
            maxLength={2_000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            style={{ flex: 1 }}
          />
          <button type="submit" className="secondary" disabled={save.isPending || !text.trim()}>
            Add note
          </button>
        </form>
      ) : null}
      <ErrorNotice error={save.error} />
    </div>
  );
}

/** Leads the bots collected, with consent (Phase 5's leads list, D-087). */
export function Leads() {
  const bots = useBots();
  const [botId, setBotId] = useState('');
  const leads = useQuery({
    queryKey: ['leads', botId],
    queryFn: () => get<{ leads: Lead[] }>(`/api/leads${botId ? `?botId=${botId}` : ''}`),
  });
  const botName = (id: string) => bots.data?.bots.find((b) => b.id === id)?.name ?? '';
  const exportUrl = `/api/leads/export${botId ? `?botId=${botId}` : ''}`;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Leads</h1>
        <a className="button secondary" href={exportUrl} download>
          Download CSV
        </a>
      </div>
      <p className="muted">
        People who gave their details to a bot, under its consent line. Use them only for what that
        line said.
      </p>
      <select
        aria-label="Bot"
        value={botId}
        onChange={(e) => setBotId(e.target.value)}
        style={{ width: 'auto' }}
      >
        <option value="">All bots</option>
        {bots.data?.bots.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <ErrorNotice error={leads.error} />
      {leads.isPending ? <Loading what="the leads" /> : null}
      {leads.data && leads.data.leads.length === 0 ? <Empty>No leads yet.</Empty> : null}
      {leads.data && leads.data.leads.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Name</th>
              <th>Phone</th>
              <th>Email</th>
              <th>Interested in</th>
              <th>Bot</th>
            </tr>
          </thead>
          <tbody>
            {leads.data.leads.map((l) => (
              <tr key={l.id} data-testid="lead-row">
                <td>{when(l.consentedAt)}</td>
                <td>{l.name ?? '—'}</td>
                <td>{l.phone ?? '—'}</td>
                <td>{l.email ?? '—'}</td>
                <td>{l.interest ?? '—'}</td>
                <td>
                  {botName(l.botId)} · {l.channel}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
