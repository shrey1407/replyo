import { useEffect, useRef, useState, type ReactNode } from 'react';
import { initials } from './format';
import type { Appearance } from './types';

/** Small building blocks. Everything shown is text: React escapes it, nothing is raw HTML. */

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
    <div className="notice error" role="alert">
      {message}
    </div>
  );
}

export function Loading(props: { what?: string }) {
  return <p className="muted">Loading{props.what ? ` ${props.what}` : ''}…</p>;
}

export function Empty(props: { children: ReactNode }) {
  return <p className="muted">{props.children}</p>;
}

/** Copies a value, and says so. */
export function CopyButton(props: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      onClick={() => {
        void navigator.clipboard?.writeText(props.value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied' : (props.label ?? 'Copy')}
    </button>
  );
}

/** A confirm dialog that can ask the person to type a word first (deleting data). */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  typeToConfirm?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
    if (!props.open) setTyped('');
  }, [props.open]);
  const ready = !props.typeToConfirm || typed.trim().toLowerCase() === props.typeToConfirm;
  return (
    <dialog ref={ref} onCancel={props.onCancel} aria-labelledby="confirm-title">
      <h2 id="confirm-title">{props.title}</h2>
      <div className="stack">{props.children}</div>
      {props.typeToConfirm ? (
        <Field label={`Type “${props.typeToConfirm}” to confirm`}>
          <input
            type="text"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
        </Field>
      ) : null}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>
        <button type="button" className="secondary" onClick={props.onCancel}>
          Cancel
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
    </dialog>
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
