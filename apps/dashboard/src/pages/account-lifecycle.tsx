import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post, postForDownload } from '../api';
import { useMe } from '../session';
import { ErrorNotice, Field } from '../ui';
import { ConfirmFields, confirmBody, emptyConfirm } from './two-step';

/**
 * The owner's end of an account (Phase 6, D-108): export everything, delete the account (it
 * closes at once and goes for good after 30 days), keep it after all. And the banner every
 * page shows while an account is closing, or paused by Replyo (D-109).
 */

const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/** Calls a deletion off: no password needed, undoing is never dangerous. */
function useKeepAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => post('/api/account/keep'),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      void queryClient.invalidateQueries({ queryKey: ['account-state'] });
    },
  });
}

/** On every page: the account is closing, or Replyo paused it. */
export function AccountBanner() {
  const { data: me } = useMe();
  const keep = useKeepAccount();
  const account = me?.account;
  const suspended = account?.status === 'suspended';
  const state = useQuery({
    queryKey: ['account-state'],
    queryFn: () => get<{ suspendedReason: string | null }>('/api/account/state'),
    enabled: suspended,
  });
  if (!account) return null;
  if (suspended) {
    return (
      <div className="notice error" role="alert" data-testid="account-banner">
        Replyo has paused this account: its bots don't answer anyone.
        {state.data?.suspendedReason ? ` The reason: ${state.data.suspendedReason}` : ''} You can
        still read and export everything; reply to Replyo's email to talk about it.
      </div>
    );
  }
  if (!account.closesAt) return null;
  return (
    <div className="notice warn row" role="alert" data-testid="account-banner">
      <span>
        This account will be deleted on <strong>{longDate(account.closesAt)}</strong>. Its bots no
        longer answer anyone.
      </span>
      <span className="spacer" />
      {account.role === 'owner' ? (
        <button type="button" disabled={keep.isPending} onClick={() => keep.mutate()}>
          Keep this account
        </button>
      ) : null}
      <ErrorNotice error={keep.error} />
    </div>
  );
}

/** Owners: everything in the account, as a ZIP. */
export function ExportCard() {
  const [confirm, setConfirm] = useState(emptyConfirm);
  const download = useMutation({
    mutationFn: () => postForDownload('/api/account/export', { confirm: confirmBody(confirm) }),
    onSuccess: () => setConfirm(emptyConfirm),
  });
  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        download.mutate();
      }}
    >
      <h2 style={{ margin: 0 }}>Export everything</h2>
      <p className="muted small" style={{ margin: 0 }}>
        One ZIP file with the account's bots, content and uploaded files, chats and customers,
        leads, tickets, orders and the audit log — never secrets like bot tokens. Every owner is
        emailed when someone downloads it.
      </p>
      <ErrorNotice error={download.error} />
      {download.isSuccess ? (
        <div className="notice ok" role="status">
          Saved {download.data}.
        </div>
      ) : null}
      <ConfirmFields value={confirm} onChange={setConfirm} />
      <div className="row">
        <button type="submit" disabled={download.isPending}>
          {download.isPending ? 'Preparing…' : 'Download everything'}
        </button>
      </div>
    </form>
  );
}

/** Owners: delete the account, with 30 days to change their mind. */
export function CloseAccountCard() {
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const keep = useKeepAccount();
  const [typed, setTyped] = useState('');
  const [confirm, setConfirm] = useState(emptyConfirm);
  const close = useMutation({
    mutationFn: () =>
      post<{ closesAt: string }>('/api/account/close', {
        accountName: typed,
        confirm: confirmBody(confirm),
      }),
    onSuccess: () => {
      setTyped('');
      setConfirm(emptyConfirm);
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const account = me?.account;
  if (!account) return null;
  if (account.closesAt) {
    return (
      <section className="card stack" data-testid="close-account">
        <h2 style={{ margin: 0 }}>Deleting this account</h2>
        <p style={{ margin: 0 }}>
          It will be deleted for good on <strong>{longDate(account.closesAt)}</strong>, with
          everything in it. Until then, you can keep it: its bots start answering again at once.
        </p>
        <ErrorNotice error={keep.error} />
        <div className="row">
          <button type="button" disabled={keep.isPending} onClick={() => keep.mutate()}>
            Keep this account
          </button>
        </div>
      </section>
    );
  }
  return (
    <form
      className="card stack"
      data-testid="close-account"
      onSubmit={(e) => {
        e.preventDefault();
        close.mutate();
      }}
    >
      <h2 style={{ margin: 0 }}>Delete this account</h2>
      <p className="muted small" style={{ margin: 0 }}>
        Its bots stop answering at once. After 30 days the account and everything in it — bots,
        content, chats, customers, leads — are deleted for good; until then any owner can keep it.
        Export everything first if you want a copy.
      </p>
      <ErrorNotice error={close.error} />
      <Field label={`Type the account's name, “${account.name}”`}>
        <input
          type="text"
          autoComplete="off"
          required
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </Field>
      <ConfirmFields value={confirm} onChange={setConfirm} />
      <div className="row">
        <button
          type="submit"
          className="danger"
          disabled={close.isPending || typed.trim().toLowerCase() !== account.name.toLowerCase()}
        >
          Delete this account
        </button>
      </div>
    </form>
  );
}
