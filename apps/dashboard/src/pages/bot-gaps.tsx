import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, MessageCircleQuestionMark, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { Navigate } from 'react-router';
import { get, post } from '../api';
import { useCan } from '../session';
import type { Gap } from '../types';
import { EmptyState, ErrorNotice, Field, Loading } from '../ui';
import { CardHead, TimeAgo, useBotId, useFirstTab } from './bot';

/** What the bot couldn't answer, most asked first. "Add answer" turns one into a Q&A pair. */
export function Gaps() {
  const botId = useBotId();
  const can = useCan();
  const firstTab = useFirstTab(botId);
  if (!can('content:read')) return <Navigate to={firstTab} replace />;
  return <GapList key={botId} botId={botId} />;
}

function GapList(props: { botId: string }) {
  const { botId } = props;
  const can = useCan();
  const gaps = useQuery({
    queryKey: ['gaps', botId],
    queryFn: () => get<{ gaps: Gap[] }>(`/api/bots/${botId}/gaps`),
  });
  if (gaps.isPending) return <Loading what="the gap list" />;
  if (gaps.error) return <ErrorNotice error={gaps.error} />;
  const list = gaps.data.gaps;
  return (
    <section className="card builder-gaps">
      <CardHead
        icon={MessageCircleQuestionMark}
        title={
          <>
            Questions the bot couldn't answer
            {list.length > 0 ? <span className="builder-count">{list.length}</span> : null}
          </>
        }
        description="Most asked first, with similar questions counted together. Card numbers, phone numbers and emails were removed before they were saved."
      />
      {list.length === 0 ? (
        <EmptyState icon={CircleCheck} title="No unanswered questions">
          Nothing here: the bot could answer everything so far.
        </EmptyState>
      ) : (
        <ul className="builder-gap-list">
          {list.map((gap) => (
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
  const times = props.gap.timesAsked;
  return (
    <li data-testid="gap" className="builder-gap">
      <div className="builder-gap-row">
        <span className="builder-gap-count" aria-hidden="true">
          {times}
        </span>
        <div className="builder-gap-text">
          <p className="builder-gap-q">{props.gap.question}</p>
          <p className="builder-gap-meta">
            Asked {times} {times === 1 ? 'time' : 'times'} · last asked{' '}
            <TimeAgo iso={props.gap.lastAskedAt} />
          </p>
        </div>
        {props.canAnswer && !open ? (
          <div className="builder-gap-actions">
            <button type="button" className="small" onClick={() => setOpen(true)}>
              <Plus aria-hidden="true" />
              Add answer
            </button>
            <button
              type="button"
              className="secondary small"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate()}
            >
              <X aria-hidden="true" />
              Dismiss
            </button>
          </div>
        ) : null}
      </div>
      <ErrorNotice error={save.error ?? dismiss.error} />
      {open ? (
        <form
          className="builder-gap-form"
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
              autoFocus
              maxLength={4000}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </Field>
          <div className="builder-form-actions">
            <button type="submit" disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save answer'}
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
