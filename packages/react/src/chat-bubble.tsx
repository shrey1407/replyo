'use client';

import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useReplyoContext } from './context.js';
import { PanelBody, useDraft, useThemeRoot } from './parts.js';
import { useReplyoChat } from './use-replyo-chat.js';

export interface ChatBubbleProps {
  /** Start open. */
  defaultOpen?: boolean;
  /** Control it yourself, with onOpenChange. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  position?: 'bottom-right' | 'bottom-left';
  className?: string;
  style?: CSSProperties;
}

const ChatIcon = () => (
  <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6A.5.5 0 0 1 5 19.2V16h0a1 1 0 0 1-1-1z"
      fill="currentColor"
    />
  </svg>
);

const CloseIcon = () => (
  <svg width="22" height="22" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

/**
 * A launcher in the corner that opens the chat in a small window (full screen on phones, where
 * the launcher steps aside for the window's own close button). Escape closes it and puts the
 * focus back on the launcher; what was being written stays for next time; replies that arrive
 * while it is closed show as a count.
 */
export function ChatBubble({
  defaultOpen = false,
  open: controlled,
  onOpenChange,
  position = 'bottom-right',
  className,
  style,
}: ChatBubbleProps) {
  const root = useThemeRoot();
  const { strings } = useReplyoContext();
  const chat = useReplyoChat();
  const draft = useDraft();
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const open = controlled ?? uncontrolled;
  const launcher = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const windowId = useId();
  const titleId = useId();

  const setOpen = (next: boolean) => {
    refocus.current = !next;
    if (controlled === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  // Closed from the chat: the focus goes back to the launcher once it shows again (on phones
  // it is hidden while the window is open).
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    launcher.current?.focus();
  }, [open]);

  // Replies that arrived while closed. What the chat holds when it (re)starts is history, not
  // news: the count starts once it is ready.
  const replies = chat.messages.filter((m) => m.author !== 'visitor').length;
  const seen = useRef<number | null>(null);
  if (chat.status !== 'ready') seen.current = null;
  else if (open || seen.current === null) seen.current = replies;
  const unread = open || seen.current === null ? 0 : Math.max(0, replies - seen.current);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  return (
    <div
      className={`replyo-root replyo-bubble-root ${root.className}${className ? ` ${className}` : ''}`}
      data-position={position}
      data-open={open ? '' : undefined}
      style={{ ...root.style, ...style }}
    >
      {root.styles}
      {open ? (
        <div className="replyo-window" id={windowId} role="dialog" aria-labelledby={titleId}>
          <PanelBody autoFocus titleId={titleId} onClose={() => setOpen(false)} draft={draft} />
        </div>
      ) : null}
      <button
        ref={launcher}
        type="button"
        className="replyo-launcher"
        aria-expanded={open}
        aria-controls={open ? windowId : undefined}
        aria-label={open ? strings.closeChat : strings.openChat}
        onClick={() => setOpen(!open)}
      >
        {open ? <CloseIcon /> : <ChatIcon />}
        {unread > 0 ? (
          <span className="replyo-badge" aria-label={strings.newMessages(unread)}>
            {unread}
          </span>
        ) : null}
      </button>
    </div>
  );
}
