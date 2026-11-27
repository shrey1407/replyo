import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot as BotIcon,
  Building,
  CircleCheck,
  Download,
  KeyRound,
  Mail,
  ScrollText,
  Send,
  Sparkles,
  UserRoundPlus,
  Wallet,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, del, get, patch, post, setCsrfToken } from '../api';
import type { Point } from '../charts';
import { actionWords, initials, usd, when } from '../format';
import { useCan, useMe } from '../session';
import type {
  AccountSettings,
  AuditEntry,
  BotSummary,
  Costs as CostsData,
  Me,
  Member,
  Role,
  Team as TeamData,
} from '../types';
import { Badge, ConfirmDialog, Empty, ErrorNotice, Field, Loading, PageHeader } from '../ui';
import { CloseAccountCard, ExportCard } from './account-lifecycle';
import { useBots } from './bots';
import {
  AppLabel,
  BotLabel,
  DayChartCard,
  addDays,
  dayLabel,
  dayShort,
  daysFrom,
  todayIn,
} from './insights';
import {
  ConfirmFields,
  SectionHead,
  TwoStepCard,
  confirmBody,
  emptyConfirm,
  type ConfirmValue,
} from './two-step';

const APP_NAMES: Record<string, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
  none: 'Not in a chat (reading content)',
};
const rupees = (inr: number) =>
  `₹${inr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
/** "1 person", "3 people" */
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;
const shortDate = (iso: string) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? '–'
    : at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

type BotOf = (id: string | null) => BotSummary | undefined;
type NameOf = (id: string | null) => string;

/** The chats that cost the most in the period (Phase 6, D-113). */
function CostliestChats(props: { days: number; botOf: BotOf; nameOf: NameOf }) {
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
    placeholderData: keepPreviousData,
  });
  if (!chats.data || chats.data.chats.length === 0) return null;
  return (
    <section className="card">
      <h2>The chats that cost the most</h2>
      <div className="table-wrap">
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
                <td>
                  <BotLabel bot={props.botOf(c.botId)} name={props.nameOf(c.botId)} />
                </td>
                <td>
                  <AppLabel type={c.channelType} name={APP_NAMES[c.channelType] ?? c.channelType} />
                </td>
                <td className="num">{c.replies}</td>
                <td className="num">{usd(c.aiMicroUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Today's spend against each bot's daily budget: amber near it, red once it's reached. */
function Budgets(props: { budgets: CostsData['budgets']; timezone: string }) {
  return (
    <section className="card">
      <h2>Today's budget</h2>
      {props.budgets.length === 0 ? (
        <Empty icon={BotIcon}>No bots yet.</Empty>
      ) : (
        <>
          <ul className="settings-budgets">
            {props.budgets.map((b) => {
              const share =
                b.dailyBudgetMicroUsd > 0
                  ? Math.min(1, b.usedTodayMicroUsd / b.dailyBudgetMicroUsd)
                  : 1;
              const percent = Math.round(share * 100);
              const tone = share >= 1 ? 'bad' : share >= 0.8 ? 'warn' : '';
              return (
                <li key={b.botId}>
                  <div className="settings-budget-line">
                    <span className="settings-budget-name">{b.name}</span>
                    {tone ? (
                      <Badge tone={tone}>{tone === 'bad' ? 'Budget reached' : 'Nearly used'}</Badge>
                    ) : null}
                    <span className="settings-budget-figure">
                      {usd(b.usedTodayMicroUsd)}{' '}
                      <span className="muted">of {usd(b.dailyBudgetMicroUsd)}</span>
                    </span>
                  </div>
                  <div
                    className={`settings-meter${tone ? ` is-${tone}` : ''}`}
                    role="meter"
                    aria-label={`${b.name}: today's budget`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    aria-valuetext={`${percent}% of today's budget used`}
                  >
                    <span style={{ width: `${share * 100}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="settings-card-text">
            The AI in chats, not reading content. It starts again at midnight {props.timezone}.
          </p>
        </>
      )}
    </section>
  );
}

/** AI costs per bot and day, and today's budget use (ARCHITECTURE §12). */
export function Costs() {
  const [days, setDays] = useState(30);
  const costs = useQuery({
    queryKey: ['costs', days],
    // The period travels with its numbers: while new ones load, the old ones keep their axis.
    queryFn: async () => ({ period: days, ...(await get<CostsData>(`/api/costs?days=${days}`)) }),
    placeholderData: keepPreviousData,
  });
  const bots = useBots();
  const botOf: BotOf = (id) => bots.data?.bots.find((b) => b.id === id);
  const nameOf: NameOf = (id) => botOf(id)?.name ?? (id ? 'A deleted bot' : 'Not tied to a bot');
  return (
    <div className="stack">
      <PageHeader
        title="Costs"
        description="The AI in US dollars, from every model call; WhatsApp in rupees, as Meta reported each message. Telegram and the web chat are free."
        actions={
          <>
            <div className="settings-filters" role="group" aria-label="Filters">
              <select
                aria-label="Period"
                className="settings-filter"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                <option value={7}>Last 7 days</option>
                <option value={30}>Last 30 days</option>
                <option value={90}>Last 90 days</option>
              </select>
            </div>
            <a className="button secondary" href={`/api/costs.csv?days=${days}`} download>
              <Download aria-hidden="true" />
              Download CSV
            </a>
          </>
        }
      />
      <ErrorNotice error={costs.error} />
      {costs.data ? (
        <CostsReport
          data={costs.data}
          stale={costs.isPlaceholderData}
          botOf={botOf}
          nameOf={nameOf}
        />
      ) : costs.isPending ? (
        <Loading what="costs" />
      ) : null}
    </div>
  );
}

function CostsReport(props: {
  data: CostsData & { period: number };
  stale: boolean;
  botOf: BotOf;
  nameOf: NameOf;
}) {
  const { data, botOf, nameOf } = props;
  const perDay = new Map<string, number>();
  let total = 0;
  let unpriced = 0;
  for (const d of data.days) {
    const ai = d.conversationMicroUsd + d.contentMicroUsd;
    perDay.set(d.day, (perDay.get(d.day) ?? 0) + ai);
    total += ai;
    unpriced += d.unpricedCalls;
  }
  // The period ends today in the account's time zone (or on its newest day, if clocks differ).
  const to = data.days.reduce((last, d) => (d.day > last ? d.day : last), todayIn(data.timezone));
  const from = addDays(to, -(data.period - 1));
  const points: Point[] = daysFrom(from, to).map((day) => {
    const value = perDay.get(day) ?? 0;
    return { label: dayLabel(day), short: dayShort(day), value, display: usd(value) };
  });
  return (
    <div
      className={`stack settings-results${props.stale ? ' is-stale' : ''}`}
      aria-busy={props.stale || undefined}
    >
      <div className="settings-costs-top">
        <DayChartCard
          title="AI cost by day"
          aside={`${usd(total)} in total`}
          chartTitle={`AI cost per day in US dollars, ${dayLabel(from)} to ${dayLabel(to)}`}
          points={points}
          tick={(value) => usd(value)}
          footer={`Days end at midnight ${data.timezone}.${
            unpriced
              ? ` ${plural(unpriced, 'call')} to models without a price: their cost is unknown, not zero.`
              : ''
          }`}
          empty={
            data.days.length === 0 ? (
              <Empty icon={Wallet}>No AI calls in this period.</Empty>
            ) : undefined
          }
        >
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th>Bot</th>
                <th className="num">Conversations</th>
                <th className="num">Reading content</th>
                <th className="num">Replies</th>
              </tr>
            </thead>
            <tbody>
              {data.days.map((d) => (
                <tr key={`${d.day}-${d.botId ?? 'none'}`}>
                  <td className="settings-nowrap">{dayLabel(d.day)}</td>
                  <td>{nameOf(d.botId)}</td>
                  <td className="num">{usd(d.conversationMicroUsd)}</td>
                  <td className="num">{usd(d.contentMicroUsd)}</td>
                  <td className="num">
                    {d.replies}
                    {d.unpricedCalls ? (
                      <span className="muted small"> · {d.unpricedCalls} unpriced</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </DayChartCard>
        <Budgets budgets={data.budgets} timezone={data.timezone} />
      </div>

      <section className="card" data-testid="costs-by-app">
        <h2>By app</h2>
        {data.byApp.length === 0 ? (
          <Empty icon={Wallet}>Nothing in this period.</Empty>
        ) : (
          <div className="table-wrap settings-table-mid">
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
                    <td>
                      <AppLabel
                        type={a.channelType}
                        name={APP_NAMES[a.channelType] ?? a.channelType}
                      />
                    </td>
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
          </div>
        )}
        <p className="settings-card-note" data-testid="wa-rates">
          {data.waRates.length === 0
            ? "WhatsApp's rupee prices aren't set on this server yet: charged messages are counted, not priced. An operator copies them from Meta's INR rate card (pnpm replyo admin:wa-rate)."
            : `WhatsApp prices in use: ${data.waRates.map((r) => `${r.category} ${rupees(r.inrPerMessage)} since ${r.effectiveFrom}`).join(', ')} (${data.waRates[0]!.source}).`}
        </p>
      </section>
      <CostliestChats days={data.period} botOf={botOf} nameOf={nameOf} />
    </div>
  );
}

const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', admin: 'Admin', agent: 'Agent' };
const AS_ROLE: Record<Role, string> = { owner: 'an owner', admin: 'an admin', agent: 'an agent' };
const ROLE_HELP: Record<Role, string> = {
  owner:
    'Everything, including the plan, connecting Telegram and WhatsApp, deleting bots and managing other owners.',
  admin:
    'Bots, content, the inbox, leads, insights, costs, settings and the team (not owners). Not connecting Telegram or WhatsApp, deleting bots or changing the plan.',
  agent: 'Works the inbox: reads conversations, takes chats and replies to customers.',
};
/**
 * Making someone an owner, or an admin from anything less, gives them the run of the team:
 * the server asks "confirm it's you" first (D-107). Stepping down asks nothing.
 */
const grants = (from: Role | null, to: Role) =>
  to === 'owner' || (to === 'admin' && (from === null || from === 'agent'));
const needsConfirm = (err: unknown) => err instanceof ApiError && err.code === 'confirm_needed';

type MemberAction =
  | { kind: 'remove'; member: Member; self: boolean }
  | { kind: 'role'; member: Member; to: Role; self: boolean };

/** The team: who is in the account, as what, and invitations (ARCHITECTURE §11). */
export function Team() {
  const { data: me } = useMe();
  const can = useCan();
  const queryClient = useQueryClient();
  const team = useQuery({ queryKey: ['team'], queryFn: () => get<TeamData>('/api/team') });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('agent');
  const [inviteConfirm, setInviteConfirm] = useState<ConfirmValue>(emptyConfirm);
  // The server asked for "confirm it's you" where this page didn't expect it: ask from now on.
  const [inviteAsks, setInviteAsks] = useState(false);
  // Removing someone and changing a role that matters ask first, in one dialog.
  const [action, setAction] = useState<MemberAction | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [roleConfirm, setRoleConfirm] = useState<ConfirmValue>(emptyConfirm);
  const [roleAsks, setRoleAsks] = useState(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['team'] });
  const inviteNeedsConfirm = grants(null, role) || inviteAsks;
  const invite = useMutation({
    mutationFn: () =>
      post('/api/team/invitations', {
        email,
        role,
        ...(inviteNeedsConfirm ? { confirm: confirmBody(inviteConfirm) } : {}),
      }),
    onSuccess: () => {
      setEmail('');
      setInviteConfirm(emptyConfirm);
      setInviteAsks(false);
      refresh();
    },
    onError: (err) => {
      if (needsConfirm(err)) setInviteAsks(true);
    },
  });
  const changeRole = useMutation({
    mutationFn: (input: { userId: string; role: Role; confirm?: ConfirmValue }) =>
      patch(`/api/team/members/${input.userId}`, {
        role: input.role,
        ...(input.confirm ? { confirm: confirmBody(input.confirm) } : {}),
      }),
    onSuccess: (_result, input) => {
      setDialogOpen(false);
      setRoleConfirm(emptyConfirm);
      // Your own role decides what this browser may do: ask the server again.
      if (input.userId === me?.user.id) void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
    onError: (err, input) => {
      // The server wants "confirm it's you" for this change: ask for it, then try again.
      const member = team.data?.members.find((m) => m.userId === input.userId);
      if (!needsConfirm(err) || input.confirm || !member) return;
      setAction({ kind: 'role', member, to: input.role, self: member.userId === me?.user.id });
      setRoleAsks(true);
      setDialogOpen(true);
    },
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (userId: string) => del(`/api/team/members/${userId}`),
    onSuccess: () => {
      setDialogOpen(false);
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/api/team/invitations/${id}`),
    onSuccess: refresh,
  });
  const ask = (next: MemberAction) => {
    changeRole.reset();
    remove.reset();
    setRoleConfirm(emptyConfirm);
    setRoleAsks(false);
    setAction(next);
    setDialogOpen(true);
  };
  const isOwner = me?.account?.role === 'owner';
  const roles: Role[] = isOwner ? ['owner', 'admin', 'agent'] : ['admin', 'agent'];
  const header = (
    <PageHeader
      title="Team"
      description="Who works in this account, and what each person can do."
    />
  );

  if (team.isPending) {
    return (
      <div className="stack settings-page is-wide">
        {header}
        <Loading what="the team" />
      </div>
    );
  }
  if (team.error) {
    return (
      <div className="stack settings-page is-wide">
        {header}
        <ErrorNotice error={team.error} />
      </div>
    );
  }

  const pickRole = (m: Member, to: Role) => {
    if (to === m.role) return;
    const self = m.userId === me?.user.id;
    // Giving someone the run of the team, stepping an owner down or changing your own role
    // asks first: one arrow key on a focused menu would otherwise do it.
    if (grants(m.role, to) || m.role === 'owner' || self) {
      ask({ kind: 'role', member: m, to, self });
    } else {
      changeRole.reset();
      changeRole.mutate({ userId: m.userId, role: to });
    }
  };
  const cancelDialog = () => {
    setDialogOpen(false);
    setRoleConfirm(emptyConfirm);
    changeRole.reset();
    remove.reset();
  };

  let dialog: {
    title: string;
    confirmLabel: string;
    danger: boolean;
    body: ReactNode;
    run: () => void;
  } = { title: '', confirmLabel: 'OK', danger: false, body: null, run: () => undefined };
  if (action?.kind === 'remove') {
    const { member, self } = action;
    dialog = {
      title: self ? 'Leave this account?' : `Remove ${member.name}?`,
      confirmLabel: self ? 'Leave' : 'Remove',
      danger: true,
      body: (
        <p>
          {self
            ? "You're signed out of this account at once. Only someone who manages the team can invite you back."
            : 'They are signed out of this account at once.'}
        </p>
      ),
      run: () => remove.mutate(member.userId),
    };
  } else if (action?.kind === 'role') {
    const { member, to, self } = action;
    const grant = grants(member.role, to);
    const withConfirm = grant || roleAsks;
    // Giving more: what the role can do says it all. Taking away: say what happens first.
    let why: string | null = null;
    if (self) {
      why = "This changes what you can do here at once, and you can't change it back yourself.";
    } else if (!grant) {
      why =
        member.role === 'owner'
          ? `${member.name} stops being an owner at once.`
          : `${member.name} becomes ${AS_ROLE[to]} at once.`;
    }
    dialog = {
      title: self ? `Make yourself ${AS_ROLE[to]}?` : `Make ${member.name} ${AS_ROLE[to]}?`,
      confirmLabel: self ? 'Change my role' : `Make ${AS_ROLE[to]}`,
      danger: !grant,
      body: (
        <>
          {why ? <p>{why}</p> : null}
          <p className={why ? 'muted' : undefined}>
            {ROLE_LABEL[to]}: {ROLE_HELP[to]}
          </p>
          {withConfirm ? <ConfirmFields value={roleConfirm} onChange={setRoleConfirm} /> : null}
        </>
      ),
      run: () =>
        changeRole.mutate({
          userId: member.userId,
          role: to,
          ...(withConfirm ? { confirm: roleConfirm } : {}),
        }),
    };
  }

  const members = team.data.members;
  const invitations = team.data.invitations;
  return (
    <div className="stack settings-page is-wide">
      {header}
      <section className="card">
        <div className="settings-card-head">
          <h2>People</h2>
          <span className="settings-card-aside">{plural(members.length, 'person', 'people')}</span>
        </div>
        <ErrorNotice error={dialogOpen ? null : changeRole.error} />
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Role</th>
                <th>Joined</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => {
                const editable = can('team:manage') && (isOwner || m.role !== 'owner');
                const self = m.userId === me?.user.id;
                return (
                  <tr key={m.userId}>
                    <td>
                      <div className="settings-person">
                        <span className="settings-avatar" aria-hidden="true">
                          {initials(m.name)}
                        </span>
                        <div className="settings-person-text">
                          <span className="settings-person-name">
                            {m.name}
                            {self ? <Badge>You</Badge> : null}
                          </span>
                          <span className="settings-person-email">{m.email}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      {editable ? (
                        <select
                          className="settings-role-select"
                          aria-label={`Role of ${m.name}`}
                          value={m.role}
                          disabled={changeRole.isPending}
                          onChange={(e) => pickRole(m, e.target.value as Role)}
                        >
                          {roles.map((r) => (
                            <option key={r} value={r}>
                              {ROLE_LABEL[r]}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Badge tone={m.role === 'owner' ? 'accent' : ''}>
                          {ROLE_LABEL[m.role]}
                        </Badge>
                      )}
                    </td>
                    <td className="settings-nowrap muted">{shortDate(m.since)}</td>
                    <td className="settings-row-actions">
                      {editable ? (
                        <button
                          type="button"
                          className="secondary danger small"
                          aria-label={self ? 'Leave this account' : `Remove ${m.name}`}
                          onClick={() => ask({ kind: 'remove', member: m, self })}
                        >
                          {self ? 'Leave' : 'Remove'}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {can('team:manage') ? (
        <section className="card settings-panel">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              invite.mutate();
            }}
          >
            <div className="settings-panel-body">
              <SectionHead
                icon={UserRoundPlus}
                title="Invite someone"
                description="They get an email with a link to join this account."
              />
              <ErrorNotice error={invite.error} />
              {invite.isSuccess ? (
                <div className="notice ok settings-notice" role="status">
                  <CircleCheck aria-hidden="true" />
                  <span>Invitation sent. The link works for 7 days, once.</span>
                </div>
              ) : null}
              <div className="settings-fields is-2">
                <Field label="Email">
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </Field>
                <Field label="Role" hint={ROLE_HELP[role]}>
                  <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                    {roles.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {inviteNeedsConfirm ? (
                <ConfirmFields value={inviteConfirm} onChange={setInviteConfirm} />
              ) : null}
            </div>
            <div className="settings-panel-foot">
              <button type="submit" disabled={invite.isPending}>
                <Send aria-hidden="true" />
                Send invitation
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {can('team:manage') && invitations.length > 0 ? (
        <section className="card">
          <div className="settings-card-head">
            <h2>Waiting to join</h2>
            <span className="settings-card-aside">{plural(invitations.length, 'invitation')}</span>
          </div>
          <ErrorNotice error={revoke.error} />
          <ul className="settings-people">
            {invitations.map((i) => (
              <li key={i.id}>
                <span className="settings-avatar is-muted" aria-hidden="true">
                  <Mail />
                </span>
                <div className="settings-person-text">
                  <span className="settings-person-name">{i.email}</span>
                  <span className="settings-person-email">
                    Invited as {AS_ROLE[i.role]} · the link works until {when(i.expiresAt)}
                  </span>
                </div>
                <button
                  type="button"
                  className="secondary small"
                  aria-label={`Cancel the invitation for ${i.email}`}
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(i.id)}
                >
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ConfirmDialog
        open={dialogOpen}
        title={dialog.title}
        confirmLabel={dialog.confirmLabel}
        danger={dialog.danger}
        busy={action?.kind === 'remove' ? remove.isPending : changeRole.isPending}
        error={action?.kind === 'remove' ? remove.error : changeRole.error}
        onCancel={cancelDialog}
        onConfirm={dialog.run}
      >
        {dialog.body}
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
  const header = (
    <PageHeader title="Account" description="This account's settings, and how you sign in." />
  );
  if (!form) {
    return (
      <div className="settings-page">
        {header}
        {settings.error ? <ErrorNotice error={settings.error} /> : <Loading />}
      </div>
    );
  }
  const editable = can('account:manage');
  const owner = me?.account?.role === 'owner';
  return (
    <div className="settings-page">
      {header}

      <div className="settings-group">
        <p className="settings-group-label">This account</p>
        <form
          className="card settings-panel"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(form);
          }}
        >
          <div className="settings-panel-body">
            <SectionHead
              icon={Building}
              title="Settings"
              description="Its name, the time zone its days follow, and how long chats are kept."
            />
            <ErrorNotice error={save.error} />
            <fieldset disabled={!editable} className="settings-fieldset">
              <div className="settings-fields">
                <Field label="Account name">
                  <input
                    type="text"
                    required
                    maxLength={200}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </Field>
                <div className="settings-fields is-2">
                  <Field
                    label="Time zone"
                    hint="Days end at midnight here: costs and the daily budget follow it."
                  >
                    <select
                      value={form.timezone}
                      onChange={(e) => setForm({ ...form, timezone: e.target.value })}
                    >
                      {/* The account's own zone is always listed: browsers name some zones
                          differently (Chrome says Asia/Calcutta for Asia/Kolkata), and a missing
                          value would show the first zone and save it without anyone choosing it. */}
                      {(ZONES.includes(form.timezone) ? ZONES : [form.timezone, ...ZONES]).map(
                        (z) => (
                          <option key={z} value={z}>
                            {z}
                          </option>
                        ),
                      )}
                    </select>
                  </Field>
                  <Field
                    label="Keep chats for"
                    hint="Older chats are deleted every night. People are told this in the first message."
                  >
                    <select
                      value={form.retentionMonths}
                      onChange={(e) =>
                        setForm({ ...form, retentionMonths: Number(e.target.value) })
                      }
                    >
                      {[3, 6, 12, 24].map((m) => (
                        <option key={m} value={m}>
                          {m} months
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
              </div>
            </fieldset>
          </div>
          <div className="settings-panel-foot">
            {!editable ? (
              <span className="settings-foot-note">Only owners and admins can change these.</span>
            ) : save.isSuccess ? (
              <span className="settings-saved" role="status">
                <CircleCheck aria-hidden="true" />
                Saved.
              </span>
            ) : null}
            {editable ? (
              <button type="submit" disabled={save.isPending}>
                Save
              </button>
            ) : null}
          </div>
        </form>
        {owner ? <ExportCard /> : null}
      </div>

      <div className="settings-group">
        <p className="settings-group-label">
          Your sign-in {me ? <span>{me.user.email}</span> : null}
        </p>
        <form
          className="card settings-panel"
          onSubmit={(e) => {
            e.preventDefault();
            change.mutate();
          }}
        >
          <div className="settings-panel-body">
            <SectionHead
              icon={KeyRound}
              title="Your password"
              description="Changing it signs you out everywhere else."
            />
            <ErrorNotice error={change.error} />
            {change.isSuccess ? (
              <div className="notice ok settings-notice" role="status">
                <CircleCheck aria-hidden="true" />
                <span>Password changed. Other sessions were signed out.</span>
              </div>
            ) : null}
            <div className="settings-fields is-2">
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
            </div>
          </div>
          <div className="settings-panel-foot">
            <button type="submit" disabled={change.isPending}>
              Change password
            </button>
          </div>
        </form>
        <TwoStepCard />
      </div>

      {owner ? (
        <div className="settings-group">
          <p className="settings-group-label is-danger">Danger zone</p>
          <CloseAccountCard />
        </div>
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
  return (
    <div className="stack">
      <PageHeader
        title="Audit log"
        description="Every change in this account, newest first. Nobody can edit or delete it."
      />
      <ErrorNotice error={audit.error} />
      {audit.isPending ? <Loading what="the audit log" /> : null}
      {audit.data ? (
        <section className="card settings-table-card">
          {audit.data.entries.length === 0 ? (
            <Empty icon={ScrollText}>Nothing yet.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="settings-audit">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Who</th>
                    <th>What</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.data.entries.map((e) => {
                    const details = Object.entries(e.details)
                      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
                      .join(' · ');
                    return (
                      <tr key={e.id}>
                        <td className="settings-audit-when">
                          <time dateTime={e.at}>{when(e.at)}</time>
                        </td>
                        <td>
                          <span className="settings-person">
                            {e.actor ? (
                              <span className="settings-avatar is-small" aria-hidden="true">
                                {initials(e.actor.name)}
                              </span>
                            ) : (
                              <span
                                className="settings-avatar is-small is-muted"
                                aria-hidden="true"
                              >
                                <Sparkles />
                              </span>
                            )}
                            <span>{e.actor?.name ?? 'Replyo'}</span>
                          </span>
                        </td>
                        <td>
                          {actionWords(e.action)}
                          {details ? (
                            <span className="settings-audit-details">{details}</span>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
