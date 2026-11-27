import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRightLeft,
  Bot,
  Check,
  CircleCheck,
  CircleExclamationPoint,
  CircleSlash,
  Clock,
  CreditCard,
  ExternalLink,
  Info,
  MessageCircle,
  RefreshCw,
  TriangleExclamationPoint,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { get, post } from '../api';
import { useCan, useMe } from '../session';
import { Badge, ErrorNotice, Loading, PageHeader } from '../ui';
import { ConfirmFields, SectionHead, confirmBody, emptyConfirm } from './two-step';

/**
 * Plans and billing (Phase 6, D-110, D-111): Razorpay in test mode, with demo prices. Paying
 * happens on Razorpay's own page; this page shows what Razorpay has confirmed, and asks it
 * again on "Check again" (and by itself for a little while after paying). Owners choose,
 * switch and cancel, or pay again after a payment failed for good; admins can look.
 */

interface Limits {
  bots: number;
  aiReplies: number;
  members: number;
}

interface Billing {
  ready: boolean;
  state: 'trialing' | 'active' | 'past_due' | 'halted' | 'cancelled' | 'lapsed' | 'comp';
  lapsed: 'trial_ended' | 'payment_failed' | 'cancelled' | 'lapsed' | null;
  plan: { id: string; name: string; pricePaise: number };
  trialEndsAt: string;
  paidUntil: string | null;
  graceUntil: string | null;
  limits: Limits;
  usage: Limits;
  subscription: {
    planId: string;
    status: string;
    currentEnd: string | null;
    cancelsAtCycleEnd: boolean;
    payUrl: string | null;
  } | null;
  plans: { id: string; name: string; pricePaise: number; limits: Limits }[];
}

const date = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : '';
const daysLeft = (iso: string) =>
  Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;
const dayWords = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

type Tone = '' | 'ok' | 'warn' | 'error';

/** One sentence on where the account stands. */
function standing(b: Billing): { text: string; tone: Tone } {
  if (b.lapsed === 'trial_ended') {
    return {
      text: "Your free trial has ended: the bots don't answer until you choose a plan.",
      tone: 'error',
    };
  }
  if (b.lapsed) {
    return {
      text: "There's no paid plan right now: the bots don't answer until you choose one.",
      tone: 'error',
    };
  }
  switch (b.state) {
    case 'trialing':
      return {
        text: `Free trial: ${dayWords(daysLeft(b.trialEndsAt))} left (until ${date(b.trialEndsAt)}).`,
        tone: '',
      };
    case 'active':
      return {
        text: `${b.plan.name}, paid until ${date(b.paidUntil)}. It renews by itself.`,
        tone: 'ok',
      };
    case 'past_due':
      return {
        text: 'A payment failed. Razorpay will try again over the next few days.',
        tone: 'warn',
      };
    case 'halted':
      return {
        text: `A payment failed for good. Everything works until ${date(b.graceUntil)}; then the bots stop unless you pay.`,
        tone: 'error',
      };
    case 'cancelled':
      return {
        text: `${b.plan.name}, cancelled: everything works until ${date(b.paidUntil)}.`,
        tone: 'warn',
      };
    case 'comp':
      return { text: `${b.plan.name}, given by Replyo: never billed.`, tone: 'ok' };
    default:
      return { text: b.plan.name, tone: '' };
  }
}

/** The short label beside the plan's name. */
function stateBadge(b: Billing): { text: string; tone: string } {
  if (b.lapsed) return { text: 'No plan', tone: 'bad' };
  switch (b.state) {
    case 'trialing':
      return { text: 'Free trial', tone: 'accent' };
    case 'active':
      return { text: 'Active', tone: 'ok' };
    case 'past_due':
      return { text: 'Payment failed', tone: 'warn' };
    case 'halted':
      return { text: 'Payment failed', tone: 'bad' };
    case 'cancelled':
      return { text: 'Cancelled', tone: 'warn' };
    case 'comp':
      return { text: 'Given by Replyo', tone: 'ok' };
    default:
      return { text: 'No plan', tone: 'bad' };
  }
}

const TONE_ICON: Record<Tone, LucideIcon> = {
  '': Info,
  ok: CircleCheck,
  warn: TriangleExclamationPoint,
  error: CircleExclamationPoint,
};

/** How much of a limit is in use: amber near it, red at it. */
function UsageMeter(props: { icon: LucideIcon; label: string; used: number; max: number }) {
  const share = props.max > 0 ? Math.min(1, props.used / props.max) : 1;
  const tone = share >= 1 ? ' is-bad' : share >= 0.8 ? ' is-warn' : '';
  const Icon = props.icon;
  return (
    <div>
      <div className="settings-usage-line">
        <span className="settings-usage-label">
          <Icon aria-hidden="true" />
          {props.label}
        </span>
        <span className="settings-usage-figure">
          {props.used.toLocaleString('en-IN')}{' '}
          <span className="muted">of {props.max.toLocaleString('en-IN')}</span>
        </span>
      </div>
      <div className={`settings-meter${tone}`} aria-hidden="true">
        <span style={{ width: `${Math.round(share * 100)}%` }} />
      </div>
    </div>
  );
}

/** After paying, Razorpay usually confirms within seconds: ask again by itself, this often. */
const AUTO_CHECKS_MS = [1_500, 2_500, 4_000, 6_000, 10_000];

type Confirming = { kind: 'change'; planId: string } | { kind: 'cancel' } | null;

export function BillingPage() {
  const can = useCan();
  const queryClient = useQueryClient();
  const billing = useQuery({ queryKey: ['billing'], queryFn: () => get<Billing>('/api/billing') });
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [confirm, setConfirm] = useState(emptyConfirm);
  const [checks, setChecks] = useState(0);
  const confirmRef = useRef<HTMLFormElement>(null);
  const refresh = (next: Billing) => {
    queryClient.setQueryData(['billing'], next);
    void queryClient.invalidateQueries({ queryKey: ['me'] });
  };
  const checkout = useMutation({
    mutationFn: (planId: string) => post<{ url: string }>('/api/billing/checkout', { planId }),
    // Razorpay's own page: Replyo never sees the card.
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const sync = useMutation({
    mutationFn: () => post<Billing>('/api/billing/sync'),
    onSuccess: refresh,
  });
  const act = useMutation({
    mutationFn: () =>
      confirming?.kind === 'change'
        ? post<Billing>('/api/billing/change', {
            planId: confirming.planId,
            confirm: confirmBody(confirm),
          })
        : post<Billing>('/api/billing/cancel', { confirm: confirmBody(confirm) }),
    onSuccess: (next) => {
      refresh(next);
      setConfirming(null);
      setConfirm(emptyConfirm);
    },
  });
  const owner = can('account:own');
  const waiting = billing.data?.subscription?.status === 'created';

  // The confirm form opens below what was clicked: bring it into view, ready to type in.
  useEffect(() => {
    const form = confirmRef.current;
    if (!confirming || !form) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    form.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
    form.querySelector('input')?.focus({ preventScroll: true });
  }, [confirming]);

  // Back from paying: ask again by itself a few times (owners ask Razorpay; others re-read
  // what Replyo knows), then leave it to the "Check again" button.
  const autoChecking = waiting && checks < AUTO_CHECKS_MS.length && !sync.isError;
  const { mutate: syncNow, isPending: syncing } = sync;
  const { refetch } = billing;
  useEffect(() => {
    if (!autoChecking || syncing) return;
    const timer = window.setTimeout(() => {
      setChecks((n) => n + 1);
      if (owner) syncNow();
      else void refetch();
    }, AUTO_CHECKS_MS[checks]);
    return () => window.clearTimeout(timer);
  }, [autoChecking, syncing, checks, owner, syncNow, refetch]);

  const header = (
    <PageHeader
      title="Billing"
      description="Your plan, what this account uses of it, and paying for it."
    />
  );
  if (billing.isPending) {
    return (
      <div className="stack settings-page is-wide">
        {header}
        <Loading what="billing" />
      </div>
    );
  }
  if (billing.error) {
    return (
      <div className="stack settings-page is-wide">
        {header}
        <ErrorNotice error={billing.error} />
      </div>
    );
  }
  const b = billing.data;
  const now = standing(b);
  const badge = stateBadge(b);
  const NowIcon = TONE_ICON[now.tone];
  const status = b.subscription?.status;
  // Razorpay may still charge it: switch plans or cancel, never pay twice.
  const subscribed = status === 'authenticated' || status === 'active' || status === 'pending';
  // A payment failed for good (or the plan is paused): pay again, choose another, or cancel.
  const failed = status === 'halted' || status === 'paused' || b.state === 'halted';
  const currentPlanId = subscribed || failed ? (b.subscription?.planId ?? b.plan.id) : null;
  const canCancel =
    owner && (subscribed || status === 'halted') && b.state !== 'cancelled' && !confirming;
  const open = (next: NonNullable<Confirming>) => {
    act.reset();
    setConfirm(emptyConfirm);
    setConfirming(next);
  };
  const changingTo = b.plans.find(
    (p) => confirming?.kind === 'change' && p.id === confirming.planId,
  );

  const confirmForm = confirming ? (
    <form
      ref={confirmRef}
      className={`card settings-panel${confirming.kind === 'cancel' ? ' is-danger' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        act.mutate();
      }}
    >
      <div className="settings-panel-body">
        <SectionHead
          icon={confirming.kind === 'cancel' ? CircleSlash : ArrowRightLeft}
          tone={confirming.kind === 'cancel' ? 'danger' : undefined}
          title={
            confirming.kind === 'cancel' ? 'Cancel the plan' : `Switch to ${changingTo?.name ?? ''}`
          }
          description={
            confirming.kind === 'cancel'
              ? status === 'halted'
                ? 'It ends now: nothing more is charged, and the bots stop when the grace period ends.'
                : "It keeps working until the end of the month you've paid for; then the bots stop."
              : 'From now on; Razorpay works out the difference for this month.'
          }
        />
        <ErrorNotice error={act.error} />
        <ConfirmFields value={confirm} onChange={setConfirm} />
      </div>
      <div className="settings-panel-foot">
        <div className="settings-foot-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setConfirming(null);
              setConfirm(emptyConfirm);
            }}
          >
            Back
          </button>
          <button
            type="submit"
            className={confirming.kind === 'cancel' ? 'danger' : ''}
            disabled={act.isPending}
          >
            {confirming.kind === 'cancel' ? 'Cancel the plan' : 'Switch plans'}
          </button>
        </div>
      </div>
    </form>
  ) : null;

  return (
    <div className="stack settings-page is-wide">
      {header}
      {!b.ready ? (
        <div className="notice warn">
          Billing isn't set up on this server: accounts get the free trial only.
        </div>
      ) : null}

      <section className="card settings-panel" data-testid="billing-standing">
        <div className="settings-panel-body">
          <SectionHead
            icon={CreditCard}
            title={b.lapsed ? 'No plan' : b.plan.name}
            description="The plan this account is on, and how much of it is in use."
            aside={<Badge tone={badge.tone}>{badge.text}</Badge>}
          />
          <div className={`notice ${now.tone} settings-notice`}>
            <NowIcon aria-hidden="true" />
            <span>{now.text}</span>
          </div>
          <div className="settings-usage">
            <UsageMeter icon={Bot} label="Bots" used={b.usage.bots} max={b.limits.bots} />
            <UsageMeter
              icon={MessageCircle}
              label="AI replies this month"
              used={b.usage.aiReplies}
              max={b.limits.aiReplies}
            />
            <UsageMeter
              icon={Users}
              label="People, counting invitations"
              used={b.usage.members}
              max={b.limits.members}
            />
          </div>
          {waiting ? (
            <div className="notice settings-waiting" role="status">
              <div className="settings-waiting-text">
                {autoChecking || sync.isPending ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <Clock aria-hidden="true" />
                )}
                <span>
                  Waiting for Razorpay to confirm your payment. It usually takes a few seconds.
                </span>
              </div>
              <div className="settings-waiting-actions">
                {b.subscription?.payUrl && owner ? (
                  <a className="button secondary small" href={b.subscription.payUrl}>
                    <ExternalLink aria-hidden="true" />
                    Go back to the payment page
                  </a>
                ) : null}
                {owner ? (
                  <button
                    type="button"
                    className="small"
                    disabled={sync.isPending}
                    onClick={() => sync.mutate()}
                  >
                    <RefreshCw aria-hidden="true" />
                    Check again
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <ErrorNotice error={sync.error} />
        </div>
        {canCancel ? (
          <div className="settings-panel-foot">
            <span className="settings-foot-note">
              {status === 'halted'
                ? 'Cancelling ends it now: nothing more is charged.'
                : "Cancelling keeps everything working until the end of the month you've paid for."}
            </span>
            <button
              type="button"
              className="secondary danger small"
              onClick={() => open({ kind: 'cancel' })}
            >
              Cancel the plan
            </button>
          </div>
        ) : null}
      </section>
      {confirming?.kind === 'cancel' ? confirmForm : null}

      <section className="settings-plans-section" aria-labelledby="billing-plans-title">
        <div className="settings-section-title">
          <h2 id="billing-plans-title">Plans</h2>
          <p>
            Demo prices, in Razorpay's test mode: no real money moves. Use Razorpay's test cards.
          </p>
        </div>
        <ErrorNotice error={checkout.error} />
        <div className="settings-plans">
          {b.plans.map((p) => {
            const current = p.id === currentPlanId;
            const pay = (label: ReactNode) => (
              <button
                type="button"
                disabled={!b.ready || checkout.isPending}
                onClick={() => checkout.mutate(p.id)}
              >
                {label}
              </button>
            );
            let action: ReactNode = null;
            if (owner) {
              if (subscribed) {
                action = current ? null : (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => open({ kind: 'change', planId: p.id })}
                  >
                    Switch to {p.name}
                  </button>
                );
              } else if (failed && current) {
                action = pay('Pay again');
              } else {
                action = pay(`Choose ${p.name}`);
              }
            }
            return (
              <div
                key={p.id}
                className={`card settings-plan${current ? ' is-current' : ''}`}
                data-testid={`plan-${p.id}`}
              >
                <div className="settings-plan-head">
                  <h3>{p.name}</h3>
                  {current ? (
                    <Badge tone={failed ? 'warn' : 'ok'}>
                      <Check aria-hidden="true" />
                      Your plan
                    </Badge>
                  ) : null}
                </div>
                <p className="settings-price">
                  <span className="settings-price-amount">{rupees(p.pricePaise)}</span> a month
                </p>
                <p className="settings-plan-note">Demo price</p>
                <ul className="settings-features">
                  <li>
                    <Check aria-hidden="true" />
                    {p.limits.bots} bots
                  </li>
                  <li>
                    <Check aria-hidden="true" />
                    {p.limits.aiReplies.toLocaleString('en-IN')} AI replies a month
                  </li>
                  <li>
                    <Check aria-hidden="true" />
                    {p.limits.members} people on the team
                  </li>
                </ul>
                {action ? <div className="settings-plan-action">{action}</div> : null}
              </div>
            );
          })}
        </div>
        {confirming?.kind === 'change' ? confirmForm : null}
      </section>
    </div>
  );
}

/** On every page but Billing itself, for the team: a trial running out, a failed payment, no plan. */
export function BillingBanner() {
  const { data: me } = useMe();
  const can = useCan();
  const { pathname } = useLocation();
  const b = me?.account?.billing;
  if (!b || !can('account:manage') || pathname === '/billing') return null;
  let text: string | null = null;
  let tone: 'warn' | 'error' = 'warn';
  let action = 'Choose a plan';
  if (b.lapsed === 'trial_ended') {
    text = "Your free trial has ended: the bots don't answer until a plan is chosen.";
    tone = 'error';
  } else if (b.lapsed) {
    text = "There's no paid plan right now: the bots don't answer.";
    tone = 'error';
  } else if (b.state === 'trialing' && daysLeft(b.trialEndsAt) <= 3) {
    const left = daysLeft(b.trialEndsAt);
    text = left === 0 ? 'The free trial ends today.' : `The free trial ends in ${dayWords(left)}.`;
  } else if (b.state === 'past_due') {
    text = 'A payment failed. Razorpay will try again.';
    action = 'See details';
  } else if (b.state === 'halted') {
    text = `A payment failed for good: the bots stop on ${date(b.graceUntil)} unless it's paid.`;
    tone = 'error';
    action = 'Pay again';
  }
  if (!text) return null;
  const Icon =
    tone === 'error' ? CircleExclamationPoint : b.state === 'past_due' ? CreditCard : Clock;
  return (
    <div className={`notice ${tone} settings-banner`} role="note" data-testid="billing-banner">
      <span className="settings-banner-icon" aria-hidden="true">
        <Icon />
      </span>
      <div className="settings-banner-text">
        <span>{text}</span>
      </div>
      <div className="settings-banner-actions">
        <Link className="button small" to="/billing">
          {action}
        </Link>
      </div>
    </div>
  );
}
