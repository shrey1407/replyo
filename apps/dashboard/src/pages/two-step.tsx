import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, KeyRound, Lock, ShieldCheck, Smartphone, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { encode } from 'uqr';
import { get, post, setCsrfToken } from '../api';
import { useMe } from '../session';
import type { Me } from '../types';
import { Badge, CopyButton, ErrorNotice, Field, Loading } from '../ui';
// The numbers-and-settings pages' styles (Insights, Costs, Team, Account, Billing and the
// banners). Loaded here because the app frame imports this file on every page.
import '../styles/settings.css';

/**
 * Two-step sign-in (Phase 6, D-107): after the password, a six-digit code from an authenticator
 * app on your phone. Set up here, on the Account page; asked for at sign-in (auth.tsx). Owners
 * see a gentle nudge until it's on. "Confirm it's you" fields live here too: dangerous actions
 * ask for the password again, plus a code when two-step sign-in is on.
 */

/**
 * The head of a settings card: an icon, its title, a line on what it's for, and room on the
 * right for a status. The Account, Billing and two-step cards share it.
 */
export function SectionHead(props: {
  icon: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
  tone?: 'danger';
  titleId?: string;
}) {
  const Icon = props.icon;
  return (
    <div className="settings-head">
      <span
        className={`settings-head-icon${props.tone === 'danger' ? ' is-danger' : ''}`}
        aria-hidden="true"
      >
        <Icon />
      </span>
      <div className="settings-head-text">
        <h2 id={props.titleId}>{props.title}</h2>
        {props.description ? <p>{props.description}</p> : null}
      </div>
      {props.aside ? <div className="settings-head-aside">{props.aside}</div> : null}
    </div>
  );
}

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
    <div className="settings-codes-box">
      <ol className="backup-codes settings-codes" data-testid="backup-codes">
        {props.codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="settings-codes-actions">
        <CopyButton value={text} label="Copy all" />
        <button type="button" className="secondary" onClick={download}>
          <Download aria-hidden="true" />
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
    <fieldset className="confirm settings-confirm">
      <legend>
        <Lock aria-hidden="true" />
        Confirm it's you
      </legend>
      <div className="settings-confirm-fields">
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
      </div>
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
  const on = state.data?.on;
  const head = (description: ReactNode) => (
    <SectionHead
      icon={ShieldCheck}
      title="Two-step sign-in"
      titleId="two-step-title"
      description={description}
      aside={on === undefined ? null : on ? <Badge tone="ok">On</Badge> : <Badge>Off</Badge>}
    />
  );

  let body: ReactNode;
  if (!state.data) {
    body = (
      <div className="settings-panel-body">
        {head('A code from your phone after your password.')}
        {state.error ? <ErrorNotice error={state.error} /> : <Loading />}
      </div>
    );
  } else if (shownCodes) {
    body = (
      <>
        <div className="settings-panel-body">
          {head('Backup codes let you in when your phone is not at hand.')}
          <div className="notice ok" role="status">
            {state.data.on ? 'Two-step sign-in is on. ' : ''}Save these backup codes somewhere safe,
            away from your phone. Each one works once, if you can't use your authenticator app. They
            won't be shown again.
          </div>
          <BackupCodes codes={shownCodes} />
        </div>
        <div className="settings-panel-foot">
          <button type="button" onClick={() => setShownCodes(null)}>
            I've saved them
          </button>
        </div>
      </>
    );
  } else if (setup) {
    const key = keyOf(setup.otpauthUri);
    body = (
      <form onSubmit={(e) => submit(e, () => turnOn.mutate())}>
        <div className="settings-panel-body">
          {head('Scan the code with your phone, then type the code it shows.')}
          <div className="settings-setup">
            <div className="qr settings-qr">
              <QrCode
                value={setup.otpauthUri}
                label="QR code for your authenticator app"
                size={176}
              />
            </div>
            <ol className="settings-steps">
              <li>
                <p>
                  Open an authenticator app on your phone (Google Authenticator, Microsoft
                  Authenticator, 1Password, Authy…) and scan this code.
                </p>
                <div className="settings-key">
                  <span className="muted small">
                    Can't scan it? Type this key into the app instead:
                  </span>
                  <code data-testid="two-step-key">{key}</code>
                  <CopyButton value={key.replace(/\s+/g, '')} label="Copy key" />
                </div>
              </li>
              <li>
                <p>Enter the six-digit code the app shows for Replyo.</p>
                <ErrorNotice error={turnOn.error} />
                <Field label="Code from the app">
                  <input
                    type="text"
                    className="settings-otp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={7}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </Field>
              </li>
            </ol>
          </div>
        </div>
        <div className="settings-panel-foot">
          <div className="settings-foot-actions">
            <button type="button" className="secondary" onClick={() => setSetup(null)}>
              Cancel
            </button>
            <button type="submit" disabled={turnOn.isPending}>
              Turn on
            </button>
          </div>
        </div>
      </form>
    );
  } else if (!state.data.on) {
    body = (
      <form onSubmit={(e) => submit(e, () => start.mutate())}>
        <div className="settings-panel-body">
          {head(
            "After your password, signing in asks for a code from an app on your phone, so someone who learns your password still can't get in.",
          )}
          <ErrorNotice error={start.error} />
          <div className="settings-fields is-narrow">
            <Field label="Your password" hint="To start setting it up.">
              <input
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          </div>
        </div>
        <div className="settings-panel-foot">
          <span className="settings-foot-note">
            <Smartphone aria-hidden="true" />
            You'll need an authenticator app on your phone.
          </span>
          <button type="submit" disabled={start.isPending}>
            Set up two-step sign-in
          </button>
        </div>
      </form>
    );
  } else {
    const left = state.data.backupCodesLeft ?? 0;
    const description =
      'Signing in asks for a code from your authenticator app after your password.';
    const codesLeft = (
      <p className={`settings-codes-left${left <= 3 ? ' is-low' : ''}`}>
        <KeyRound aria-hidden="true" />
        {left === 1 ? '1 backup code left.' : `${left} backup codes left.`}
      </p>
    );
    body = confirming ? (
      <form
        onSubmit={(e) =>
          submit(e, () => (confirming === 'off' ? turnOff.mutate() : newCodes.mutate()))
        }
      >
        <div className="settings-panel-body">
          {head(description)}
          {codesLeft}
          <ErrorNotice error={confirming === 'off' ? turnOff.error : newCodes.error} />
          <ConfirmFields value={confirm} onChange={setConfirm} />
        </div>
        <div className="settings-panel-foot">
          <span className="settings-foot-note">
            {confirming === 'off'
              ? 'Signing in will ask for your password only.'
              : 'New codes replace the ones you have.'}
          </span>
          <div className="settings-foot-actions">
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
            <button
              type="submit"
              className={confirming === 'off' ? 'danger' : ''}
              disabled={turnOff.isPending || newCodes.isPending}
            >
              {confirming === 'off' ? 'Turn off two-step sign-in' : 'Make new backup codes'}
            </button>
          </div>
        </div>
      </form>
    ) : (
      <>
        <div className="settings-panel-body">
          {head(description)}
          {codesLeft}
        </div>
        <div className="settings-panel-foot">
          <span className="settings-foot-note">
            Lost your phone? Each backup code lets you in once.
          </span>
          <div className="settings-foot-actions">
            <button type="button" className="secondary" onClick={() => setConfirming('codes')}>
              New backup codes
            </button>
            <button type="button" className="secondary danger" onClick={() => setConfirming('off')}>
              Turn off
            </button>
          </div>
        </div>
      </>
    );
  }
  return (
    <section className="card settings-panel" id="two-step" aria-labelledby="two-step-title">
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
    <div className="notice warn settings-banner" role="note" data-testid="two-step-nudge">
      <span className="settings-banner-icon" aria-hidden="true">
        <ShieldCheck />
      </span>
      <div className="settings-banner-text">
        <strong>Protect this account with two-step sign-in</strong>
        <span>
          You own this account: after your password, signing in will also ask for a code from your
          phone.
        </span>
      </div>
      <div className="settings-banner-actions">
        <Link className="button small" to="/account">
          Turn it on
        </Link>
        <button
          type="button"
          className="ghost small"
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
    </div>
  );
}
