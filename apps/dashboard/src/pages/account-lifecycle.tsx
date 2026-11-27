import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArchiveArrowDown, CalendarClock, CircleCheck, Download, Pause, Trash } from 'lucide-react';
import { useState } from 'react';
import { get, post, postForDownload } from '../api';
import { useMe } from '../session';
import { ErrorNotice, Field } from '../ui';
import { ConfirmFields, SectionHead, confirmBody, emptyConfirm } from './two-step';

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
      <div className="notice error settings-banner" role="alert" data-testid="account-banner">
        <span className="settings-banner-icon" aria-hidden="true">
          <Pause />
        </span>
        <div className="settings-banner-text">
          <strong>Replyo has paused this account: its bots don't answer anyone.</strong>
          <span>
            {state.data?.suspendedReason ? `The reason: ${state.data.suspendedReason} ` : ''}You can
            still read and export everything; reply to Replyo's email to talk about it.
          </span>
        </div>
      </div>
    );
  }
  if (!account.closesAt) return null;
  return (
    <div className="notice warn settings-banner" role="alert" data-testid="account-banner">
      <span className="settings-banner-icon" aria-hidden="true">
        <CalendarClock />
      </span>
      <div className="settings-banner-text">
        <span>
          This account will be deleted on <strong>{longDate(account.closesAt)}</strong>. Its bots no
          longer answer anyone.
        </span>
        <ErrorNotice error={keep.error} />
      </div>
      {account.role === 'owner' ? (
        <div className="settings-banner-actions">
          <button
            type="button"
            className="small"
            disabled={keep.isPending}
            onClick={() => keep.mutate()}
          >
            Keep this account
          </button>
        </div>
      ) : null}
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
      className="card settings-panel"
      onSubmit={(e) => {
        e.preventDefault();
        download.mutate();
      }}
    >
      <div className="settings-panel-body">
        <SectionHead
          icon={ArchiveArrowDown}
          title="Export everything"
          description="One ZIP file with the account's bots, content and uploaded files, chats and customers, leads, tickets, orders and the audit log — never secrets like bot tokens. Every owner is emailed when someone downloads it."
        />
        <ErrorNotice error={download.error} />
        {download.isSuccess ? (
          <div className="notice ok settings-notice" role="status">
            <CircleCheck aria-hidden="true" />
            <span>Saved {download.data}.</span>
          </div>
        ) : null}
        <ConfirmFields value={confirm} onChange={setConfirm} />
      </div>
      <div className="settings-panel-foot">
        <button type="submit" disabled={download.isPending}>
          <Download aria-hidden="true" />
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
      <section className="card settings-panel is-danger" data-testid="close-account">
        <div className="settings-panel-body">
          <SectionHead
            icon={CalendarClock}
            tone="danger"
            title="Deleting this account"
            description={
              <>
                It will be deleted for good on <strong>{longDate(account.closesAt)}</strong>, with
                everything in it. Until then, you can keep it: its bots start answering again at
                once.
              </>
            }
          />
          <ErrorNotice error={keep.error} />
        </div>
        <div className="settings-panel-foot">
          <button type="button" disabled={keep.isPending} onClick={() => keep.mutate()}>
            Keep this account
          </button>
        </div>
      </section>
    );
  }
  return (
    <form
      className="card settings-panel is-danger"
      data-testid="close-account"
      onSubmit={(e) => {
        e.preventDefault();
        close.mutate();
      }}
    >
      <div className="settings-panel-body">
        <SectionHead
          icon={Trash}
          tone="danger"
          title="Delete this account"
          description="Its bots stop answering at once and its paid plan is cancelled. After 30 days the account and everything in it — bots, content, chats, customers, leads — are deleted for good; until then any owner can keep it. Export everything first if you want a copy."
        />
        <ErrorNotice error={close.error} />
        <div className="settings-fields is-narrow">
          <Field label={`Type the account's name, “${account.name}”`}>
            <input
              type="text"
              autoComplete="off"
              required
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </Field>
        </div>
        <ConfirmFields value={confirm} onChange={setConfirm} />
      </div>
      <div className="settings-panel-foot">
        <span className="settings-foot-note">Any owner can keep it for 30 days.</span>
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
