import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { get, post } from '../api';
import { useCan, useMe } from '../session';
import { ErrorNotice, Loading } from '../ui';
import { ConfirmFields, confirmBody, emptyConfirm } from './two-step';

/**
 * Plans and billing (Phase 6, D-110, D-111): Razorpay in test mode, with demo prices. Paying
 * happens on Razorpay's own page; this page shows what Razorpay has confirmed, and asks it
 * again on "Check again". Owners choose, switch and cancel; admins can look.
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

/** One sentence on where the account stands. */
function standing(b: Billing): { text: string; tone: '' | 'ok' | 'warn' | 'error' } {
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
        text: `Free trial: ${daysLeft(b.trialEndsAt)} days left (until ${date(b.trialEndsAt)}).`,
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

function Meter(props: { label: string; used: number; max: number }) {
  const share = props.max > 0 ? Math.min(1, props.used / props.max) : 1;
  return (
    <div className="stack" style={{ gap: '0.25rem' }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span>{props.label}</span>
        <span className="muted small">
          {props.used.toLocaleString('en-IN')} of {props.max.toLocaleString('en-IN')}
        </span>
      </div>
      <div className="meter" aria-hidden="true">
        <div style={{ width: `${Math.round(share * 100)}%` }} />
      </div>
    </div>
  );
}

export function BillingPage() {
  const can = useCan();
  const queryClient = useQueryClient();
  const billing = useQuery({ queryKey: ['billing'], queryFn: () => get<Billing>('/api/billing') });
  const [confirming, setConfirming] = useState<
    { kind: 'change'; planId: string } | { kind: 'cancel' } | null
  >(null);
  const [confirm, setConfirm] = useState(emptyConfirm);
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

  if (billing.isPending) return <Loading what="billing" />;
  if (billing.error) return <ErrorNotice error={billing.error} />;
  const b = billing.data;
  const owner = can('account:own');
  const now = standing(b);
  const subscribed =
    b.subscription &&
    ['authenticated', 'active', 'pending', 'halted'].includes(b.subscription.status);
  const waiting = b.subscription?.status === 'created';

  return (
    <div className="stack" style={{ maxWidth: 860 }}>
      <h1>Billing</h1>
      <p className="muted small" style={{ margin: 0 }}>
        Demo prices, in Razorpay's test mode: no real money moves. Use Razorpay's test cards.
      </p>
      {!b.ready ? (
        <div className="notice warn">
          Billing isn't set up on this server: accounts get the free trial only.
        </div>
      ) : null}

      <section className="card stack" data-testid="billing-standing">
        <h2 style={{ margin: 0 }}>{b.lapsed ? 'No plan' : b.plan.name}</h2>
        <div className={`notice ${now.tone}`} style={{ margin: 0 }}>
          {now.text}
        </div>
        <Meter label="Bots" used={b.usage.bots} max={b.limits.bots} />
        <Meter label="AI replies this month" used={b.usage.aiReplies} max={b.limits.aiReplies} />
        <Meter label="People, counting invitations" used={b.usage.members} max={b.limits.members} />
        {waiting ? (
          <div className="notice" role="status">
            Waiting for Razorpay to confirm your payment. It usually takes a few seconds.
            <div className="row" style={{ marginTop: '0.5rem' }}>
              {b.subscription?.payUrl && owner ? (
                <a className="button secondary" href={b.subscription.payUrl}>
                  Go back to the payment page
                </a>
              ) : null}
              {owner ? (
                <button type="button" disabled={sync.isPending} onClick={() => sync.mutate()}>
                  Check again
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        <ErrorNotice error={sync.error} />
      </section>

      <section className="stack">
        <h2 style={{ margin: 0 }}>Plans</h2>
        <ErrorNotice error={checkout.error} />
        <div className="grid-2">
          {b.plans.map((p) => {
            const current = subscribed && b.subscription?.planId === p.id;
            return (
              <div key={p.id} className="card stack" data-testid={`plan-${p.id}`}>
                <h3 style={{ margin: 0 }}>{p.name}</h3>
                <p style={{ margin: 0 }}>
                  <strong>{rupees(p.pricePaise)}</strong> a month{' '}
                  <span className="muted small">(demo price)</span>
                </p>
                <ul className="small" style={{ margin: 0, paddingLeft: '1.1rem' }}>
                  <li>{p.limits.bots} bots</li>
                  <li>{p.limits.aiReplies.toLocaleString('en-IN')} AI replies a month</li>
                  <li>{p.limits.members} people on the team</li>
                </ul>
                {!owner ? null : current ? (
                  <span className="badge ok">Your plan</span>
                ) : subscribed ? (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setConfirming({ kind: 'change', planId: p.id })}
                  >
                    Switch to {p.name}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!b.ready || checkout.isPending}
                    onClick={() => checkout.mutate(p.id)}
                  >
                    Choose {p.name}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {owner && subscribed && b.state !== 'cancelled' && !confirming ? (
        <div className="row">
          <button
            type="button"
            className="secondary"
            onClick={() => setConfirming({ kind: 'cancel' })}
          >
            Cancel the plan
          </button>
        </div>
      ) : null}

      {confirming ? (
        <form
          className="card stack"
          onSubmit={(e) => {
            e.preventDefault();
            act.mutate();
          }}
        >
          <h2 style={{ margin: 0 }}>
            {confirming.kind === 'cancel'
              ? 'Cancel the plan'
              : `Switch to ${b.plans.find((p) => p.id === confirming.planId)?.name ?? ''}`}
          </h2>
          <p className="muted small" style={{ margin: 0 }}>
            {confirming.kind === 'cancel'
              ? "It keeps working until the end of the month you've paid for; then the bots stop."
              : 'From now on; Razorpay works out the difference for this month.'}
          </p>
          <ErrorNotice error={act.error} />
          <ConfirmFields value={confirm} onChange={setConfirm} />
          <div className="row">
            <button
              type="submit"
              className={confirming.kind === 'cancel' ? 'danger' : ''}
              disabled={act.isPending}
            >
              {confirming.kind === 'cancel' ? 'Cancel the plan' : 'Switch plans'}
            </button>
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
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** On every page, for the team: a trial running out, a failed payment, no plan. */
export function BillingBanner() {
  const { data: me } = useMe();
  const can = useCan();
  const b = me?.account?.billing;
  if (!b || !can('account:manage')) return null;
  let text: string | null = null;
  let tone = 'warn';
  if (b.lapsed === 'trial_ended') {
    text = "Your free trial has ended: the bots don't answer until a plan is chosen.";
    tone = 'error';
  } else if (b.lapsed) {
    text = "There's no paid plan right now: the bots don't answer.";
    tone = 'error';
  } else if (b.state === 'trialing' && daysLeft(b.trialEndsAt) <= 3) {
    text = `The free trial ends in ${daysLeft(b.trialEndsAt)} days.`;
  } else if (b.state === 'past_due') {
    text = 'A payment failed. Razorpay will try again.';
  } else if (b.state === 'halted') {
    text = `A payment failed for good: the bots stop on ${date(b.graceUntil)} unless it's paid.`;
    tone = 'error';
  }
  if (!text) return null;
  return (
    <div className={`notice ${tone} row`} role="note" data-testid="billing-banner">
      <span>{text}</span>
      <span className="spacer" />
      <Link to="/billing">Billing</Link>
    </div>
  );
}
