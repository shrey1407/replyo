import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { onSignedOut, post } from '../api';
import { connectLive } from '../live';
import { useInboxCounts } from './inbox';
import { AccountBanner } from './account-lifecycle';
import { BillingBanner } from './billing';
import { TwoStepNudge } from './two-step';
import { signOut, useCan, useMe, useResetSession } from '../session';
import type { Me } from '../types';
import { ErrorNotice, Loading } from '../ui';

/** The signed-in frame: account switcher, navigation, live updates. */
export function Layout() {
  const { data: me, isPending, error } = useMe();
  const can = useCan();
  const queryClient = useQueryClient();
  const reset = useResetSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [live, setLive] = useState(false);
  const accountId = me?.account?.id;
  const counts = useInboxCounts(Boolean(accountId) && can('inbox:work'));

  // The server ended the session (expired, signed out elsewhere, removed from the team).
  useEffect(() => {
    onSignedOut(() => {
      reset(null);
      void navigate('/sign-in');
    });
  }, [navigate, reset]);

  // One live connection per account; switching account starts a new one.
  useEffect(() => {
    if (!accountId) return;
    return connectLive(queryClient, setLive);
  }, [accountId, queryClient]);

  const switchAccount = useMutation({
    mutationFn: (id: string) => post<Me>('/api/me/account', { accountId: id }),
    onSuccess: (next) => {
      reset(next);
      void navigate('/');
    },
  });
  const leave = useMutation({
    mutationFn: signOut,
    onSettled: () => {
      reset(null);
      void navigate('/sign-in');
    },
  });

  if (isPending) return <Loading />;
  if (error) return <ErrorNotice error={error} />;
  if (!me) return <Navigate to="/sign-in" replace />;
  if (!me.account && location.pathname !== '/choose-account') {
    return <Navigate to="/choose-account" replace />;
  }

  const links = [
    { to: '/', label: 'Bots', end: true, show: can('bots:read') },
    {
      to: '/inbox',
      label: counts?.waiting ? `Inbox (${counts.waiting})` : 'Inbox',
      show: can('inbox:work'),
    },
    { to: '/conversations', label: 'Conversations', show: can('conversations:read') },
    { to: '/leads', label: 'Leads', show: can('leads:read') },
    { to: '/insights', label: 'Insights', show: can('insights:read') },
    { to: '/costs', label: 'Costs', show: can('costs:read') },
    { to: '/team', label: 'Team', show: can('team:read') },
    { to: '/audit', label: 'Audit log', show: can('audit:read') },
    { to: '/billing', label: 'Billing', show: can('account:manage') },
    { to: '/account', label: 'Account', show: Boolean(me.account) },
  ];

  return (
    <>
      <header className="topbar">
        <NavLink to="/" className="brand">
          Replyo
        </NavLink>
        {me.accounts.length > 1 && me.account ? (
          <select
            aria-label="Account"
            value={me.account.id}
            onChange={(e) => switchAccount.mutate(e.target.value)}
            style={{ width: 'auto' }}
          >
            {me.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        ) : me.account ? (
          <strong>{me.account.name}</strong>
        ) : null}
        <nav className="nav" aria-label="Main">
          {links
            .filter((l) => l.show)
            .map((l) => (
              <NavLink key={l.to} to={l.to} end={l.end}>
                {l.label}
              </NavLink>
            ))}
        </nav>
        <span className="spacer" />
        {me.account ? (
          <span
            className={`badge ${live ? 'ok' : ''}`}
            title={live ? 'Updates appear as they happen' : 'Reconnecting… the page still works'}
          >
            {live ? 'Live' : 'Offline'}
          </span>
        ) : null}
        <span className="muted small">{me.user.name}</span>
        <button type="button" className="secondary" onClick={() => leave.mutate()}>
          Sign out
        </button>
      </header>
      <main className="page">
        <ErrorNotice error={switchAccount.error} />
        <AccountBanner />
        <BillingBanner />
        <TwoStepNudge />
        <Outlet />
      </main>
    </>
  );
}

export function NotFound() {
  return (
    <main className="narrow">
      <div className="card">
        <h1>Not found</h1>
        <p>There is nothing here.</p>
        <a href="/">Go to your bots</a>
      </div>
    </main>
  );
}
