import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post } from '../api';
import { when } from '../format';
import { useCan } from '../session';
import type { Gap } from '../types';
import { Empty, ErrorNotice, Field, Loading } from '../ui';
import { useBotId } from './bot';

/** What the bot couldn't answer, most asked first. "Add answer" turns one into a Q&A pair. */
export function Gaps() {
  const botId = useBotId();
  const can = useCan();
  const gaps = useQuery({
    queryKey: ['gaps', botId],
    queryFn: () => get<{ gaps: Gap[] }>(`/api/bots/${botId}/gaps`),
  });
  if (gaps.isPending) return <Loading what="the gap list" />;
  if (gaps.error) return <ErrorNotice error={gaps.error} />;
  return (
    <section className="card" style={{ maxWidth: 820 }}>
      <h2>Questions the bot couldn't answer</h2>
      <p className="muted">
        Similar questions are counted together. Card numbers, phone numbers and emails were removed
        before they were saved.
      </p>
      {gaps.data.gaps.length === 0 ? (
        <Empty>Nothing here: the bot could answer everything so far.</Empty>
      ) : (
        <ul className="list">
          {gaps.data.gaps.map((gap) => (
            <GapItem key={gap.id} botId={botId} gap={gap} canAnswer={can('content:write')} />
          ))}
        </ul>
      )}
    </section>
  );
}

function GapItem(props: { botId: string; gap: Gap; canAnswer: boolean }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const done = () => {
    void queryClient.invalidateQueries({ queryKey: ['gaps', props.botId] });
    void queryClient.invalidateQueries({ queryKey: ['sources', props.botId] });
    void queryClient.invalidateQueries({ queryKey: ['faqs', props.botId] });
  };
  const save = useMutation({
    mutationFn: () => post(`/api/bots/${props.botId}/gaps/${props.gap.id}/answer`, { answer }),
    onSuccess: done,
  });
  const dismiss = useMutation({
    mutationFn: () => post(`/api/bots/${props.botId}/gaps/${props.gap.id}/dismiss`),
    onSuccess: done,
  });
  return (
    <li data-testid="gap">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <strong>{props.gap.question}</strong>
          <div className="muted small">
            Asked {props.gap.timesAsked} {props.gap.timesAsked === 1 ? 'time' : 'times'} · last{' '}
            {when(props.gap.lastAskedAt)}
          </div>
        </div>
        {props.canAnswer && !open ? (
          <div className="row">
            <button type="button" onClick={() => setOpen(true)}>
              Add answer
            </button>
            <button
              type="button"
              className="secondary"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate()}
            >
              Dismiss
            </button>
          </div>
        ) : null}
      </div>
      <ErrorNotice error={save.error ?? dismiss.error} />
      {open ? (
        <form
          style={{ marginTop: '0.75rem' }}
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field
            label="Answer"
            hint={`Saved as a Q&A pair for “${props.gap.searchQuery}”. The bot can use it within a minute.`}
          >
            <textarea
              required
              maxLength={4000}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </Field>
          <div className="row">
            <button type="submit" disabled={save.isPending}>
              Save answer
            </button>
            <button type="button" className="secondary" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </li>
  );
}
