import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  CalendarDays,
  ChartColumn,
  Contact,
  CreditCard,
  Inbox,
  LifeBuoy,
  LogOut,
  Menu,
  MessagesSquare,
  ScrollText,
  Settings,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { onSignedOut, post } from '../api';
import { Assistant, AssistantLauncher } from '../assistant';
import { initials } from '../format';
import { connectLive } from '../live';
import { useInboxCounts } from './inbox';
import { AccountBanner } from './account-lifecycle';
import { BillingBanner } from './billing';
import { TwoStepNudge } from './two-step';
import { signOut, useCan, useMe, useResetSession } from '../session';
import type { Me } from '../types';
import { EmptyState, ErrorNotice, Loading } from '../ui';

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  show: boolean;
  end?: boolean;
  count?: number;
}

/**
 * The signed-in frame: a sidebar (a drawer on small screens) with the account switcher, the
 * navigation and who is signed in; live updates; and the account-wide banners.
 */
export function Layout() {
  const { data: me, isPending, error } = useMe();
  const can = useCan();
  const queryClient = useQueryClient();
  const reset = useResetSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [live, setLive] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // The in-app assistant (D-117): it keeps its conversation while closed.
  const [assistantOpen, setAssistantOpen] = useState(false);
  const openAssistant = useCallback(() => {
    setMenuOpen(false);
    setAssistantOpen(true);
  }, []);
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);
  const toggleAssistant = useCallback(() => {
    setMenuOpen(false);
    setAssistantOpen((open) => !open);
  }, []);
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

  // The drawer closes when a page is chosen, and with Escape.
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  // Each page is named in the tab and the history ("Inbox · Replyo"), and moving to another
  // section puts keyboard and screen-reader users on its heading. Moving within a section (from
  // one chat to the next, between a bot's tabs) leaves focus where it is.
  const section = location.pathname.split('/')[1] ?? '';
  const previousSection = useRef<string | null>(null);
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const heading = document.querySelector<HTMLElement>('#main h1');
        const name = heading?.textContent?.trim();
        document.title = name ? `${name} · Replyo` : 'Replyo';
        const moved = previousSection.current !== null && previousSection.current !== section;
        previousSection.current = section;
        if (moved && heading) {
          heading.tabIndex = -1;
          heading.focus();
        }
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [location.pathname, section]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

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

  const showAssistant = Boolean(me.account) && can('bots:read');

  const groups: { label?: string; items: NavItem[] }[] = [
    {
      items: [
        { to: '/', label: 'Bots', icon: Bot, end: true, show: can('bots:read') },
        {
          to: '/inbox',
          label: 'Inbox',
          icon: Inbox,
          show: can('inbox:work'),
          count: counts?.waiting,
        },
        // The day's bookings by resource, for bots that take them.
        { to: '/bookings', label: 'Bookings', icon: CalendarDays, show: can('bookings:read') },
        {
          to: '/conversations',
          label: 'Conversations',
          icon: MessagesSquare,
          show: can('conversations:read'),
        },
        { to: '/leads', label: 'Leads', icon: Contact, show: can('leads:read') },
      ],
    },
    {
      label: 'Measure',
      items: [
        { to: '/insights', label: 'Insights', icon: ChartColumn, show: can('insights:read') },
        { to: '/costs', label: 'Costs', icon: Wallet, show: can('costs:read') },
      ],
    },
    {
      label: 'Manage',
      items: [
        { to: '/team', label: 'Team', icon: Users, show: can('team:read') },
        { to: '/billing', label: 'Billing', icon: CreditCard, show: can('account:manage') },
        { to: '/audit', label: 'Audit log', icon: ScrollText, show: can('audit:read') },
        { to: '/account', label: 'Account', icon: Settings, show: Boolean(me.account) },
      ],
    },
    {
      // Always there: the short guide for anyone new (pages/help.tsx).
      items: [{ to: '/help', label: 'Help', icon: LifeBuoy, show: true }],
    },
  ];

  return (
    <div
      className={`app${menuOpen ? ' menu-open' : ''}${showAssistant && assistantOpen ? ' assistant-open' : ''}`}
    >
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="mobile-bar">
        <button
          type="button"
          className="ghost icon"
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          aria-expanded={menuOpen}
          aria-controls="sidebar"
          onClick={() => setMenuOpen((open) => !open)}
        >
          {menuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </button>
        <span className="brand">Replyo</span>
        <span className="spacer" />
        {showAssistant ? (
          <AssistantLauncher compact open={assistantOpen} onToggle={toggleAssistant} />
        ) : null}
        {me.account ? (
          <span
            className={`live${live ? ' on' : ''}`}
            role="img"
            aria-label={live ? 'Connected' : 'Reconnecting'}
            title={live ? 'Updates appear as they happen' : 'Reconnecting… the page still works'}
          />
        ) : null}
      </header>
      <div className="scrim" aria-hidden="true" onClick={() => setMenuOpen(false)} />
      <aside id="sidebar" className="sidebar">
        <NavLink to="/" className="brand">
          Replyo
        </NavLink>
        {me.account ? (
          <div className="account-switch">
            <span className="account-mark" aria-hidden="true">
              {initials(me.account.name)}
            </span>
            {me.accounts.length > 1 ? (
              <select
                aria-label="Account"
                value={me.account.id}
                disabled={switchAccount.isPending}
                onChange={(e) => switchAccount.mutate(e.target.value)}
              >
                {me.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="account-name" title={me.account.name}>
                {me.account.name}
              </span>
            )}
          </div>
        ) : null}
        {showAssistant ? (
          <AssistantLauncher open={assistantOpen} onToggle={toggleAssistant} />
        ) : null}
        <nav className="nav" aria-label="Main">
          {groups.map((group, index) => {
            const items = group.items.filter((item) => item.show);
            if (items.length === 0) return null;
            return (
              <div key={group.label ?? index}>
                {group.label ? (
                  <div className="nav-label" aria-hidden="true">
                    {group.label}
                  </div>
                ) : null}
                {items.map((item) => (
                  <NavLink key={item.to} to={item.to} end={item.end}>
                    <item.icon aria-hidden="true" />
                    <span>{item.label}</span>
                    {item.count ? (
                      <span className="count" aria-label={`${item.count} waiting`}>
                        {item.count}
                      </span>
                    ) : null}
                  </NavLink>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <div className="me">
            <span className="avatar" aria-hidden="true">
              {initials(me.user.name)}
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="me-name" title={me.user.email}>
                {me.user.name}
              </div>
              {me.account ? (
                <span
                  className={`live${live ? ' on' : ''}`}
                  title={
                    live ? 'Updates appear as they happen' : 'Reconnecting… the page still works'
                  }
                >
                  {live ? 'Live' : 'Offline'}
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="ghost icon"
            aria-label="Sign out"
            title="Sign out"
            disabled={leave.isPending}
            onClick={() => leave.mutate()}
          >
            <LogOut aria-hidden="true" />
          </button>
        </div>
      </aside>
      <div className="main">
        <main id="main" className="page" tabIndex={-1}>
          <ErrorNotice error={switchAccount.error} />
          <AccountBanner />
          <BillingBanner />
          <TwoStepNudge />
          <Outlet />
        </main>
      </div>
      {showAssistant && me.account ? (
        <Assistant
          key={me.account.id}
          open={assistantOpen}
          onOpen={openAssistant}
          onClose={closeAssistant}
        />
      ) : null}
    </div>
  );
}

export function NotFound() {
  return (
    <main className="narrow">
      <p className="brand">Replyo</p>
      <div className="card">
        <EmptyState
          level={1}
          title="Not found"
          action={
            <a className="button" href="/">
              Go to your bots
            </a>
          }
        >
          There is nothing here.
        </EmptyState>
      </div>
    </main>
  );
}
