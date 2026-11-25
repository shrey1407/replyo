import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { ApiError, get, post } from '../api';
import { useMe, useResetSession } from '../session';
import type { Me } from '../types';
import { ErrorNotice, Field } from '../ui';

/**
 * Open sign-up (Phase 6, D-106): name, email and password, then a confirmation link by email.
 * The answer is the same whether or not the address already has an account. After several
 * sign-ups from one address, the server asks for a bot check first (Cloudflare Turnstile).
 */

function AuthCard(props: { title: string; children: React.ReactNode }) {
  return (
    <main className="narrow">
      <p className="brand">Replyo</p>
      <div className="card stack">
        <h1>{props.title}</h1>
        {props.children}
      </div>
    </main>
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

function BotCheck(props: { siteKey: string; onToken: (token: string) => void }) {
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
    <div className="stack">
      <p className="small muted">One quick check that you're a person:</p>
      <div ref={box} />
      {failed ? (
        <div className="notice warn">The check didn't load. Refresh the page and try again.</div>
      ) : null}
    </div>
  );
}

export function SignUp() {
  const { data: me } = useMe();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [botCheck, setBotCheck] = useState<string | undefined>();
  const [sentTo, setSentTo] = useState<string | null>(null);
  const signUp = useMutation({
    mutationFn: () => post('/api/session/sign-up', { ...form, ...(botCheck ? { botCheck } : {}) }),
    onSuccess: () => setSentTo(form.email.trim()),
    onError: (err) => {
      if (err instanceof ApiError && typeof err.details.siteKey === 'string') {
        setSiteKey(err.details.siteKey);
        setBotCheck(undefined);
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
    <AuthCard title="Create your Replyo account">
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
        {siteKey ? <BotCheck siteKey={siteKey} onToken={setBotCheck} /> : null}
        <div className="row">
          <button type="submit" disabled={signUp.isPending || needsCheck}>
            {signUp.isPending ? 'Creating…' : 'Create account'}
          </button>
          <Link to="/sign-in">I have an account</Link>
        </div>
      </form>
      <p className="muted small">
        We'll email you a link to confirm your address. Bots you make answer from your own content;
        see each bot's privacy page for what it keeps.
      </p>
    </AuthCard>
  );
}

function CheckYourEmail(props: { email: string }) {
  const resend = useMutation({
    mutationFn: () => post('/api/session/resend-verification', { email: props.email }),
  });
  return (
    <AuthCard title="Check your email">
      <p>
        If <strong>{props.email}</strong> can be used, a link to confirm it is on its way. It works
        for 24 hours.
      </p>
      <p className="muted small">
        Already have an account with this address? The email says so, with a link to sign in.
      </p>
      <div className="row">
        <button
          type="button"
          className="secondary"
          disabled={resend.isPending || resend.isSuccess}
          onClick={() => resend.mutate()}
        >
          {resend.isSuccess ? 'Sent again' : 'Send it again'}
        </button>
        <Link to="/sign-in">Sign in</Link>
      </div>
      <ErrorNotice error={resend.error} />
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
      <AuthCard title="This link didn't work">
        <p>It may have expired (links work for 24 hours) or been copied only in part.</p>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            resend.mutate();
          }}
        >
          <Field label="Your email">
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <button type="submit" disabled={resend.isPending || resend.isSuccess}>
            {resend.isSuccess
              ? 'If the address needs it, a new link is on its way'
              : 'Send a new link'}
          </button>
        </form>
      </AuthCard>
    );
  }
  if (verified.isPending) {
    return (
      <AuthCard title="Confirming…">
        <p className="muted">One moment.</p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Your email is confirmed">
      <p>Sign in to start your first bot.</p>
      <Link className="button" to="/sign-in">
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
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <h2 style={{ margin: 0 }}>Start your account</h2>
      <p className="muted small" style={{ margin: 0 }}>
        Usually your business's name. You can invite your team to it later.
      </p>
      <ErrorNotice error={start.error} />
      <Field label="Account name">
        <input
          type="text"
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <button type="submit" disabled={start.isPending}>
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
  return (
    <section className="card" data-testid="onboarding">
      <h2 style={{ marginTop: 0 }}>Getting started</h2>
      <ol className="steps">
        {items.map((item) => (
          <li key={item.text} data-done={item.done}>
            {item.done ? '✓ ' : ''}
            <strong>{item.text}</strong> <span className="muted small">{item.hint}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
