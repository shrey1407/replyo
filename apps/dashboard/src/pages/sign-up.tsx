import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Circle,
  CircleCheck,
  Inbox,
  MailCheck,
  MailX,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { ApiError, get, post } from '../api';
import { useMe, useResetSession } from '../session';
import type { Me } from '../types';
import { ErrorNotice, Field } from '../ui';
import '../styles/auth.css';

/**
 * Open sign-up (Phase 6, D-106): name, email and password, then a confirmation link by email.
 * The answer is the same whether or not the address already has an account. After several
 * sign-ups from one address, the server asks for a bot check first (Cloudflare Turnstile).
 */

/**
 * The signed-out pages' frame: the brand over one centred card on a soft background, with
 * small links below it. `inApp` draws just the card, for a page inside the app's own frame.
 */
export function AuthCard(props: {
  title: string;
  icon?: LucideIcon;
  tone?: 'ok' | 'warn' | 'bad';
  lede?: ReactNode;
  footer?: ReactNode;
  inApp?: boolean;
  children?: ReactNode;
}) {
  const Icon = props.icon;
  const card = (
    <>
      <div className="card auth-card">
        <div className="auth-head">
          {Icon ? (
            <span className={`auth-icon${props.tone ? ` ${props.tone}` : ''}`} aria-hidden="true">
              <Icon />
            </span>
          ) : null}
          <h1>{props.title}</h1>
          {props.lede ? <p className="auth-lede">{props.lede}</p> : null}
        </div>
        {props.children}
      </div>
      {props.footer ? <div className="auth-footer">{props.footer}</div> : null}
    </>
  );
  if (props.inApp) return <div className="auth-inset">{card}</div>;
  return (
    <main className="auth">
      <div className="auth-column">
        <p className="brand">Replyo</p>
        {card}
      </div>
    </main>
  );
}

/** "← Back to sign in", under a card. */
export function BackToSignIn() {
  return (
    <p>
      <Link className="auth-back" to="/sign-in">
        <ArrowLeft aria-hidden="true" />
        Back to sign in
      </Link>
    </p>
  );
}

declare global {
  interface Window {
    turnstile?: {
      render(
        element: HTMLElement,
        options: { sitekey: string; callback(token: string): void; 'error-callback'?(): void },
      ): string;
      remove(widgetId: string): void;
    };
  }
}

/** Cloudflare's script, loaded only when the server asks for the check. */
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("The bot check couldn't load."));
    document.head.append(script);
  });
}

/** Cloudflare's "are you a person" check (Turnstile), shown when the server asks for it. */
export function BotCheck(props: { siteKey: string; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const { siteKey, onToken } = props;
  useEffect(() => {
    let widget: string | undefined;
    let cancelled = false;
    loadTurnstile()
      .then(() => {
        if (cancelled || !box.current || !window.turnstile) return;
        widget = window.turnstile.render(box.current, {
          sitekey: siteKey,
          callback: onToken,
          'error-callback': () => setFailed(true),
        });
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      if (widget) window.turnstile?.remove(widget);
    };
  }, [siteKey, onToken]);
  return (
    <div className="field">
      <p className="auth-note start">One quick check that you're a person:</p>
      <div ref={box} />
      {failed ? (
        <div className="notice warn">The check didn't load. Refresh the page and try again.</div>
      ) : null}
    </div>
  );
}

/**
 * What the sign-in pages need before anyone signs in: whether sign-up confirms the address by
 * email (off by default, D-116), and where emails land when Replyo runs on a laptop (Mailpit).
 */
export function useSignInOptions() {
  return useQuery({
    queryKey: ['sign-in-options'],
    queryFn: () => get<{ confirmEmail: boolean; mailbox: string | null }>('/api/session/options'),
    staleTime: Infinity,
    retry: false,
  });
}

export function SignUp() {
  const { data: me } = useMe();
  const reset = useResetSession();
  const navigate = useNavigate();
  const options = useSignInOptions();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [botCheck, setBotCheck] = useState<string | undefined>();
  // Each refused or used check gets a fresh widget: a token works once, and an old widget
  // still showing "success" left the button disabled until it expired.
  const [checkRound, setCheckRound] = useState(0);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const signUp = useMutation({
    mutationFn: () =>
      post<Me | { ok: true }>('/api/session/sign-up', {
        ...form,
        ...(botCheck ? { botCheck } : {}),
      }),
    onSuccess: (result) => {
      // No email confirmation (D-116): the account is made and you're signed in, straight on
      // to starting your account. With confirmation on, the link comes by email first.
      if ('user' in result) {
        reset(result);
        void navigate('/');
        return;
      }
      setSentTo(form.email.trim());
    },
    onError: (err) => {
      if (err instanceof ApiError && typeof err.details.siteKey === 'string') {
        setSiteKey(err.details.siteKey);
        setBotCheck(undefined);
        setCheckRound((n) => n + 1);
      }
    },
  });
  if (me) return <Navigate to="/" replace />;
  if (sentTo) return <CheckYourEmail email={sentTo} />;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    signUp.mutate();
  };
  const needsCheck = siteKey !== null && !botCheck;
  return (
    <AuthCard
      title="Create your Replyo account"
      lede="Make a bot that answers from your own content, in a few minutes."
      footer={
        <p>
          Already have an account? <Link to="/sign-in">Sign in</Link>
        </p>
      }
    >
      <form onSubmit={submit}>
        {signUp.error instanceof ApiError && signUp.error.code === 'bot_check_required' ? null : (
          <ErrorNotice error={signUp.error} />
        )}
        <Field label="Your name">
          <input
            type="text"
            autoComplete="name"
            required
            maxLength={120}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </Field>
        <Field label="Email">
          <input
            type="email"
            autoComplete="email"
            required
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
        </Field>
        <Field label="Choose a password" hint="10 characters or more.">
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={10}
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
        </Field>
        {siteKey ? <BotCheck key={checkRound} siteKey={siteKey} onToken={setBotCheck} /> : null}
        <button type="submit" className="auth-submit" disabled={signUp.isPending || needsCheck}>
          {signUp.isPending ? 'Creating…' : 'Create account'}
        </button>
        <p className="auth-note">
          {options.data?.confirmEmail ? 'We’ll email you a link to confirm your address. ' : ''}
          Bots you make answer from your own content; see each bot's privacy page for what it keeps.
        </p>
      </form>
    </AuthCard>
  );
}

/**
 * On a laptop, every email Replyo sends lands in a local test mailbox (Mailpit), never in a real
 * inbox. When the server says where that mailbox is, the "check your email" pages point to it —
 * otherwise people wait for an email that will never arrive.
 */
export function LocalMailbox() {
  const url = useSignInOptions().data?.mailbox;
  if (!url) return null;
  return (
    <div className="notice auth-mailbox" role="note">
      <p>
        <strong>Running Replyo on your own computer?</strong> Its emails don’t reach real inboxes: a
        local test mailbox catches them all.
      </p>
      <a className="button auth-submit" href={url} target="_blank" rel="noopener noreferrer">
        <Inbox aria-hidden="true" />
        Open the local mailbox
      </a>
    </div>
  );
}

function CheckYourEmail(props: { email: string }) {
  const resend = useMutation({
    mutationFn: () => post('/api/session/resend-verification', { email: props.email }),
  });
  return (
    <AuthCard
      title="Check your email"
      icon={MailCheck}
      lede={
        <>
          We’ve sent an email to <strong>{props.email}</strong>. Open the link in it to confirm your
          address: it works for 24 hours.
        </>
      }
      footer={<BackToSignIn />}
    >
      <LocalMailbox />
      <p className="auth-note">
        Already have an account with this address? Then the email says so, with a link to sign in
        instead.
      </p>
      <ErrorNotice error={resend.error} />
      <button
        type="button"
        className="secondary auth-submit"
        disabled={resend.isPending || resend.isSuccess}
        onClick={() => resend.mutate()}
      >
        {resend.isSuccess ? 'Sent again' : 'Send it again'}
      </button>
    </AuthCard>
  );
}

/** Reads the token from the link's fragment (#token=…): never sent to a server or a Referer. */
const tokenFromHash = () => new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';

export function VerifyEmail() {
  const [token] = useState(tokenFromHash);
  const verified = useQuery({
    queryKey: ['verify-email', token],
    queryFn: () => post('/api/session/verify-email', { token }),
    enabled: Boolean(token),
    retry: false,
    staleTime: Infinity,
  });
  const [email, setEmail] = useState('');
  const resend = useMutation({
    mutationFn: () => post('/api/session/resend-verification', { email }),
  });
  if (!token || verified.isError) {
    return (
      <AuthCard
        title="This link didn't work"
        icon={MailX}
        tone="warn"
        lede="It may have expired (links work for 24 hours) or been copied only in part."
        footer={<BackToSignIn />}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            resend.mutate();
          }}
        >
          <ErrorNotice error={resend.error} />
          <Field label="Your email">
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <button
            type="submit"
            className="auth-submit"
            disabled={resend.isPending || resend.isSuccess}
          >
            {resend.isSuccess
              ? 'If the address needs it, a new link is on its way'
              : 'Send a new link'}
          </button>
          {resend.isSuccess ? <LocalMailbox /> : null}
        </form>
      </AuthCard>
    );
  }
  if (verified.isPending) {
    return (
      <AuthCard title="Confirming…">
        <div className="loading" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>One moment.</span>
        </div>
      </AuthCard>
    );
  }
  return (
    <AuthCard
      title="Your email is confirmed"
      icon={CircleCheck}
      tone="ok"
      lede="Sign in to start your first bot."
    >
      <Link className="button auth-submit" to="/sign-in">
        Sign in
      </Link>
    </AuthCard>
  );
}

/** A signed-in person with no account yet starts one: they become its owner. */
export function StartAccount() {
  const reset = useResetSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const start = useMutation({
    mutationFn: () =>
      post<Me>('/api/accounts', {
        name,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    onSuccess: (next) => {
      reset(next);
      void navigate('/');
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <ErrorNotice error={start.error} />
      <Field
        label="Account name"
        hint="Usually your business's name. You can invite your team to it later."
      >
        <input
          type="text"
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <button type="submit" className="auth-submit" disabled={start.isPending}>
        {start.isPending ? 'Starting…' : 'Start my account'}
      </button>
    </form>
  );
}

/** The getting-started checklist on the bots page, until every step is done. */
export function OnboardingChecklist() {
  const steps = useQuery({
    queryKey: ['bots', 'onboarding'],
    queryFn: () =>
      get<{ madeBot: boolean; addedContent: boolean; triedTestChat: boolean; wentLive: boolean }>(
        '/api/onboarding',
      ),
  });
  if (!steps.data) return null;
  const s = steps.data;
  const items = [
    { done: s.madeBot, text: 'Make a bot', hint: 'Pick a type: a Q&A bot is a good start.' },
    { done: s.addedContent, text: 'Give it content', hint: 'A PDF, a web page or a few Q&As.' },
    { done: s.triedTestChat, text: 'Try it in the test chat', hint: 'On the bot’s Publish page.' },
    { done: s.wentLive, text: 'Put it live', hint: 'Then share its link, or connect Telegram.' },
  ];
  if (items.every((i) => i.done)) return null;
  const done = items.filter((i) => i.done).length;
  const next = items.findIndex((i) => !i.done);
  return (
    <section className="card auth-onboarding" data-testid="onboarding">
      <div className="auth-onboarding-head">
        <h2>Getting started</h2>
        <span className="auth-onboarding-count">
          {done} of {items.length} done
        </span>
      </div>
      <div className="meter" aria-hidden="true">
        <div style={{ width: `${(done / items.length) * 100}%` }} />
      </div>
      <ol className="auth-steps">
        {items.map((item, index) => {
          const Icon = item.done ? CircleCheck : Circle;
          return (
            <li key={item.text} data-done={item.done} data-next={index === next ? '' : undefined}>
              <Icon aria-hidden="true" />
              <div>
                <strong>
                  {item.done ? <span className="visually-hidden">Done: </span> : null}
                  {item.text}
                </strong>
                <span className="auth-step-hint">{item.hint}</span>
              </div>
            </li>
          );
        })}
      </ol>
      <p className="auth-onboarding-help small">
        New here? <Link to="/help">Read the short guide</Link>: your first bot from start to finish,
        in about five minutes.
      </p>
    </section>
  );
}
