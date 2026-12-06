import {
  Check,
  CircleDashed,
  CircleExclamationPoint,
  Copy,
  Globe,
  MessageCircle,
  Send,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useRouteError } from 'react-router';
import { initials } from './format';
import type { Appearance, ChannelType } from './types';

const CHANNEL_ICONS: Record<ChannelType, LucideIcon> = {
  telegram: Send,
  whatsapp: MessageCircle,
  web: Globe,
};

/** The app a chat or connection lives in, as a small icon (its name is always shown next to it). */
export function ChannelIcon(props: { type: ChannelType; size?: number }) {
  const Icon = CHANNEL_ICONS[props.type];
  const size = props.size ?? 14;
  return <Icon aria-hidden="true" style={{ width: size, height: size, flex: 'none' }} />;
}

/** A small rounded label with an optional icon: an app, a tag, a filter. */
export function Chip(props: { icon?: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="chip" title={props.title}>
      {props.icon}
      {props.children}
    </span>
  );
}

/** Small building blocks. Everything shown is text: React escapes it, nothing is raw HTML. */

/** A page's title, a line on what it's for, and its main actions on the right. */
export function PageHeader(props: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div>
        <h1>{props.title}</h1>
        {props.description ? <p className="page-description">{props.description}</p> : null}
      </div>
      {props.actions ? <div className="actions">{props.actions}</div> : null}
    </div>
  );
}

/** Nothing here yet: an icon, what's missing, and what to do about it. */
export function EmptyState(props: {
  title?: ReactNode;
  icon?: LucideIcon;
  action?: ReactNode;
  level?: 1 | 2 | 3;
  children?: ReactNode;
}) {
  const Icon = props.icon ?? CircleDashed;
  const Heading = props.level === 1 ? 'h1' : props.level === 2 ? 'h2' : 'h3';
  return (
    <div className="empty">
      <span className="empty-icon" aria-hidden="true">
        <Icon />
      </span>
      {props.title ? <Heading>{props.title}</Heading> : null}
      {props.children ? <p>{props.children}</p> : null}
      {props.action ? <div className="actions">{props.action}</div> : null}
    </div>
  );
}

/**
 * Tokens, IDs and keys from Telegram, Meta and Razorpay, not a sign-in: browsers and password
 * managers mistook these boxes for a login form and filled in the person's own email and
 * password. With autoComplete="new-password" no saved password is offered; the data-* flags
 * quiet 1Password, LastPass, Bitwarden.
 */
export const NOT_A_LOGIN = {
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const;

export function Field(props: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{props.label}</span>
      {props.children}
      {props.hint ? <small>{props.hint}</small> : null}
    </label>
  );
}

export function Badge(props: { tone?: string; children: ReactNode }) {
  return <span className={`badge ${props.tone ?? ''}`}>{props.children}</span>;
}

export function ErrorNotice(props: { error: unknown }) {
  if (!props.error) return null;
  const message =
    props.error instanceof Error ? props.error.message : 'Something went wrong. Please try again.';
  return (
    <div className="notice error row" role="alert" style={{ flexWrap: 'nowrap', gap: '0.6rem' }}>
      <CircleExclamationPoint aria-hidden="true" style={{ width: 16, height: 16, flex: 'none' }} />
      <span>{message}</span>
    </div>
  );
}

export function Loading(props: { what?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>Loading{props.what ? ` ${props.what}` : ''}…</span>
    </div>
  );
}

export function Empty(props: { children: ReactNode; icon?: LucideIcon; action?: ReactNode }) {
  return (
    <EmptyState icon={props.icon} action={props.action}>
      {props.children}
    </EmptyState>
  );
}

/** Copies a value, and says so — or says it couldn't, so a key shown once isn't lost silently. */
export function CopyButton(props: { value: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    let outcome: 'copied' | 'failed';
    try {
      if (!navigator.clipboard) throw new Error('No clipboard here');
      await navigator.clipboard.writeText(props.value);
      outcome = 'copied';
    } catch {
      outcome = 'failed';
    }
    setState(outcome);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), outcome === 'failed' ? 5000 : 1800);
  };
  return (
    <>
      <button type="button" className="secondary" onClick={() => void copy()}>
        {state === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {state === 'copied' ? 'Copied' : (props.label ?? 'Copy')}
      </button>
      {state === 'failed' ? (
        <span role="alert" className="small warn-text">
          Couldn’t copy: select the text and copy it yourself.
        </span>
      ) : null}
    </>
  );
}

/**
 * A confirm dialog that can ask the person to type a word first (deleting data). It's drawn into
 * <body>, outside the page's forms, so Enter in its box can't submit a form behind it (bot
 * settings once saved instead of deleting); Enter confirms once the word is typed. Its own title
 * id, so several dialogs on one page are each announced by their own title, and the action's
 * error is shown inside it — the page behind a modal is inert, so an error there goes unseen.
 */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** The button that changes nothing ("Keep it" beside "Cancel booking"). */
  cancelLabel?: string;
  typeToConfirm?: string;
  danger?: boolean;
  busy?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [typed, setTyped] = useState('');
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
    if (!props.open) setTyped('');
  }, [props.open]);
  const ready = !props.typeToConfirm || typed.trim().toLowerCase() === props.typeToConfirm;
  return createPortal(
    <dialog ref={ref} onCancel={props.onCancel} aria-labelledby={titleId}>
      <h2 id={titleId}>{props.title}</h2>
      <div className="stack">{props.children}</div>
      {props.typeToConfirm ? (
        <Field label={`Type “${props.typeToConfirm}” to confirm`}>
          <input
            type="text"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (ready && !props.busy) props.onConfirm();
            }}
            autoComplete="off"
          />
        </Field>
      ) : null}
      {props.open ? <ErrorNotice error={props.error} /> : null}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>
        <button type="button" className="secondary" onClick={props.onCancel}>
          {props.cancelLabel ?? 'Cancel'}
        </button>
        <button
          type="button"
          className={props.danger ? 'danger' : ''}
          disabled={!ready || props.busy}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}

/**
 * A modal with a form inside (add a booking, block time). Drawn into <body> like ConfirmDialog,
 * so Enter in it never submits a form behind it; titled by its own heading; Escape or the ×
 * closes it. What's inside is made afresh each time it opens.
 */
export function Dialog(props: {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  testId?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
  }, [props.open]);
  return createPortal(
    <dialog
      ref={ref}
      className={props.wide ? 'dialog-wide' : undefined}
      aria-labelledby={titleId}
      data-testid={props.testId}
      // Escape closes it in the browser; the page then catches up.
      onClose={() => {
        if (props.open) props.onClose();
      }}
    >
      <div className="dialog-head">
        <h2 id={titleId}>{props.title}</h2>
        <button type="button" className="ghost icon" aria-label="Close" onClick={props.onClose}>
          <X aria-hidden="true" />
        </button>
      </div>
      {props.open ? props.children : null}
    </dialog>,
    document.body,
  );
}

/**
 * Shown instead of a crashed page: what happened, and a way back. Without it, React Router's
 * default error screen replaced the whole dashboard (EC: a browser API that throws on one phone).
 */
export function RouteError() {
  const error = useRouteError();
  const message =
    error instanceof Error ? error.message : 'Something on this page stopped working.';
  return (
    <main className="narrow">
      <p className="brand">Replyo</p>
      <div className="card">
        <EmptyState
          level={1}
          icon={CircleExclamationPoint}
          title="Something went wrong"
          action={
            <button type="button" onClick={() => window.location.reload()}>
              Reload the page
            </button>
          }
        >
          {message}
        </EmptyState>
      </div>
    </main>
  );
}

/** The bot's face: its picture (https only) or its initials in its colour. */
export function BotAvatar(props: { name: string; appearance: Appearance; size?: number }) {
  const size = props.size ?? 36;
  const url = props.appearance.avatarUrl;
  return (
    <span
      className="avatar"
      style={{
        width: size,
        height: size,
        background: props.appearance.accentColor ?? '#4f46e5',
        fontSize: size / 2.6,
      }}
      aria-hidden="true"
    >
      {url && url.startsWith('https://') ? (
        <img src={url} alt="" referrerPolicy="no-referrer" />
      ) : (
        initials(props.name)
      )}
    </span>
  );
}

/** Only http and https links are ever made clickable, and they open safely. */
export function SafeLink(props: { href: string; children: ReactNode }) {
  let ok: boolean;
  try {
    ok = ['http:', 'https:'].includes(new URL(props.href).protocol);
  } catch {
    ok = false;
  }
  if (!ok) return <span>{props.children}</span>;
  return (
    <a href={props.href} target="_blank" rel="noopener noreferrer">
      {props.children}
    </a>
  );
}
