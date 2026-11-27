import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  BellRing,
  Bot as BotIcon,
  CircleCheck,
  Contact,
  Download,
  Hand,
  Inbox as InboxIcon,
  Mail,
  NotebookPen,
  Phone,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useParams } from 'react-router';
import { get, post } from '../api';
import { channelLabel, plainText, when } from '../format';
import { useCan, useMe } from '../session';
import type { ChannelType, ConversationWork, InboxFilter, InboxItem, Lead } from '../types';
import { Badge, ChannelIcon, Empty, ErrorNotice, Loading, PageHeader } from '../ui';
import { useBots } from './bots';
import {
  Ago,
  BotFilter,
  ConversationView,
  NoChatOpen,
  PersonAvatar,
  ago,
  useNow,
} from './conversations';

/**
 * The team inbox (Phase 5's screens, D-103): chats handed to a person, oldest waiting first.
 * Claim one, reply under each app's rules, keep notes, then hand it back to the AI or resolve
 * it. Everything updates live; a browser notification says when someone new is waiting.
 * It uses the chat desk from conversations.tsx: the list here, the chat and its notes there.
 */

const TABS: { filter: InboxFilter; label: string }[] = [
  { filter: 'waiting', label: 'Waiting' },
  { filter: 'mine', label: 'Mine' },
  { filter: 'open', label: 'All open' },
  { filter: 'done', label: 'Done' },
];

const EMPTY: Record<InboxFilter, string> = {
  waiting: 'Nobody is waiting. The bots have it.',
  mine: 'No chats are with you right now.',
  open: 'No chats are with the team right now.',
  done: 'No chats finished in the last 7 days.',
};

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

/** Who wrote a list item's last message, when it wasn't the customer. */
const LAST_AUTHOR: Record<string, string> = { ai: 'Bot', agent: 'Team', system: 'Replyo' };

const COUNTS = {
  queryKey: ['inbox', 'counts'],
  queryFn: () => get<{ waiting: number; mine: number }>('/api/inbox/counts'),
};

/** The waiting count for the nav, and a browser notification when it goes up. */
export function useInboxCounts(enabled: boolean) {
  const counts = useQuery({ ...COUNTS, enabled, refetchInterval: 60_000 });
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
      notifyWaiting();
    }
    previous.current = waiting;
  }, [waiting]);
  return counts.data;
}

/**
 * "A customer is waiting". No names or messages in it: it can show on a locked screen. Android
 * Chrome has no `new Notification()` (it throws): there it goes through the page's service
 * worker if there is one, and otherwise quietly doesn't show.
 */
function notifyWaiting() {
  const title = 'A customer is waiting';
  const options: NotificationOptions = {
    body: 'Open the Replyo inbox to help them.',
    tag: 'replyo-inbox',
  };
  try {
    new Notification(title, options);
  } catch {
    void navigator.serviceWorker
      ?.getRegistration()
      .then((registration) => registration?.showNotification(title, options))
      .catch(() => undefined);
  }
}

export function Inbox() {
  const { conversationId } = useParams();
  return (
    <div className={`chats-page${conversationId ? ' is-open' : ''}`}>
      <PageHeader
        title="Inbox"
        description="Chats handed to your team, longest waiting first."
        actions={<NotificationsButton />}
      />
      <div className="chats-desk">
        <InboxList openId={conversationId} />
        {conversationId ? (
          <InboxChat key={conversationId} id={conversationId} />
        ) : (
          <NoChatOpen icon={InboxIcon}>Pick a chat to help with it.</NoChatOpen>
        )}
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
      <BellRing aria-hidden="true" />
      Notify me when someone is waiting
    </button>
  );
}

/** The tabs, the bot filter and the chats themselves. */
function InboxList(props: { openId?: string }) {
  const can = useCan();
  const me = useMe().data;
  const now = useNow();
  const [filter, setFilter] = useState<InboxFilter>('waiting');
  const [botId, setBotId] = useState('');
  const list = useQuery({
    queryKey: ['inbox', filter, botId],
    queryFn: () =>
      get<{ items: InboxItem[] }>(`/api/inbox?filter=${filter}${botId ? `&botId=${botId}` : ''}`),
  });
  // The same numbers as the nav's (one request, shared).
  const counts = useQuery({ ...COUNTS, enabled: can('inbox:work') });
  const items = list.data?.items ?? [];
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  // Arrow keys, Home and End move between the tabs (the ARIA tabs pattern).
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = TABS.findIndex((t) => t.filter === filter);
    const to =
      event.key === 'ArrowRight'
        ? at + 1
        : event.key === 'ArrowLeft'
          ? at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? TABS.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    const index = (to + TABS.length) % TABS.length;
    setFilter(TABS[index]!.filter);
    tabs.current[index]?.focus();
  };

  return (
    <div className="chats-list">
      <div className="chats-list-head">
        <div
          className="row chats-tabs"
          role="tablist"
          aria-label="Which chats"
          onKeyDown={onTabKey}
        >
          {TABS.map((t, index) => {
            const selected = filter === t.filter;
            const count =
              t.filter === 'waiting'
                ? counts.data?.waiting
                : t.filter === 'mine'
                  ? counts.data?.mine
                  : undefined;
            return (
              <button
                key={t.filter}
                ref={(el) => {
                  tabs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`chats-tab-${t.filter}`}
                aria-selected={selected}
                aria-controls="chats-tabpanel"
                tabIndex={selected ? 0 : -1}
                onClick={() => setFilter(t.filter)}
              >
                {t.label}
                {count ? <span className="chats-count">{count}</span> : null}
              </button>
            );
          })}
        </div>
        <BotFilter value={botId} onChange={setBotId} />
      </div>
      <div
        className="chats-list-body"
        role="tabpanel"
        id="chats-tabpanel"
        aria-labelledby={`chats-tab-${filter}`}
      >
        <ErrorNotice error={list.error} />
        {list.isPending ? <Loading /> : null}
        {!list.isPending && !list.error && items.length === 0 ? (
          <Empty icon={filter === 'waiting' ? CircleCheck : InboxIcon}>{EMPTY[filter]}</Empty>
        ) : null}
        <nav aria-label="Chats">
          {items.map((item) => (
            <InboxRow
              key={item.handoffId}
              item={item}
              active={item.conversationId === props.openId}
              meId={me?.user.id}
              now={now}
            />
          ))}
        </nav>
      </div>
    </div>
  );
}

function InboxRow(props: { item: InboxItem; active: boolean; meId?: string; now: number }) {
  const { item, now } = props;
  const name = item.contactName ?? 'Someone';
  const status = item.endedAt
    ? { label: 'Done', tone: 'ok' }
    : item.claimedBy
      ? item.claimedBy.id === props.meId
        ? { label: 'With you', tone: 'accent' }
        : { label: `With ${item.claimedBy.name}`, tone: '' }
      : { label: 'Waiting', tone: 'warn' };
  const last = item.lastMessage;
  const preview = last?.text
    ? last.author === 'customer'
      ? last.text
      : plainText(last.text)
    : null;
  // Someone has waited over ten minutes for a person: the time turns amber.
  const late =
    !item.endedAt && !item.claimedBy && now - new Date(item.waitingSince).getTime() > 600_000;
  return (
    <Link
      to={`/inbox/${item.conversationId}`}
      className={`chats-item${props.active ? ' active' : ''}`}
      aria-current={props.active ? 'page' : undefined}
      data-testid="inbox-item"
    >
      <PersonAvatar name={name} app={item.channelType} />
      <span className="chats-item-body">
        <span className="chats-item-top">
          <span className="chats-item-name">{name}</span>
          <span className="visually-hidden">, {channelLabel(item.channelType)}, </span>
          <Ago
            iso={item.endedAt ?? item.waitingSince}
            now={now}
            label={item.endedAt ? 'Finished ' : 'Waiting since '}
            late={late}
          />
        </span>
        <span className="chats-item-preview">
          {last && last.author !== 'customer' ? (
            <span className="chats-item-who">{LAST_AUTHOR[last.author] ?? 'Reply'}: </span>
          ) : null}
          {preview ?? <span className="chats-kind">No text</span>}
        </span>
        <span className="chats-item-meta">
          <Badge tone={status.tone}>{status.label}</Badge>
          <span className="chats-item-why">
            {REASONS[item.reason]} · {item.botName}
          </span>
        </span>
      </span>
    </Link>
  );
}

/** One chat in the inbox: the chat itself, with the team's bar, reply box and notes. */
function InboxChat(props: { id: string }) {
  const id = props.id;
  const can = useCan();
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
  const canWork = can('inbox:work');
  const w = work.data;
  const handoff = w?.handoff && !w.handoff.endedAt ? w.handoff : null;
  return (
    <ConversationView
      id={id}
      backTo="/inbox"
      canRetry={canWork}
      bar={
        <>
          <WorkBar id={id} work={work} onChanged={refresh} />
          {handoff?.summary ? <Summary text={handoff.summary} /> : null}
        </>
      }
      composer={canWork && w ? <Composer conversationId={id} work={w} onSent={refresh} /> : null}
      details={
        w ? <Notes conversationId={id} work={w} canWrite={canWork} onSaved={refresh} /> : null
      }
    />
  );
}

/** Who has the chat and since when, and the buttons to take it, hand it back or resolve it. */
function WorkBar(props: {
  id: string;
  work: UseQueryResult<ConversationWork>;
  onChanged: () => void;
}) {
  const id = props.id;
  const can = useCan();
  const me = useMe().data;
  const now = useNow();
  const act = useMutation({
    mutationFn: (action: 'claim' | 'hand-back' | 'resolve') =>
      post(`/api/conversations/${id}/${action}`),
    onSuccess: props.onChanged,
  });
  const assign = useMutation({
    mutationFn: (userId: string) => post(`/api/conversations/${id}/assign`, { userId }),
    onSuccess: props.onChanged,
  });
  if (props.work.isPending) {
    return (
      <div className="chats-bar">
        <Loading what="the chat's details" />
      </div>
    );
  }
  if (props.work.error) {
    return (
      <div className="chats-bar">
        <ErrorNotice error={props.work.error} />
      </div>
    );
  }
  const w = props.work.data;
  const handoff = w.handoff && !w.handoff.endedAt ? w.handoff : null;
  const mine = handoff?.claimedBy?.id === me?.user.id;
  const canWork = can('inbox:work');
  const resolved = w.status === 'resolved';

  return (
    <div className="chats-bar" data-testid="work-panel">
      <div className="chats-bar-status">
        {handoff ? (
          <>
            <Badge tone="warn">{REASONS[handoff.reason]}</Badge>
            <span>
              {handoff.claimedBy ? (
                <>
                  With <strong>{mine ? 'you' : handoff.claimedBy.name}</strong>
                </>
              ) : (
                'Waiting for someone from the team'
              )}
              <span className="muted small">
                {' '}
                · handed over{' '}
                <time dateTime={handoff.createdAt} title={when(handoff.createdAt)}>
                  {ago(handoff.createdAt, now).long}
                </time>
              </span>
            </span>
          </>
        ) : (
          <span className="chats-bar-quiet">
            {resolved ? <CircleCheck aria-hidden="true" /> : <BotIcon aria-hidden="true" />}
            {resolved
              ? 'Resolved. If they write again, the AI answers.'
              : 'The AI is handling this chat.'}
          </span>
        )}
      </div>
      <div className="chats-bar-actions">
        {handoff && can('inbox:assign') ? (
          <label className="chats-assign">
            Give to
            <select
              aria-label="Give this chat to"
              value={handoff.claimedBy?.id ?? ''}
              onChange={(e) => e.target.value && assign.mutate(e.target.value)}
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
        {canWork && handoff && !mine ? (
          <button
            type="button"
            className="small"
            disabled={act.isPending}
            onClick={() => act.mutate('claim')}
          >
            <Hand aria-hidden="true" />
            {handoff.claimedBy ? 'Take it' : "I'll take it"}
          </button>
        ) : null}
        {canWork && !handoff && !resolved ? (
          <button
            type="button"
            className="secondary small"
            disabled={act.isPending}
            onClick={() => act.mutate('claim')}
          >
            <Hand aria-hidden="true" />
            Take over from the AI
          </button>
        ) : null}
        {canWork && handoff ? (
          <button
            type="button"
            className="secondary small"
            disabled={act.isPending}
            onClick={() => act.mutate('hand-back')}
          >
            <BotIcon aria-hidden="true" />
            Back to the AI
          </button>
        ) : null}
        {canWork && !resolved ? (
          <button
            type="button"
            className="secondary small"
            disabled={act.isPending}
            onClick={() => act.mutate('resolve')}
          >
            <CircleCheck aria-hidden="true" />
            Resolve
          </button>
        ) : null}
      </div>
      <ErrorNotice error={act.error ?? assign.error} />
    </div>
  );
}

/** The AI's summary of the chat so far, for whoever picks it up. */
function Summary(props: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = props.text.length > 160;
  return (
    <div className="chats-summary" data-testid="handoff-summary">
      <Sparkles aria-hidden="true" />
      <p className={long && !open ? 'chats-clamp' : undefined}>
        <strong>Summary:</strong> {props.text}
      </p>
      {long ? (
        <button
          type="button"
          className="link"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Unsent replies and notes, per person and chat. Kept in memory while the dashboard is open
 * (never stored), so switching chats neither carries a draft to another customer nor loses it.
 */
const drafts = new Map<string, string>();

function useDraft(key: string) {
  const [text, setText] = useState(() => drafts.get(key) ?? '');
  const update = (value: string) => {
    setText(value);
    if (value) drafts.set(key, value);
    else drafts.delete(key);
  };
  return [text, update] as const;
}

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);

/** The reply box, pinned under the messages. ⌘/Ctrl + Enter sends. */
function Composer(props: { conversationId: string; work: ConversationWork; onSent: () => void }) {
  const me = useMe().data;
  const [text, setText] = useDraft(`${me?.user.id}:reply:${props.conversationId}`);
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
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() && !send.isPending) send.mutate(text.trim());
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };
  return (
    <form className="chats-composer" onSubmit={submit}>
      {!rule.allowed ? (
        <div className="notice warn" role="status">
          {rule.message}
        </div>
      ) : null}
      <ErrorNotice error={send.error} />
      <div className="chats-composer-box">
        <textarea
          aria-label="Your reply"
          placeholder={
            props.work.mode === 'ai'
              ? 'Write to take this chat over from the AI'
              : 'Write to the customer'
          }
          rows={2}
          maxLength={4_000}
          value={text}
          disabled={!rule.allowed}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="chats-composer-foot">
          {rule.allowed ? (
            <span className="chats-hint">
              <kbd>{MAC ? '⌘' : 'Ctrl'}</kbd> + <kbd>Enter</kbd> to send
            </span>
          ) : null}
          <button type="submit" disabled={!rule.allowed || send.isPending || !text.trim()}>
            <Send aria-hidden="true" />
            {send.isPending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </form>
  );
}

/** Notes only the team sees, beside the chat. */
function Notes(props: {
  conversationId: string;
  work: ConversationWork;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const me = useMe().data;
  const [text, setText] = useDraft(`${me?.user.id}:note:${props.conversationId}`);
  const save = useMutation({
    mutationFn: (value: string) =>
      post(`/api/conversations/${props.conversationId}/notes`, { text: value }),
    onSuccess: () => {
      setText('');
      props.onSaved();
    },
  });
  return (
    <section className="card chats-card">
      <h3>
        <NotebookPen aria-hidden="true" />
        Notes for the team
      </h3>
      <p className="muted small">Only your team sees these; the customer never does.</p>
      {props.work.notes.length === 0 ? (
        <p className="chats-quiet">No notes yet.</p>
      ) : (
        <ul className="chats-notes">
          {props.work.notes.map((n) => (
            <li key={n.id} data-testid="note">
              <p>{n.text}</p>
              <span className="chats-note-meta">
                {n.author?.name ?? 'Someone'} ·{' '}
                <time dateTime={n.createdAt}>{when(n.createdAt)}</time>
              </span>
            </li>
          ))}
        </ul>
      )}
      {props.canWrite ? (
        <form
          className="chats-note-form"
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
          />
          <button type="submit" className="secondary" disabled={save.isPending || !text.trim()}>
            Add note
          </button>
        </form>
      ) : null}
      <ErrorNotice error={save.error} />
    </section>
  );
}

const isChannel = (value: string): value is ChannelType =>
  value === 'telegram' || value === 'whatsapp' || value === 'web';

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
  const rows = leads.data?.leads ?? [];
  return (
    <div className="stack">
      <PageHeader
        title="Leads"
        description="People who gave their details to a bot, under its consent line. Use them only for what that line said."
        actions={
          <a className="button secondary" href={exportUrl} download>
            <Download aria-hidden="true" />
            Download CSV
          </a>
        }
      />
      <div className="card chats-leads">
        <div className="chats-leads-bar">
          <BotFilter value={botId} onChange={setBotId} />
          {leads.data ? (
            <span className="muted small">
              {rows.length === 1 ? '1 lead' : `${rows.length} leads`}
            </span>
          ) : null}
        </div>
        <ErrorNotice error={leads.error} />
        {leads.isPending ? <Loading what="the leads" /> : null}
        {leads.data && rows.length === 0 ? (
          <Empty icon={Contact}>
            {botId
              ? 'No leads from this bot yet.'
              : 'No leads yet. When someone gives a lead-capture bot their details, they show up here.'}
          </Empty>
        ) : null}
        {rows.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Contact</th>
                  <th>Interested in</th>
                  <th>Bot</th>
                  <th>Consent line</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <tr key={l.id} data-testid="lead-row">
                    <td>
                      <span className="chats-lead-name">
                        <PersonAvatar name={l.name ?? '?'} size="sm" />
                        {l.name ?? <span className="muted">No name given</span>}
                      </span>
                    </td>
                    <td>
                      <span className="chats-lead-contact">
                        {l.phone ? (
                          <a href={`tel:${l.phone}`}>
                            <Phone aria-hidden="true" />
                            {l.phone}
                          </a>
                        ) : null}
                        {l.email ? (
                          <a href={`mailto:${l.email}`}>
                            <Mail aria-hidden="true" />
                            {l.email}
                          </a>
                        ) : null}
                        {!l.phone && !l.email ? <span className="muted">—</span> : null}
                      </span>
                    </td>
                    <td className="chats-lead-interest">
                      {l.interest ?? <span className="muted">—</span>}
                    </td>
                    <td>
                      <span className="chats-lead-bot">
                        <span>{botName(l.botId)}</span>
                        <span className="chats-lead-app">
                          {isChannel(l.channel) ? (
                            <>
                              <ChannelIcon type={l.channel} size={12} />
                              {channelLabel(l.channel)}
                            </>
                          ) : (
                            l.channel
                          )}
                        </span>
                      </span>
                    </td>
                    <td>
                      <span
                        className="chats-consent"
                        title={`They agreed to version ${l.consentVersion} of the bot's consent line`}
                      >
                        <ShieldCheck aria-hidden="true" />
                        Version {l.consentVersion}
                      </span>
                    </td>
                    <td className="chats-lead-when">{when(l.consentedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </div>
  );
}
