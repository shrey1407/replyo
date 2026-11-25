import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { encode } from 'uqr';
import { get, post, setCsrfToken } from '../api';
import { useMe } from '../session';
import type { Me } from '../types';
import { CopyButton, ErrorNotice, Field, Loading } from '../ui';

/**
 * Two-step sign-in (Phase 6, D-107): after the password, a six-digit code from an authenticator
 * app on your phone. Set up here, on the Account page; asked for at sign-in (auth.tsx). Owners
 * see a gentle nudge until it's on. "Confirm it's you" fields live here too: dangerous actions
 * ask for the password again, plus a code when two-step sign-in is on.
 */

/** A QR code drawn as one SVG path: no image URL or script for the page's CSP to allow. */
export function QrCode(props: { value: string; label: string; size?: number }) {
  const qr = useMemo(() => encode(props.value, { ecc: 'M', border: 2 }), [props.value]);
  const path = useMemo(() => {
    let d = '';
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return d;
  }, [qr]);
  const size = props.size ?? 200;
  return (
    <svg
      role="img"
      aria-label={props.label}
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      style={{ background: '#fff', borderRadius: 6 }}
    >
      <path d={path} fill="#000" />
    </svg>
  );
}

/** The ten backup codes, shown once, with ways to keep them. */
export function BackupCodes(props: { codes: string[] }) {
  const text = props.codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([`Replyo backup codes\n\n${text}\n`], { type: 'text/plain' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'replyo-backup-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  return (
    <div className="stack">
      <ol className="backup-codes" data-testid="backup-codes">
        {props.codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="row">
        <CopyButton value={text} label="Copy all" />
        <button type="button" className="secondary" onClick={download}>
          Download as a text file
        </button>
      </div>
    </div>
  );
}

export interface ConfirmValue {
  password: string;
  code: string;
}
export const emptyConfirm: ConfirmValue = { password: '', code: '' };
/** The body's `confirm` part: the code only when one was typed. */
export const confirmBody = (value: ConfirmValue) => ({
  password: value.password,
  ...(value.code.trim() ? { code: value.code.trim() } : {}),
});

/** "Confirm it's you": the password, and a code too when two-step sign-in is on. */
export function ConfirmFields(props: {
  value: ConfirmValue;
  onChange: (next: ConfirmValue) => void;
}) {
  const { data: me } = useMe();
  const { value, onChange } = props;
  return (
    <fieldset className="confirm">
      <legend>Confirm it's you</legend>
      <Field label="Your password">
        <input
          type="password"
          autoComplete="current-password"
          required
          value={value.password}
          onChange={(e) => onChange({ ...value, password: e.target.value })}
        />
      </Field>
      {me?.user.twoStep ? (
        <Field label="Code from your authenticator app" hint="Or one of your backup codes.">
          <input
            type="text"
            autoComplete="one-time-code"
            spellCheck={false}
            required
            maxLength={32}
            value={value.code}
            onChange={(e) => onChange({ ...value, code: e.target.value })}
          />
        </Field>
      ) : null}
    </fieldset>
  );
}

/** The authenticator app's key, for typing in by hand: in groups of four. */
const keyOf = (otpauthUri: string) =>
  (new URL(otpauthUri).searchParams.get('secret') ?? '').replace(/(.{4})/g, '$1 ').trim();

interface TwoStepState {
  on: boolean;
  backupCodesLeft: number | null;
}

/** The Account page's card: set up, new backup codes, turn off. */
export function TwoStepCard() {
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: ['two-step'],
    queryFn: () => get<TwoStepState>('/api/me/two-step'),
  });
  // Turning it on or off gives this browser a new session, and so a new CSRF token.
  const adopt = (next: Me) => {
    setCsrfToken(next.csrfToken);
    queryClient.setQueryData(['me'], next);
    void queryClient.invalidateQueries({ queryKey: ['two-step'] });
  };

  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<{ otpauthUri: string; backupCodes: string[] } | null>(null);
  const [code, setCode] = useState('');
  const [shownCodes, setShownCodes] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState<'off' | 'codes' | null>(null);
  const [confirm, setConfirm] = useState(emptyConfirm);

  const start = useMutation({
    mutationFn: () =>
      post<{ otpauthUri: string; backupCodes: string[] }>('/api/me/two-step/start', { password }),
    onSuccess: (next) => {
      setPassword('');
      setSetup(next);
    },
  });
  const turnOn = useMutation({
    mutationFn: () => post<Me>('/api/me/two-step/confirm', { code }),
    onSuccess: (next) => {
      adopt(next);
      setShownCodes(setup?.backupCodes ?? null);
      setSetup(null);
      setCode('');
    },
  });
  const turnOff = useMutation({
    mutationFn: () => post<Me>('/api/me/two-step/turn-off', { confirm: confirmBody(confirm) }),
    onSuccess: (next) => {
      adopt(next);
      setConfirming(null);
      setConfirm(emptyConfirm);
    },
  });
  const newCodes = useMutation({
    mutationFn: () =>
      post<{ backupCodes: string[] }>('/api/me/two-step/backup-codes', {
        confirm: confirmBody(confirm),
      }),
    onSuccess: (next) => {
      setShownCodes(next.backupCodes);
      setConfirming(null);
      setConfirm(emptyConfirm);
      void queryClient.invalidateQueries({ queryKey: ['two-step'] });
    },
  });

  const submit = (e: FormEvent, run: () => void) => {
    e.preventDefault();
    run();
  };

  let body;
  if (!state.data) {
    body = state.error ? <ErrorNotice error={state.error} /> : <Loading />;
  } else if (shownCodes) {
    body = (
      <>
        <div className="notice ok" role="status">
          {state.data.on ? 'Two-step sign-in is on. ' : ''}Save these backup codes somewhere safe,
          away from your phone. Each one works once, if you can't use your authenticator app. They
          won't be shown again.
        </div>
        <BackupCodes codes={shownCodes} />
        <button type="button" onClick={() => setShownCodes(null)}>
          I've saved them
        </button>
      </>
    );
  } else if (setup) {
    body = (
      <form className="stack" onSubmit={(e) => submit(e, () => turnOn.mutate())}>
        <ol className="steps">
          <li>
            Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator,
            1Password, Authy…) and scan this code.
            <div style={{ margin: '0.75rem 0' }}>
              <QrCode value={setup.otpauthUri} label="QR code for your authenticator app" />
            </div>
            <span className="muted small">
              Can't scan it? Type this key into the app instead:{' '}
              <code data-testid="two-step-key">{keyOf(setup.otpauthUri)}</code>
            </span>
          </li>
          <li>Enter the six-digit code the app shows for Replyo.</li>
        </ol>
        <ErrorNotice error={turnOn.error} />
        <Field label="Code from the app">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            maxLength={7}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
        <div className="row">
          <button type="submit" disabled={turnOn.isPending}>
            Turn on
          </button>
          <button type="button" className="secondary" onClick={() => setSetup(null)}>
            Cancel
          </button>
        </div>
      </form>
    );
  } else if (!state.data.on) {
    body = (
      <form className="stack" onSubmit={(e) => submit(e, () => start.mutate())}>
        <p style={{ margin: 0 }}>
          Off. With it on, signing in asks for a code from an app on your phone after your password,
          so someone who learns your password still can't get in.
        </p>
        <ErrorNotice error={start.error} />
        <Field label="Your password" hint="To start setting it up.">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <div className="row">
          <button type="submit" disabled={start.isPending}>
            Set up two-step sign-in
          </button>
        </div>
      </form>
    );
  } else {
    const left = state.data.backupCodesLeft ?? 0;
    body = (
      <div className="stack">
        <p style={{ margin: 0 }}>
          <strong>On.</strong> Signing in asks for a code from your authenticator app.{' '}
          <span className={left <= 3 ? 'warn-text' : 'muted'}>
            {left === 1 ? '1 backup code left.' : `${left} backup codes left.`}
          </span>
        </p>
        {confirming ? (
          <form
            className="stack"
            onSubmit={(e) =>
              submit(e, () => (confirming === 'off' ? turnOff.mutate() : newCodes.mutate()))
            }
          >
            <ErrorNotice error={confirming === 'off' ? turnOff.error : newCodes.error} />
            <ConfirmFields value={confirm} onChange={setConfirm} />
            <div className="row">
              <button
                type="submit"
                className={confirming === 'off' ? 'danger' : ''}
                disabled={turnOff.isPending || newCodes.isPending}
              >
                {confirming === 'off' ? 'Turn off two-step sign-in' : 'Make new backup codes'}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setConfirming(null);
                  setConfirm(emptyConfirm);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="row">
            <button type="button" className="secondary" onClick={() => setConfirming('codes')}>
              New backup codes
            </button>
            <button type="button" className="secondary" onClick={() => setConfirming('off')}>
              Turn off
            </button>
          </div>
        )}
      </div>
    );
  }
  return (
    <section className="card stack" id="two-step" aria-labelledby="two-step-title">
      <h2 id="two-step-title" style={{ margin: 0 }}>
        Two-step sign-in
      </h2>
      {body}
    </section>
  );
}

const NUDGE_KEY = 'replyo.two-step-nudge-hidden-until';
const hiddenUntil = () => {
  try {
    return Number(localStorage.getItem(NUDGE_KEY) ?? 0);
  } catch {
    return 0;
  }
};

/** For owners without two-step sign-in: a reminder, which "Not now" hides for a week. */
export function TwoStepNudge() {
  const { data: me } = useMe();
  const [hidden, setHidden] = useState(() => hiddenUntil() > Date.now());
  if (!me || me.user.twoStep || me.account?.role !== 'owner' || hidden) return null;
  return (
    <div className="notice warn row" role="note" data-testid="two-step-nudge">
      <span>
        You own this account. Protect it with two-step sign-in: a code from your phone after your
        password.
      </span>
      <span className="spacer" />
      <Link to="/account">Turn it on</Link>
      <button
        type="button"
        className="link"
        onClick={() => {
          try {
            localStorage.setItem(NUDGE_KEY, String(Date.now() + 7 * 24 * 3_600_000));
          } catch {
            // Private windows may refuse: it simply shows again next time.
          }
          setHidden(true);
        }}
      >
        Not now
      </button>
    </div>
  );
}
