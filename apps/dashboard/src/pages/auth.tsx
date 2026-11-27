import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Building,
  Hourglass,
  KeyRound,
  Link2Off,
  LockKeyhole,
  Rocket,
  ShieldCheck,
  TriangleExclamationPoint,
  UserPlus,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { ApiError, post } from '../api';
import { initials } from '../format';
import { useMe, useResetSession } from '../session';
import type { Me, Role } from '../types';
import { Badge, ErrorNotice, Field, Loading } from '../ui';
import {
  AuthCard,
  BackToSignIn,
  BotCheck,
  LocalMailbox,
  StartAccount,
  useSignInOptions,
} from './sign-up';
import '../styles/auth.css';

/** Reads a secret from the link's fragment (#token=…): never sent to any server or Referer. */
function tokenFromHash(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
}

export function SignIn() {
  const { data: me } = useMe();
  const reset = useResetSession();
  const navigate = useNavigate();
  const confirmEmail = useSignInOptions().data?.confirmEmail ?? false;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [secondStep, setSecondStep] = useState(false);
  // After several wrong passwords for an address (from anywhere), the server asks for a quick
  // person check before trying again: a stranger guessing can't lock the real owner out.
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [botCheck, setBotCheck] = useState<string | undefined>();
  const [checkRound, setCheckRound] = useState(0);
  const signIn = useMutation({
    mutationFn: () =>
      post<Me | { secondStep: true }>('/api/session/sign-in', {
        email,
        password,
        ...(botCheck ? { botCheck } : {}),
      }),
    onSuccess: (result) => {
      // Two-step sign-in is on (D-107): the password was right, a code comes next.
      if ('secondStep' in result) {
        setSecondStep(true);
        return;
      }
      reset(result);
      void navigate('/');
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
  if (secondStep) {
    return (
      <SecondStep
        onRestart={() => {
          setSecondStep(false);
          setPassword('');
          signIn.reset();
        }}
      />
    );
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    signIn.mutate();
  };
  return (
    <AuthCard
      title="Sign in"
      lede="Welcome back to Replyo."
      footer={
        <>
          <p>
            New to Replyo? <Link to="/sign-up">Create an account</Link>
          </p>
          <p className="auth-fine">
            Joining your team's account? Ask its owner to invite you.
            {confirmEmail
              ? ' Just signed up? Confirm your email first: we’ve sent you a link.'
              : ''}
          </p>
        </>
      }
    >
      <form onSubmit={submit}>
        {signIn.error instanceof ApiError && signIn.error.code === 'bot_check_required' ? null : (
          <ErrorNotice error={signIn.error} />
        )}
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
        {siteKey ? <BotCheck key={checkRound} siteKey={siteKey} onToken={setBotCheck} /> : null}
        <button
          type="submit"
          className="auth-submit"
          disabled={signIn.isPending || (siteKey !== null && !botCheck)}
        >
          {signIn.isPending ? 'Signing in…' : 'Sign in'}
        </button>
        <div className="auth-aside">
          <Link to="/forgot-password">Forgot your password?</Link>
        </div>
      </form>
    </AuthCard>
  );
}

/** Sign-in's second step: the app's code, or a backup code. Ten minutes after the password. */
function SecondStep(props: { onRestart: () => void }) {
  const reset = useResetSession();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const finish = useMutation({
    mutationFn: () => post<Me>('/api/session/sign-in/code', { code }),
    onSuccess: (signedIn) => {
      reset(signedIn);
      void navigate('/');
    },
  });
  const expired = finish.error instanceof ApiError && finish.error.code === 'second_step_expired';
  return (
    <AuthCard
      title="Two-step sign-in"
      icon={ShieldCheck}
      lede="Your password was right. Now confirm it's you."
      footer={
        <p className="auth-fine">
          Lost your phone and your backup codes? Ask the person who runs your Replyo to turn
          two-step sign-in off for you, after checking it's really you.
        </p>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          finish.mutate();
        }}
      >
        <ErrorNotice error={finish.error} />
        {backup ? (
          <Field label="Backup code" hint="One of the ten codes you saved. Each one works once.">
            <input
              type="text"
              className="auth-code backup"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={32}
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
        ) : (
          <Field
            label="Code from your authenticator app"
            hint="Six digits; they change every 30 seconds."
          >
            <input
              type="text"
              className="auth-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              maxLength={7}
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
        )}
        {expired ? (
          <button type="button" className="auth-submit" onClick={props.onRestart}>
            Sign in again
          </button>
        ) : (
          <button type="submit" className="auth-submit" disabled={finish.isPending}>
            {finish.isPending ? 'Checking…' : 'Sign in'}
          </button>
        )}
        <div className="auth-aside">
          <button
            type="button"
            className="link"
            onClick={() => {
              setBackup(!backup);
              setCode('');
              finish.reset();
            }}
          >
            {backup ? 'Use the app instead' : 'Use a backup code'}
          </button>
        </div>
      </form>
    </AuthCard>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const send = useMutation({ mutationFn: () => post('/api/password/forgot', { email }) });
  return (
    <AuthCard
      title="Reset your password"
      icon={KeyRound}
      lede="Enter the email you sign in with, and we'll send you a link to choose a new one."
      footer={<BackToSignIn />}
    >
      {send.isSuccess ? (
        <>
          <div className="notice ok" role="status">
            If {email} has a Replyo login, a reset link is on its way. It works for 30 minutes.
          </div>
          <LocalMailbox />
        </>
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
          <button type="submit" className="auth-submit" disabled={send.isPending}>
            Email me a link
          </button>
        </form>
      )}
    </AuthCard>
  );
}

export function ResetPassword() {
  const [token] = useState(tokenFromHash);
  const [password, setPassword] = useState('');
  const reset = useMutation({
    mutationFn: () => post('/api/password/reset', { token, password }),
  });
  if (reset.isSuccess) {
    return (
      <AuthCard title="Choose a new password" icon={LockKeyhole}>
        <div className="notice ok" role="status">
          Your password is changed, and you are signed out everywhere.
        </div>
        <Link className="button auth-submit" to="/sign-in">
          Sign in
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard
      title="Choose a new password"
      icon={LockKeyhole}
      lede="Saving it signs you out on every device."
      footer={<BackToSignIn />}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          reset.mutate();
        }}
      >
        {token ? null : (
          <div className="notice warn">
            This link is incomplete. Open it from your email again, or{' '}
            <Link to="/forgot-password">ask for a new one</Link>.
          </div>
        )}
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
        <button type="submit" className="auth-submit" disabled={!token || reset.isPending}>
          Save password
        </button>
      </form>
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

const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  agent: 'Agent',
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
      <AuthCard title="Invitation" icon={Link2Off} tone="warn">
        <p className="auth-note">
          This link is incomplete. Open the link from your invitation email again.
        </p>
      </AuthCard>
    );
  }
  if (lookup.isPending) {
    return (
      <AuthCard title="Invitation" icon={UserPlus}>
        <Loading what="your invitation" />
      </AuthCard>
    );
  }
  if (lookup.error) {
    return (
      <AuthCard title="Invitation" icon={TriangleExclamationPoint} tone="bad">
        <ErrorNotice error={lookup.error} />
      </AuthCard>
    );
  }
  const invitation = lookup.data;
  if (invitation.state !== 'open') {
    return (
      <AuthCard title="Invitation" icon={Hourglass} tone="warn">
        <p className="auth-note">
          {invitation.state === 'used'
            ? 'This invitation was already used. Sign in instead.'
            : invitation.state === 'revoked'
              ? 'This invitation was cancelled. Ask the account’s owner for a new one.'
              : 'This invitation has expired. Ask for a new one.'}
        </p>
        <Link className="button auth-submit" to="/sign-in">
          Sign in
        </Link>
      </AuthCard>
    );
  }
  const title = `Join ${invitation.accountName}`;
  const intro = (
    <>
      You are invited as {ROLE_WORDS[invitation.role]}, with <strong>{invitation.email}</strong>.
    </>
  );
  if (invitation.signedInAs && invitation.signedInAs !== invitation.email) {
    return (
      <AuthCard title={title} icon={UserPlus} lede={intro}>
        <div className="notice warn">
          You are signed in as {invitation.signedInAs}. This invitation is for {invitation.email}:
          sign out, then open the link again.
        </div>
      </AuthCard>
    );
  }
  if (!invitation.signedInAs && invitation.hasLogin) {
    return (
      <AuthCard title={title} icon={UserPlus} lede={intro}>
        <p className="auth-note">
          You already have a Replyo login with this address. Sign in, then open the link again.
        </p>
        <Link className="button auth-submit" to="/sign-in">
          Sign in
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title={title} icon={UserPlus} lede={intro}>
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
        <button type="submit" className="auth-submit" disabled={accept.isPending}>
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
  if (me.accounts.length === 0) {
    return (
      <AuthCard
        inApp
        title="Start your account"
        icon={Rocket}
        lede="You're not in any account yet. Start your own, or ask an owner to invite you to theirs."
      >
        <StartAccount />
      </AuthCard>
    );
  }
  return (
    <AuthCard inApp title="Choose an account" icon={Building} lede="Pick the account to work in.">
      <ErrorNotice error={choose.error} />
      <ul className="auth-accounts">
        {me.accounts.map((a) => (
          <li key={a.id}>
            <span className="account-mark" aria-hidden="true">
              {initials(a.name)}
            </span>
            <span className="auth-account-name">
              <strong title={a.name}>{a.name}</strong>
            </span>
            <Badge>{ROLE_LABELS[a.role]}</Badge>
            <button
              type="button"
              className="small"
              disabled={choose.isPending}
              onClick={() => choose.mutate(a.id)}
            >
              Open
            </button>
          </li>
        ))}
      </ul>
    </AuthCard>
  );
}
