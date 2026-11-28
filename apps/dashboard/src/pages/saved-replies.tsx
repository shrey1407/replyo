import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, MessageSquareText, Pencil, Plus, Trash } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { del, patch, post } from '../api';
import { when } from '../format';
import { useCan } from '../session';
import type { SavedReply } from '../types';
import { ConfirmDialog, Empty, ErrorNotice, Field, Loading, PageHeader } from '../ui';
import { SAVED_REPLIES } from './inbox';

/**
 * The inbox's saved replies: answers the team gives often, written once, each with a shortcut
 * that puts it into the reply box ("/refund"). One list for the whole account, used in every
 * bot's chats. Owners and admins add, change and delete them here; everyone else sees the list
 * and uses it in the inbox. A change shows at once in everyone's reply box (a live hint).
 */

const BODY_MAX = 2_000;
const SHORTCUT_MAX = 30;

/** What the shortcut box keeps: no "/", lowercase, spaces as hyphens ("Refund policy" → "refund-policy"). */
const asShortcut = (value: string) =>
  value.replace(/^\/+/, '').toLowerCase().replace(/\s+/g, '-').slice(0, SHORTCUT_MAX);

export function SavedReplies() {
  const can = useCan();
  const canManage = can('replies:manage');
  const queryClient = useQueryClient();
  const list = useQuery(SAVED_REPLIES);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['saved-replies'] });
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SavedReply | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => del(`/api/saved-replies/${id}`),
    onSuccess: () => {
      setDeleting(null);
      refresh();
    },
  });
  const replies = list.data?.savedReplies;

  return (
    <div className="stack">
      <PageHeader
        title="Saved replies"
        description="Answers your team gives often, written once. In the inbox, type / and a shortcut in the reply box to put one in. They work in every bot's chats."
        actions={
          <Link to="/inbox" className="button secondary">
            <ChevronLeft aria-hidden="true" />
            Back to the inbox
          </Link>
        }
      />
      {canManage ? (
        <section className="card">
          <h2>Add a saved reply</h2>
          <SavedReplyForm onSaved={refresh} />
        </section>
      ) : (
        <div className="notice" role="note">
          Only owners and admins can change saved replies. To use one, type / in the inbox’s reply
          box.
        </div>
      )}
      <section className="card">
        <h2>
          Your saved replies
          {replies && replies.length > 0 ? (
            <span className="replies-count"> · {replies.length}</span>
          ) : null}
        </h2>
        <ErrorNotice error={list.error} />
        {list.isPending ? <Loading what="the saved replies" /> : null}
        {replies && replies.length === 0 ? (
          <Empty icon={MessageSquareText}>
            No saved replies yet.
            {canManage ? ' Add the answers your team types most often.' : ''}
          </Empty>
        ) : null}
        {replies && replies.length > 0 ? (
          <ul className="replies-list">
            {replies.map((reply) =>
              editing === reply.id ? (
                <li key={reply.id} className="replies-item is-editing">
                  <SavedReplyForm
                    reply={reply}
                    onSaved={() => {
                      setEditing(null);
                      refresh();
                    }}
                    onCancel={() => setEditing(null)}
                  />
                </li>
              ) : (
                <li key={reply.id} className="replies-item" data-testid="saved-reply">
                  <div className="replies-text">
                    <span className="replies-shortcut">/{reply.shortcut}</span>
                    <p className="replies-body">{reply.body}</p>
                    <span className="replies-meta">
                      {reply.updatedBy ? `${reply.updatedBy.name} · ` : ''}
                      <time dateTime={reply.updatedAt}>{when(reply.updatedAt)}</time>
                    </span>
                  </div>
                  {canManage ? (
                    <div className="replies-actions">
                      <button
                        type="button"
                        className="secondary small"
                        aria-label={`Edit /${reply.shortcut}`}
                        onClick={() => setEditing(reply.id)}
                      >
                        <Pencil aria-hidden="true" />
                        Edit
                      </button>
                      <button
                        type="button"
                        className="secondary danger small"
                        aria-label={`Delete /${reply.shortcut}`}
                        onClick={() => {
                          remove.reset();
                          setDeleting(reply);
                        }}
                      >
                        <Trash aria-hidden="true" />
                        Delete
                      </button>
                    </div>
                  ) : null}
                </li>
              ),
            )}
          </ul>
        ) : null}
      </section>
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this saved reply?"
        confirmLabel="Delete"
        danger
        busy={remove.isPending}
        error={remove.error}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      >
        <p>
          /{deleting?.shortcut} goes for everyone on the team. Replies already sent with it stay as
          they are.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** A new saved reply, or changes to one (only what changed is sent). */
function SavedReplyForm(props: { reply?: SavedReply; onSaved: () => void; onCancel?: () => void }) {
  const original = props.reply;
  const [shortcut, setShortcut] = useState(original?.shortcut ?? '');
  const [body, setBody] = useState(original?.body ?? '');
  const save = useMutation({
    mutationFn: (change: Partial<Pick<SavedReply, 'shortcut' | 'body'>>) =>
      original
        ? patch<SavedReply>(`/api/saved-replies/${original.id}`, change)
        : post<SavedReply>('/api/saved-replies', change),
    onSuccess: () => {
      if (!original) {
        setShortcut('');
        setBody('');
      }
      props.onSaved();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    if (!original) {
      save.mutate({ shortcut, body });
      return;
    }
    const change = {
      ...(shortcut !== original.shortcut ? { shortcut } : {}),
      ...(body !== original.body ? { body } : {}),
    };
    if (Object.keys(change).length === 0) props.onCancel?.();
    else save.mutate(change);
  };
  return (
    <form
      className="replies-form"
      onSubmit={submit}
      aria-label={original ? `Edit /${original.shortcut}` : 'Add a saved reply'}
    >
      <div className="replies-form-grid">
        <Field label="Shortcut" hint="Lowercase letters, digits and hyphens, like refund-policy.">
          <span className="replies-shortcut-input">
            <span className="replies-slash" aria-hidden="true">
              /
            </span>
            <input
              type="text"
              value={shortcut}
              maxLength={SHORTCUT_MAX}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              onChange={(e) => setShortcut(asShortcut(e.target.value))}
            />
          </span>
        </Field>
        <Field
          label="Reply"
          hint={`What goes into the reply box, up to ${BODY_MAX.toLocaleString('en-IN')} characters.`}
        >
          <textarea
            rows={3}
            value={body}
            maxLength={BODY_MAX}
            required
            onChange={(e) => setBody(e.target.value)}
          />
        </Field>
      </div>
      <ErrorNotice error={save.error} />
      <div className="row">
        <button type="submit" disabled={save.isPending || !shortcut || !body.trim()}>
          {original ? null : <Plus aria-hidden="true" />}
          {save.isPending ? 'Saving…' : original ? 'Save' : 'Add saved reply'}
        </button>
        {props.onCancel ? (
          <button type="button" className="secondary" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
