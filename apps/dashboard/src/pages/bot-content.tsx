import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { del, get, post, upload } from '../api';
import { KIND_LABELS, sourceStatus, when } from '../format';
import { useCan } from '../session';
import type { Faq, Source } from '../types';
import { Badge, ConfirmDialog, Empty, ErrorNotice, Field, Loading, SafeLink } from '../ui';
import { useBotId } from './bot';

type AddKind = 'text' | 'faq' | 'file' | 'website';

/** The content tab: what the bot answers from, and how reading it is going — live. */
export function Content() {
  const botId = useBotId();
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
  const removeFaq = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${botId}/faqs/${id}`),
    onSuccess: refresh,
  });

  return (
    <div className="stack">
      {can('content:write') ? <AddContent botId={botId} onAdded={refresh} /> : null}

      <section className="card">
        <h2>Content</h2>
        <ErrorNotice error={sources.error ?? resync.error ?? remove.error} />
        {sources.isPending ? <Loading what="content" /> : null}
        {sources.data && sources.data.sources.length === 0 ? (
          <Empty>
            No content yet. A Q&A bot answers only from what you add here, and says “I don’t know”
            otherwise.
          </Empty>
        ) : null}
        {sources.data && sources.data.sources.length > 0 ? (
          <table>
            <thead>
              <tr>
                <th>Title</th>
                <th>Kind</th>
                <th>Status</th>
                <th>Last read</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sources.data.sources.map((source) => {
                const status = sourceStatus(source);
                return (
                  <tr key={source.id} data-testid="source-row">
                    <td>
                      {source.url ? (
                        <SafeLink href={source.url}>{source.title}</SafeLink>
                      ) : (
                        source.title
                      )}
                    </td>
                    <td>{KIND_LABELS[source.kind]}</td>
                    <td>
                      <Badge tone={status.tone}>{status.label}</Badge>
                      {source.status === 'failed' && source.error ? (
                        <div className="small" style={{ color: 'var(--bad)', marginTop: 4 }}>
                          {source.error}
                        </div>
                      ) : null}
                      {source.stats.unreadablePages ? (
                        <div className="small muted">
                          {source.stats.unreadablePages} page(s) left out: their text comes out
                          garbled.
                        </div>
                      ) : null}
                    </td>
                    <td className="small muted">{when(source.lastSyncedAt)}</td>
                    <td className="row" style={{ justifyContent: 'flex-end' }}>
                      {can('content:write') ? (
                        <>
                          <button
                            type="button"
                            className="secondary"
                            disabled={resync.isPending}
                            onClick={() => resync.mutate(source.id)}
                          >
                            Read again
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setRemoving(source)}
                          >
                            Remove
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </section>

      {faqs.data && faqs.data.faqs.length > 0 ? (
        <section className="card">
          <h2>Q&A pairs</h2>
          <ErrorNotice error={removeFaq.error} />
          <ul className="list">
            {faqs.data.faqs.map((faq) => (
              <li key={faq.id} className="row" style={{ justifyContent: 'space-between' }}>
                <div style={{ flex: 1 }}>
                  <strong>{faq.question}</strong>
                  <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>
                    {faq.answer}
                  </div>
                </div>
                {can('content:write') ? (
                  <button
                    type="button"
                    className="secondary"
                    disabled={removeFaq.isPending}
                    onClick={() => removeFaq.mutate(faq.id)}
                  >
                    Remove
                  </button>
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
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing.id)}
      >
        <p>
          “{removing?.title}” and everything the bot learned from it will be gone. The bot stops
          using it at once.
        </p>
      </ConfirmDialog>
    </div>
  );
}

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
  const tabs: { value: AddKind; label: string }[] = [
    { value: 'file', label: 'File' },
    { value: 'text', label: 'Text' },
    { value: 'faq', label: 'Q&A pair' },
    { value: 'website', label: 'Website' },
  ];

  return (
    <section className="card">
      <h2>Add content</h2>
      <div className="segmented" role="group" aria-label="Kind of content">
        {tabs.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={kind === t.value}
            onClick={() => setKind(t.value)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <form onSubmit={submit}>
        <ErrorNotice error={add.error} />
        {saved ? (
          <div className="notice ok" role="status">
            {saved}
          </div>
        ) : null}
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
              <textarea required value={text} onChange={(e) => setText(e.target.value)} rows={8} />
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
        <button type="submit" disabled={add.isPending}>
          {add.isPending ? 'Saving…' : 'Add'}
        </button>
      </form>
    </section>
  );
}
