import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { del, get, patch, post, setCsrfToken } from '../api';
import { actionWords, usd, when } from '../format';
import { useCan, useMe } from '../session';
import type {
  AccountSettings,
  AuditEntry,
  Costs as CostsData,
  Me,
  Role,
  Team as TeamData,
} from '../types';
import { CloseAccountCard, ExportCard } from './account-lifecycle';
import {
  ConfirmFields,
  confirmBody,
  emptyConfirm,
  TwoStepCard,
  type ConfirmValue,
} from './two-step';
import { ConfirmDialog, Empty, ErrorNotice, Field, Loading } from '../ui';
import { useBots } from './bots';

const APP_NAMES: Record<string, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
  none: 'Not in a chat (reading content)',
};
const rupees = (inr: number) =>
  `₹${inr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

/** The chats that cost the most in the period (Phase 6, D-113). */
function CostliestChats(props: { days: number; nameOf: (id: string | null) => string }) {
  const chats = useQuery({
    queryKey: ['costs', 'chats', props.days],
    queryFn: () =>
      get<{
        chats: {
          conversationId: string;
          botId: string;
          channelType: string;
          contactName: string | null;
          aiMicroUsd: number;
          replies: number;
        }[];
      }>(`/api/costs/chats?days=${props.days}`),
  });
  if (!chats.data || chats.data.chats.length === 0) return null;
  return (
    <section className="card">
      <h2>The chats that cost the most</h2>
      <table>
        <thead>
          <tr>
            <th>Customer</th>
            <th>Bot</th>
            <th>App</th>
            <th className="num">AI replies</th>
            <th className="num">AI</th>
          </tr>
        </thead>
        <tbody>
          {chats.data.chats.map((c) => (
            <tr key={c.conversationId}>
              <td>
                <Link to={`/conversations/${c.conversationId}`}>
                  {c.contactName ?? 'A customer'}
                </Link>
              </td>
              <td>{props.nameOf(c.botId)}</td>
              <td>{APP_NAMES[c.channelType] ?? c.channelType}</td>
              <td className="num">{c.replies}</td>
              <td className="num">{usd(c.aiMicroUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** AI costs per bot and day, and today's budget use (ARCHITECTURE §12). */
export function Costs() {
  const [days, setDays] = useState(30);
  const costs = useQuery({
    queryKey: ['costs', days],
    queryFn: () => get<CostsData>(`/api/costs?days=${days}`),
  });
  const bots = useBots();
  const nameOf = (id: string | null) =>
    bots.data?.bots.find((b) => b.id === id)?.name ?? (id ? 'A deleted bot' : 'Not tied to a bot');
  if (costs.isPending) return <Loading what="costs" />;
  if (costs.error) return <ErrorNotice error={costs.error} />;
  const data = costs.data;
  const total = data.days.reduce((sum, d) => sum + d.conversationMicroUsd + d.contentMicroUsd, 0);
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Costs</h1>
        <select
          aria-label="Period"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          style={{ width: 'auto' }}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </div>
      <p className="muted">
        The AI in US dollars, from every model call; WhatsApp in rupees, as Meta reported each
        message. Days end at midnight {data.timezone}. Telegram and the web chat are free.{' '}
        <a href={`/api/costs.csv?days=${days}`} download>
          Download CSV
        </a>
      </p>
      <section className="card">
        <h2>Today's budget</h2>
        {data.budgets.length === 0 ? <Empty>No bots yet.</Empty> : null}
        <ul className="list">
          {data.budgets.map((b) => {
            const share =
              b.dailyBudgetMicroUsd > 0
                ? Math.min(1, b.usedTodayMicroUsd / b.dailyBudgetMicroUsd)
                : 1;
            return (
              <li key={b.botId}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{b.name}</strong>
                  <span className="small">
                    {usd(b.usedTodayMicroUsd)} of {usd(b.dailyBudgetMicroUsd)}
                  </span>
                </div>
                <div className="meter" aria-label={`${Math.round(share * 100)}% of today's budget`}>
                  <div
                    style={{
                      width: `${share * 100}%`,
                      background:
                        share >= 1 ? 'var(--bad)' : share >= 0.8 ? 'var(--warn)' : undefined,
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="card" data-testid="costs-by-app">
        <h2>By app</h2>
        {data.byApp.length === 0 ? (
          <Empty>Nothing in this period.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>App</th>
                <th className="num">AI</th>
                <th className="num">AI replies</th>
                <th className="num">WhatsApp messages</th>
                <th className="num">Charged</th>
                <th className="num">Free</th>
                <th className="num">WhatsApp</th>
              </tr>
            </thead>
            <tbody>
              {data.byApp.map((a) => (
                <tr key={a.channelType}>
                  <td>{APP_NAMES[a.channelType] ?? a.channelType}</td>
                  <td className="num">{usd(a.aiMicroUsd)}</td>
                  <td className="num">{a.aiReplies}</td>
                  <td className="num">{a.channelType === 'whatsapp' ? a.waMessages : '–'}</td>
                  <td className="num">{a.channelType === 'whatsapp' ? a.waCharged : '–'}</td>
                  <td className="num">
                    {a.channelType === 'whatsapp'
                      ? `${a.waFreeTier + a.waFreeOther} (${a.waFreeTier} free tier)`
                      : '–'}
                  </td>
                  <td className="num">
                    {a.channelType === 'whatsapp' ? (
                      <>
                        {rupees(a.waInr)}
                        {a.waUnrated ? (
                          <span className="muted small"> · {a.waUnrated} with no rate set</span>
                        ) : null}
                      </>
                    ) : (
                      '–'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small" data-testid="wa-rates">
          {data.waRates.length === 0
            ? "WhatsApp's rupee prices aren't set on this server yet: charged messages are counted, not priced. An operator copies them from Meta's INR rate card (pnpm replyo admin:wa-rate)."
            : `WhatsApp prices in use: ${data.waRates.map((r) => `${r.category} ${rupees(r.inrPerMessage)} since ${r.effectiveFrom}`).join(', ')} (${data.waRates[0]!.source}).`}
        </p>
      </section>
      <CostliestChats days={days} nameOf={nameOf} />
      <section className="card">
        <h2>By day · total {usd(total)}</h2>
        {data.days.length === 0 ? (
          <Empty>No AI calls in this period.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th>Bot</th>
                <th>Conversations</th>
                <th>Reading content</th>
                <th>Replies</th>
              </tr>
            </thead>
            <tbody>
              {data.days.map((d) => (
                <tr key={`${d.day}-${d.botId ?? 'none'}`}>
                  <td>{d.day}</td>
                  <td>{nameOf(d.botId)}</td>
                  <td>{usd(d.conversationMicroUsd)}</td>
                  <td>{usd(d.contentMicroUsd)}</td>
                  <td>
                    {d.replies}
                    {d.unpricedCalls ? (
                      <span className="muted small"> · {d.unpricedCalls} unpriced</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including connecting channels, deleting bots and managing owners.',
  admin: 'Bots, content, settings, costs and the team (not owners).',
  agent: 'Reads conversations.',
};

/** The team: who is in the account, as what, and invitations (ARCHITECTURE §11). */
export function Team() {
  const { data: me } = useMe();
  const can = useCan();
  const queryClient = useQueryClient();
  const team = useQuery({ queryKey: ['team'], queryFn: () => get<TeamData>('/api/team') });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('agent');
  const [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null);
  // Making someone an owner asks the owner to confirm it's them (D-107).
  const [inviteConfirm, setInviteConfirm] = useState<ConfirmValue>(emptyConfirm);
  const [promoting, setPromoting] = useState<{ userId: string; name: string } | null>(null);
  const [promoteConfirm, setPromoteConfirm] = useState<ConfirmValue>(emptyConfirm);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['team'] });
  const invite = useMutation({
    mutationFn: () =>
      post('/api/team/invitations', {
        email,
        role,
        ...(role === 'owner' ? { confirm: confirmBody(inviteConfirm) } : {}),
      }),
    onSuccess: () => {
      setEmail('');
      setInviteConfirm(emptyConfirm);
      refresh();
    },
  });
  const changeRole = useMutation({
    mutationFn: (input: { userId: string; role: Role; confirm?: ConfirmValue }) =>
      patch(`/api/team/members/${input.userId}`, {
        role: input.role,
        ...(input.confirm ? { confirm: confirmBody(input.confirm) } : {}),
      }),
    onSuccess: () => {
      setPromoting(null);
      setPromoteConfirm(emptyConfirm);
    },
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (userId: string) => del(`/api/team/members/${userId}`),
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/api/team/invitations/${id}`),
    onSuccess: refresh,
  });
  const isOwner = me?.account?.role === 'owner';
  const roles: Role[] = isOwner ? ['owner', 'admin', 'agent'] : ['admin', 'agent'];

  if (team.isPending) return <Loading what="the team" />;
  if (team.error) return <ErrorNotice error={team.error} />;
  return (
    <div className="stack" style={{ maxWidth: 860 }}>
      <h1>Team</h1>
      <section className="card">
        <h2>People</h2>
        <ErrorNotice error={promoting ? null : (changeRole.error ?? remove.error)} />
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {team.data.members.map((m) => {
              const editable = can('team:manage') && (isOwner || m.role !== 'owner');
              return (
                <tr key={m.userId}>
                  <td>{m.name}</td>
                  <td>{m.email}</td>
                  <td>
                    {editable ? (
                      <select
                        aria-label={`Role of ${m.name}`}
                        value={m.role}
                        onChange={(e) => {
                          const next = e.target.value as Role;
                          if (next === 'owner') {
                            changeRole.reset();
                            setPromoting({ userId: m.userId, name: m.name });
                          } else {
                            changeRole.mutate({ userId: m.userId, role: next });
                          }
                        }}
                      >
                        {(isOwner ? (['owner', 'admin', 'agent'] as Role[]) : roles).map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    ) : (
                      m.role
                    )}
                  </td>
                  <td>
                    {editable ? (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => setRemoving({ userId: m.userId, name: m.name })}
                      >
                        Remove
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {can('team:manage') ? (
        <section className="card">
          <h2>Invite someone</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              invite.mutate();
            }}
          >
            <ErrorNotice error={invite.error} />
            {invite.isSuccess ? (
              <div className="notice ok">Invitation sent. The link works for 7 days, once.</div>
            ) : null}
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <div style={{ flex: 2, minWidth: 220 }}>
                <Field label="Email">
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </Field>
              </div>
              <div style={{ flex: 1, minWidth: 140 }}>
                <Field label="Role" hint={ROLE_HELP[role]}>
                  <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                    {roles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            </div>
            {role === 'owner' ? (
              <ConfirmFields value={inviteConfirm} onChange={setInviteConfirm} />
            ) : null}
            <button type="submit" disabled={invite.isPending}>
              Send invitation
            </button>
          </form>
          {team.data.invitations.length > 0 ? (
            <>
              <h3 style={{ marginTop: '1.25rem' }}>Waiting to join</h3>
              <ErrorNotice error={revoke.error} />
              <ul className="list">
                {team.data.invitations.map((i) => (
                  <li key={i.id} className="row" style={{ justifyContent: 'space-between' }}>
                    <span>
                      {i.email}{' '}
                      <span className="muted">
                        ({i.role}) · until {when(i.expiresAt)}
                      </span>
                    </span>
                    <button type="button" className="secondary" onClick={() => revoke.mutate(i.id)}>
                      Cancel
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        confirmLabel="Remove"
        danger
        busy={remove.isPending}
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing.userId)}
      >
        <p>They are signed out of this account at once.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={promoting !== null}
        title={`Make ${promoting?.name ?? ''} an owner?`}
        confirmLabel="Make an owner"
        busy={changeRole.isPending}
        onCancel={() => {
          setPromoting(null);
          setPromoteConfirm(emptyConfirm);
        }}
        onConfirm={() =>
          promoting &&
          changeRole.mutate({ userId: promoting.userId, role: 'owner', confirm: promoteConfirm })
        }
      >
        <p>Owners can do everything here, including removing other owners.</p>
        <ErrorNotice error={changeRole.error} />
        <ConfirmFields value={promoteConfirm} onChange={setPromoteConfirm} />
      </ConfirmDialog>
    </div>
  );
}

const ZONES: string[] = (() => {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['Asia/Kolkata', 'UTC'];
  }
})();

/** The account's own settings, and your password. */
export function AccountPage() {
  const { data: me } = useMe();
  const can = useCan();
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ['account'],
    queryFn: () => get<AccountSettings>('/api/account'),
  });
  const [form, setForm] = useState<AccountSettings | null>(null);
  useEffect(() => {
    if (settings.data && !form) setForm(settings.data);
  }, [settings.data, form]);
  const save = useMutation({
    mutationFn: (f: AccountSettings) =>
      patch<AccountSettings>('/api/account', {
        name: f.name,
        timezone: f.timezone,
        retentionMonths: f.retentionMonths,
      }),
    onSuccess: (next) => {
      setForm(next);
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const change = useMutation({
    mutationFn: () =>
      post<Partial<Me>>('/api/password/change', { currentPassword: current, newPassword: next }),
    onSuccess: (me) => {
      setCurrent('');
      setNext('');
      // A new session, with a new CSRF token: carry on with it.
      if (me.csrfToken) {
        setCsrfToken(me.csrfToken);
        queryClient.setQueryData(['me'], me);
      }
    },
  });
  if (!form) return settings.error ? <ErrorNotice error={settings.error} /> : <Loading />;
  const editable = can('account:manage');
  return (
    <div className="stack" style={{ maxWidth: 640 }}>
      <h1>Account</h1>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(form);
        }}
      >
        <h2>Settings</h2>
        <ErrorNotice error={save.error} />
        {save.isSuccess ? <div className="notice ok">Saved.</div> : null}
        <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0 }}>
          <Field label="Account name">
            <input
              type="text"
              required
              maxLength={200}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </Field>
          <Field
            label="Time zone"
            hint="Days end at midnight here: costs and the daily budget follow it."
          >
            <select
              value={form.timezone}
              onChange={(e) => setForm({ ...form, timezone: e.target.value })}
            >
              {/* The account's own zone is always listed: browsers name some zones
                  differently (Chrome says Asia/Calcutta for Asia/Kolkata), and a missing value
                  would show the first zone and save it without anyone choosing it. */}
              {(ZONES.includes(form.timezone) ? ZONES : [form.timezone, ...ZONES]).map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Keep chats for"
            hint="Older chats are deleted every night. People are told this in the first message."
          >
            <select
              value={form.retentionMonths}
              onChange={(e) => setForm({ ...form, retentionMonths: Number(e.target.value) })}
            >
              {[3, 6, 12, 24].map((m) => (
                <option key={m} value={m}>
                  {m} months
                </option>
              ))}
            </select>
          </Field>
          {editable ? (
            <button type="submit" disabled={save.isPending}>
              Save
            </button>
          ) : null}
        </fieldset>
      </form>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          change.mutate();
        }}
      >
        <h2>Your password</h2>
        <ErrorNotice error={change.error} />
        {change.isSuccess ? (
          <div className="notice ok">Password changed. Other sessions were signed out.</div>
        ) : null}
        <Field label="Current password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </Field>
        <Field label="New password" hint="At least 10 characters.">
          <input
            type="password"
            autoComplete="new-password"
            minLength={10}
            required
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </Field>
        <button type="submit" disabled={change.isPending}>
          Change password
        </button>
      </form>
      <TwoStepCard />
      {me?.account?.role === 'owner' ? (
        <>
          <ExportCard />
          <CloseAccountCard />
        </>
      ) : null}
    </div>
  );
}

/** Who did what in this account (append-only). */
export function Audit() {
  const audit = useQuery({
    queryKey: ['audit'],
    queryFn: () => get<{ entries: AuditEntry[] }>('/api/audit'),
  });
  if (audit.isPending) return <Loading what="the audit log" />;
  if (audit.error) return <ErrorNotice error={audit.error} />;
  return (
    <div className="stack">
      <h1>Audit log</h1>
      <p className="muted">
        Every change in this account, newest first. Nobody can edit or delete it.
      </p>
      <section className="card">
        {audit.data.entries.length === 0 ? <Empty>Nothing yet.</Empty> : null}
        <ul className="list">
          {audit.data.entries.map((e) => (
            <li key={e.id}>
              <strong>{e.actor?.name ?? 'Replyo'}</strong> {actionWords(e.action)}
              <div className="small muted">
                {when(e.at)}
                {Object.keys(e.details).length > 0
                  ? ` · ${Object.entries(e.details)
                      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
                      .join(' · ')}`
                  : ''}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
