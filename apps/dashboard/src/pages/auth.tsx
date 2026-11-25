import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { post } from '../api';
import { useMe, useResetSession } from '../session';
import type { Me, Role } from '../types';
import { ErrorNotice, Field, Loading } from '../ui';
import { StartAccount } from './sign-up';

/** Reads a secret from the link's fragment (#token=…): never sent to any server or Referer. */
function tokenFromHash(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
}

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

export function SignIn() {
  const { data: me } = useMe();
  const reset = useResetSession();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const signIn = useMutation({
    mutationFn: () => post<Me>('/api/session/sign-in', { email, password }),
    onSuccess: (signedIn) => {
      reset(signedIn);
      void navigate('/');
    },
  });
  if (me) return <Navigate to="/" replace />;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    signIn.mutate();
  };
  return (
    <AuthCard title="Sign in">
      <form onSubmit={submit}>
        <ErrorNotice error={signIn.error} />
        <Field label="Email">
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <div className="row">
          <button type="submit" disabled={signIn.isPending}>
            {signIn.isPending ? 'Signing in…' : 'Sign in'}
          </button>
          <Link to="/forgot-password">Forgot your password?</Link>
        </div>
      </form>
      <p className="muted small">
        New to Replyo? <Link to="/sign-up">Create an account</Link>. Joining your team's account?
        Ask its owner to invite you. Just signed up? Confirm your email first: we've sent you a
        link.
      </p>
    </AuthCard>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const send = useMutation({ mutationFn: () => post('/api/password/forgot', { email }) });
  return (
    <AuthCard title="Reset your password">
      {send.isSuccess ? (
        <div className="notice ok" role="status">
          If {email} has a Replyo login, a reset link is on its way. It works for 30 minutes.
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send.mutate();
          }}
        >
          <ErrorNotice error={send.error} />
          <Field label="Email">
            <input
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <button type="submit" disabled={send.isPending}>
            Email me a link
          </button>
        </form>
      )}
      <Link to="/sign-in">Back to sign in</Link>
    </AuthCard>
  );
}

export function ResetPassword() {
  const [token] = useState(tokenFromHash);
  const [password, setPassword] = useState('');
  const reset = useMutation({
    mutationFn: () => post('/api/password/reset', { token, password }),
  });
  return (
    <AuthCard title="Choose a new password">
      {reset.isSuccess ? (
        <>
          <div className="notice ok" role="status">
            Your password is changed, and you are signed out everywhere.
          </div>
          <Link to="/sign-in">Sign in</Link>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            reset.mutate();
          }}
        >
          <ErrorNotice error={reset.error} />
          <Field label="New password" hint="At least 10 characters.">
            <input
              type="password"
              autoComplete="new-password"
              minLength={10}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <button type="submit" disabled={!token || reset.isPending}>
            Save password
          </button>
        </form>
      )}
    </AuthCard>
  );
}

interface InvitationLookup {
  accountName: string;
  email: string;
  role: Role;
  state: 'open' | 'expired' | 'used' | 'revoked';
  hasLogin: boolean;
  signedInAs: string | null;
}

const ROLE_WORDS: Record<Role, string> = {
  owner: 'an owner',
  admin: 'an admin',
  agent: 'an agent',
};

export function Invite() {
  const [token] = useState(tokenFromHash);
  const reset = useResetSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const lookup = useQuery({
    queryKey: ['invitation', token],
    queryFn: () => post<InvitationLookup>('/api/invitations/lookup', { token }),
    enabled: token.length > 0,
    retry: false,
  });
  const accept = useMutation({
    mutationFn: () =>
      post<Me>(
        '/api/invitations/accept',
        lookup.data?.signedInAs ? { token } : { token, name, password },
      ),
    onSuccess: (me) => {
      reset(me);
      void navigate('/');
    },
  });

  if (!token) {
    return (
      <AuthCard title="Invitation">
        <p>This link is incomplete. Open the link from your invitation email again.</p>
      </AuthCard>
    );
  }
  if (lookup.isPending) return <Loading what="your invitation" />;
  if (lookup.error) {
    return (
      <AuthCard title="Invitation">
        <ErrorNotice error={lookup.error} />
      </AuthCard>
    );
  }
  const invitation = lookup.data;
  if (invitation.state !== 'open') {
    return (
      <AuthCard title="Invitation">
        <p>
          {invitation.state === 'used'
            ? 'This invitation was already used. Sign in instead.'
            : 'This invitation has expired. Ask for a new one.'}
        </p>
        <Link to="/sign-in">Sign in</Link>
      </AuthCard>
    );
  }
  const title = `Join ${invitation.accountName}`;
  const intro = (
    <p>
      You are invited as {ROLE_WORDS[invitation.role]}, with <strong>{invitation.email}</strong>.
    </p>
  );
  if (invitation.signedInAs && invitation.signedInAs !== invitation.email) {
    return (
      <AuthCard title={title}>
        {intro}
        <div className="notice warn">
          You are signed in as {invitation.signedInAs}. This invitation is for {invitation.email}:
          sign out, then open the link again.
        </div>
      </AuthCard>
    );
  }
  if (!invitation.signedInAs && invitation.hasLogin) {
    return (
      <AuthCard title={title}>
        {intro}
        <p>You already have a Replyo login with this address. Sign in, then open the link again.</p>
        <Link to="/sign-in">Sign in</Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title={title}>
      {intro}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          accept.mutate();
        }}
      >
        <ErrorNotice error={accept.error} />
        {invitation.signedInAs ? null : (
          <>
            <Field label="Your name">
              <input
                type="text"
                autoComplete="name"
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="Choose a password" hint="At least 10 characters.">
              <input
                type="password"
                autoComplete="new-password"
                minLength={10}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          </>
        )}
        <button type="submit" disabled={accept.isPending}>
          {accept.isPending ? 'Joining…' : `Join ${invitation.accountName}`}
        </button>
      </form>
    </AuthCard>
  );
}

/** Someone in several accounts picks one; the session then works only there (EC-I11). */
export function ChooseAccount() {
  const { data: me } = useMe();
  const reset = useResetSession();
  const navigate = useNavigate();
  const choose = useMutation({
    mutationFn: (accountId: string) => post<Me>('/api/me/account', { accountId }),
    onSuccess: (next) => {
      reset(next);
      void navigate('/');
    },
  });
  if (!me) return null;
  return (
    <div className="narrow" style={{ marginTop: '2rem' }}>
      <div className="card stack">
        <h1>Choose an account</h1>
        <ErrorNotice error={choose.error} />
        {me.accounts.length === 0 ? (
          <>
            <p>You are not in any account yet: start your own, or ask an owner to invite you.</p>
            <StartAccount />
          </>
        ) : (
          <ul className="list">
            {me.accounts.map((a) => (
              <li key={a.id} className="row" style={{ justifyContent: 'space-between' }}>
                <span>
                  <strong>{a.name}</strong> <span className="muted">({a.role})</span>
                </span>
                <button type="button" onClick={() => choose.mutate(a.id)}>
                  Open
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
