import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  CircleCheck,
  CircleExclamationPoint,
  Clock,
  FileText,
  Globe,
  LoaderCircle,
  MessageCircleQuestionMark,
  Plus,
  RefreshCw,
  Trash,
  Type,
  type LucideIcon,
} from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Navigate } from 'react-router';
import { del, get, post, upload } from '../api';
import { KIND_LABELS, pagePath, sourceStatus } from '../format';
import { useCan } from '../session';
import type { Faq, Source } from '../types';
import { Badge, ConfirmDialog, Empty, ErrorNotice, Field, Loading, SafeLink } from '../ui';
import { CardHead, TimeAgo, useBotId, useFirstTab } from './bot';

type AddKind = 'text' | 'faq' | 'file' | 'website';

const KIND_ICONS: Record<Source['kind'], LucideIcon> = {
  file: FileText,
  text: Type,
  faq: MessageCircleQuestionMark,
  website: Globe,
};

const STATUS_ICONS: Record<Source['status'], LucideIcon> = {
  pending: Clock,
  processing: LoaderCircle,
  ready: CircleCheck,
  failed: CircleExclamationPoint,
};

/** The content tab: what the bot answers from, and how reading it is going — live. */
export function Content() {
  const botId = useBotId();
  const can = useCan();
  const firstTab = useFirstTab(botId);
  // A bot's address opens this tab; a role that can't read content goes to one it can see.
  if (!can('content:read')) return <Navigate to={firstTab} replace />;
  return <ContentTab key={botId} botId={botId} />;
}

function ContentTab(props: { botId: string }) {
  const { botId } = props;
  const can = useCan();
  const queryClient = useQueryClient();
  const sources = useQuery({
    queryKey: ['sources', botId],
    queryFn: () => get<{ sources: Source[] }>(`/api/bots/${botId}/sources`),
  });
  const faqs = useQuery({
    queryKey: ['faqs', botId],
    queryFn: () => get<{ faqs: Faq[] }>(`/api/bots/${botId}/faqs`),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['sources', botId] });
    void queryClient.invalidateQueries({ queryKey: ['faqs', botId] });
    void queryClient.invalidateQueries({ queryKey: ['bots'] });
  };
  const resync = useMutation({
    mutationFn: (id: string) => post(`/api/bots/${botId}/sources/${id}/resync`),
    onSuccess: refresh,
  });
  const [removing, setRemoving] = useState<Source | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${botId}/sources/${id}`),
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const [removingFaq, setRemovingFaq] = useState<Faq | null>(null);
  const removeFaq = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${botId}/faqs/${id}`),
    onSuccess: () => {
      setRemovingFaq(null);
      refresh();
    },
  });
  const canWrite = can('content:write');
  const list = sources.data?.sources;

  return (
    <div className="stack builder-content">
      {canWrite ? <AddContent botId={botId} onAdded={refresh} /> : null}

      <section className="card">
        <CardHead
          icon={BookOpen}
          title={
            <>
              Content
              {list && list.length > 0 ? (
                <span className="builder-count">{list.length}</span>
              ) : null}
            </>
          }
          description="What the bot answers from. Each status updates by itself while it's read."
        />
        <ErrorNotice error={sources.error ?? resync.error} />
        {sources.isPending ? <Loading what="content" /> : null}
        {list && list.length === 0 ? (
          <Empty icon={FileText}>
            No content yet. A Q&A bot answers only from what you add here, and says “I don’t know”
            otherwise.
          </Empty>
        ) : null}
        {list && list.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Status</th>
                  <th>Last read</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((source) => (
                  <SourceRow
                    key={source.id}
                    source={source}
                    canWrite={canWrite}
                    busy={resync.isPending}
                    onResync={() => resync.mutate(source.id)}
                    onRemove={() => {
                      remove.reset();
                      setRemoving(source);
                    }}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      {faqs.data && faqs.data.faqs.length > 0 ? (
        <section className="card">
          <CardHead
            icon={MessageCircleQuestionMark}
            title={
              <>
                Q&A pairs
                <span className="builder-count">{faqs.data.faqs.length}</span>
              </>
            }
            description="Questions with the answers you wrote, here or from the gap list."
          />
          <ul className="builder-faqs">
            {faqs.data.faqs.map((faq) => (
              <li key={faq.id} className="builder-faq">
                <div className="builder-faq-text">
                  <p className="builder-faq-q">{faq.question}</p>
                  <p className="builder-faq-a">{faq.answer}</p>
                </div>
                {canWrite ? (
                  <div className="builder-row-actions">
                    <button
                      type="button"
                      className="secondary danger small"
                      title="Remove"
                      onClick={() => {
                        removeFaq.reset();
                        setRemovingFaq(faq);
                      }}
                    >
                      <Trash aria-hidden="true" />
                      <span className="builder-btn-label">Remove</span>
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ConfirmDialog
        open={removing !== null}
        title="Remove this content?"
        confirmLabel="Remove"
        danger
        busy={remove.isPending}
        error={remove.error}
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing.id)}
      >
        <p>
          “{removing?.title}” and everything the bot learned from it will be gone. The bot stops
          using it at once.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={removingFaq !== null}
        title="Remove this Q&A pair?"
        confirmLabel="Remove"
        danger
        busy={removeFaq.isPending}
        error={removeFaq.error}
        onCancel={() => setRemovingFaq(null)}
        onConfirm={() => removingFaq && removeFaq.mutate(removingFaq.id)}
      >
        <p>
          The bot stops using your answer to “{removingFaq?.question}” at once. If people ask it
          again, it shows up in the gap list.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function SourceRow(props: {
  source: Source;
  canWrite: boolean;
  busy: boolean;
  onResync: () => void;
  onRemove: () => void;
}) {
  const { source } = props;
  const status = sourceStatus(source);
  const KindIcon = KIND_ICONS[source.kind];
  const StatusIcon = STATUS_ICONS[source.status];
  const pages = source.stats.pages;
  return (
    <tr data-testid="source-row">
      <td>
        <div className="builder-source">
          <span className="builder-source-icon" aria-hidden="true">
            <KindIcon />
          </span>
          <div className="builder-source-text">
            <span className="builder-source-title">
              {source.url ? <SafeLink href={source.url}>{source.title}</SafeLink> : source.title}
            </span>
            <span className="builder-source-sub">
              {KIND_LABELS[source.kind]}
              {pages ? ` · ${pages} ${pages === 1 ? 'page' : 'pages'}` : ''}
            </span>
          </div>
        </div>
      </td>
      <td>
        <Badge tone={status.tone}>
          <StatusIcon
            aria-hidden="true"
            className={source.status === 'processing' ? 'builder-spin' : undefined}
          />
          {status.label}
        </Badge>
        {source.status === 'failed' && source.error ? (
          <div className="builder-source-error">{source.error}</div>
        ) : null}
        {source.stats.unreadablePages ? (
          <div className="builder-source-note">
            {source.stats.unreadablePages} page(s) left out: their text comes out garbled.
          </div>
        ) : null}
        {source.gonePages && source.gonePages.count > 0 ? (
          <GonePages gone={source.gonePages} />
        ) : null}
      </td>
      <td className="builder-when">
        <TimeAgo iso={source.lastSyncedAt} empty="Not yet" />
        {source.checkedWeekly ? <div className="builder-when-note">Checked weekly</div> : null}
      </td>
      <td>
        {props.canWrite ? (
          <div className="builder-row-actions">
            <button
              type="button"
              className="secondary small"
              title="Read again"
              disabled={props.busy}
              onClick={props.onResync}
            >
              <RefreshCw aria-hidden="true" />
              <span className="builder-btn-label">Read again</span>
            </button>
            <button
              type="button"
              className="secondary danger small"
              title="Remove"
              onClick={props.onRemove}
            >
              <Trash aria-hidden="true" />
              <span className="builder-btn-label">Remove</span>
            </button>
          </div>
        ) : null}
      </td>
    </tr>
  );
}

/**
 * A website's pages that now answer "not found". Nothing to do here: the bot already stopped
 * using them (the owners were emailed); the list says which, in case one has moved.
 */
function GonePages(props: { gone: NonNullable<Source['gonePages']> }) {
  const { count, pages } = props.gone;
  const one = count === 1;
  return (
    <details className="builder-gone" data-testid="gone-pages">
      <summary>
        {count} {one ? 'page' : 'pages'} gone
      </summary>
      <p className="builder-gone-note">
        {one ? 'It now answers' : 'They now answer'} “not found”, so the bot no longer uses{' '}
        {one ? 'it' : 'them'}.
      </p>
      <ul className="builder-gone-list">
        {pages.map((page) => (
          <li key={page.url}>
            <span className="builder-gone-path" title={page.url}>
              {pagePath(page.url)}
            </span>
            <span className="builder-gone-when">
              <TimeAgo iso={page.goneAt} />
            </span>
          </li>
        ))}
        {count > pages.length ? (
          <li className="builder-gone-more">and {count - pages.length} more</li>
        ) : null}
      </ul>
    </details>
  );
}

const KINDS: { value: AddKind; label: string; icon: LucideIcon }[] = [
  { value: 'file', label: 'File', icon: FileText },
  { value: 'text', label: 'Text', icon: Type },
  { value: 'faq', label: 'Q&A pair', icon: MessageCircleQuestionMark },
  { value: 'website', label: 'Website', icon: Globe },
];

function AddContent(props: { botId: string; onAdded(): void }) {
  const [kind, setKind] = useState<AddKind>('file');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [url, setUrl] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const add = useMutation({
    mutationFn: async () => {
      const base = `/api/bots/${props.botId}/sources`;
      if (kind === 'text') return post<Source>(`${base}/text`, { title, text });
      if (kind === 'faq') return post<Source>(`${base}/faqs`, { items: [{ question, answer }] });
      if (kind === 'website') return post<Source>(`${base}/website`, { url });
      const file = fileInput.current?.files?.[0];
      if (!file) throw new Error('Choose a file to upload.');
      return upload<Source>(`${base}/file`, file);
    },
    onSuccess: (source) => {
      setSaved(`Saved “${source.title}”. Reading it now — the status below updates by itself.`);
      setTitle('');
      setText('');
      setQuestion('');
      setAnswer('');
      setUrl('');
      if (fileInput.current) fileInput.current.value = '';
      props.onAdded();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(null);
    add.mutate();
  };

  return (
    <section className="card">
      <CardHead
        icon={Plus}
        title="Add content"
        description="Upload a document, paste a page of writing, answer one question, or point it at your site."
      />
      <div className="segmented builder-kinds" role="group" aria-label="Kind of content">
        {KINDS.map((k) => (
          <button
            key={k.value}
            type="button"
            aria-pressed={kind === k.value}
            onClick={() => setKind(k.value)}
          >
            <k.icon aria-hidden="true" />
            {k.label}
          </button>
        ))}
      </div>
      <form onSubmit={submit}>
        <div className="builder-add-fields">
          {kind === 'file' ? (
            <Field label="File" hint="PDF, Word (.docx), CSV, text or Markdown, up to 20 MB.">
              <input
                ref={fileInput}
                type="file"
                accept=".pdf,.docx,.csv,.txt,.md,application/pdf"
                required
              />
            </Field>
          ) : null}
          {kind === 'text' ? (
            <>
              <Field label="Title">
                <input
                  type="text"
                  required
                  maxLength={200}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <Field label="Text" hint="Up to 200,000 characters.">
                <textarea
                  required
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  rows={8}
                />
              </Field>
            </>
          ) : null}
          {kind === 'faq' ? (
            <>
              <Field label="Question">
                <input
                  type="text"
                  required
                  maxLength={500}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                />
              </Field>
              <Field label="Answer">
                <textarea
                  required
                  maxLength={4000}
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                />
              </Field>
            </>
          ) : null}
          {kind === 'website' ? (
            <Field
              label="Web address"
              hint="Replyo reads this page and the pages it links to on the same site."
            >
              <input
                type="url"
                required
                placeholder="https://example.com/help"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
          ) : null}
        </div>
        <ErrorNotice error={add.error} />
        {saved ? (
          <div className="notice ok builder-notice" role="status">
            <CircleCheck aria-hidden="true" />
            <span className="builder-notice-body">{saved}</span>
          </div>
        ) : null}
        <div className="builder-form-actions">
          <button type="submit" disabled={add.isPending}>
            {add.isPending ? (
              <LoaderCircle aria-hidden="true" className="builder-spin" />
            ) : (
              <Plus aria-hidden="true" />
            )}
            {add.isPending ? 'Saving…' : 'Add'}
          </button>
        </div>
      </form>
    </section>
  );
}
