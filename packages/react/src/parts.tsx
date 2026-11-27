'use client';

import type { ChatMessage, Source } from '@replyo/client';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useReplyoContext } from './context.js';
import { KIT_CSS, KIT_CSS_ID } from './styles.js';
import { themeCss, themeStyle } from './theme.js';
import { useReplyoChat } from './use-replyo-chat.js';

/** The class and the variables that scope one kit element's theme. */
export function useThemeRoot(): {
  className: string;
  style: CSSProperties;
  styles: ReactNode;
} {
  const { theme, nonce } = useReplyoContext();
  const themeClass = `replyo-theme-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  // autoTheme(): light and dark both in a stylesheet (inline variables would beat dark mode's).
  // A single-mode theme: inline variables.
  const css = themeCss(themeClass, theme);
  return {
    className: themeClass,
    style: css ? {} : themeStyle(theme),
    styles: (
      <>
        {/* React 19 moves these to <head> and keeps one copy of each (by href). */}
        <style href={KIT_CSS_ID} precedence="default" nonce={nonce}>
          {KIT_CSS}
        </style>
        {css ? (
          <style href={themeClass} precedence="default" nonce={nonce}>
            {css}
          </style>
        ) : null}
      </>
    ),
  };
}

/**
 * Calls `onRestart` each time the chat starts over: for someone else (another login, or logged
 * out) or after a bot check. Read from the client as it happens, since React may render only
 * the state after it.
 */
function useChatRestart(onRestart: () => void) {
  const { client } = useReplyoContext();
  const callback = useRef(onRestart);
  callback.current = onRestart;
  useEffect(() => {
    let previous = client.getState().status;
    return client.subscribe(() => {
      const { status } = client.getState();
      if (status === 'starting' && previous !== 'starting') callback.current();
      previous = status;
    });
  }, [client]);
}

/** Where a chat keeps the message being written while its window is closed. */
export interface Draft {
  current: string;
}

/**
 * A chat's draft, kept by its root so it survives the bubble's window closing and opening
 * again (the field keeps its own state too, so typing re-renders only the field). When the chat
 * starts over it is emptied: the next person never sees the last one's unsent words (EC-P12).
 */
export function useDraft(): Draft {
  const draft = useRef('');
  useChatRestart(() => {
    draft.current = '';
  });
  return draft;
}

const URL_PATTERN = /(https?:\/\/[^\s<>"'`]+)/g;

/**
 * A message's text, always as text (T-35): React escapes it, and only http(s) addresses become
 * links — opened in a new tab, with no access back to this page.
 */
export function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_PATTERN);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return <Fragment key={i}>{part}</Fragment>;
        const [, url = part, trailing = ''] = /^(.*?)([.,;:!?)\]]*)$/.exec(part) ?? [];
        return (
          <Fragment key={i}>
            <a href={url} target="_blank" rel="noopener noreferrer nofollow">
              {url}
            </a>
            {trailing}
          </Fragment>
        );
      })}
    </>
  );
}

/* The kit's few icons, drawn here: nothing to download, and they take the text's colour. */

function ThumbIcon({ down }: { down?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        transform={down ? 'rotate(180 12 12)' : undefined}
        d="M7 10v11M7 10l4-7a2.2 2.2 0 0 1 2.2 2.7L12.6 9H19a2 2 0 0 1 2 2.3l-1.3 7.5a2.5 2.5 0 0 1-2.5 2.2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z"
      />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6V10l12.1 2-12.1 2z" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M3 3l10 10M13 3L3 13"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Sources({ sources }: { sources: Source[] }) {
  const { strings } = useReplyoContext();
  return (
    <ul className="replyo-sources" aria-label={strings.sources}>
      <li aria-hidden="true">{strings.sources}:</li>
      {sources.map((source, i) => {
        const label = `${source.title}${source.page ? ` (${strings.page(source.page)})` : ''}`;
        return (
          <li key={i}>
            {source.url && /^https?:\/\//i.test(source.url) ? (
              <a href={source.url} target="_blank" rel="noopener noreferrer nofollow">
                {label}
              </a>
            ) : (
              label
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 👍/👎 under the AI's answers: pressing the same one again takes it back. */
function Rating({ message }: { message: ChatMessage }) {
  const { strings } = useReplyoContext();
  const { rate } = useReplyoChat();
  const current = message.payload.rating;
  const press = (value: 'up' | 'down') => {
    // A rating that couldn't be saved is simply shown as it was before.
    rate(message.id, current === value ? null : value).catch(() => undefined);
  };
  return (
    <span className="replyo-rate" data-testid="replyo-rating">
      <button
        type="button"
        aria-label={strings.helpful}
        title={strings.helpful}
        aria-pressed={current === 'up'}
        onClick={() => press('up')}
      >
        <ThumbIcon />
      </button>
      <button
        type="button"
        aria-label={strings.notHelpful}
        title={strings.notHelpful}
        aria-pressed={current === 'down'}
        onClick={() => press('down')}
      >
        <ThumbIcon down />
      </button>
    </span>
  );
}

function Message({ message, botName }: { message: ChatMessage; botName: string }) {
  const { strings } = useReplyoContext();
  const { retry } = useReplyoChat();
  const who =
    message.author === 'visitor'
      ? strings.you
      : message.author === 'agent'
        ? strings.team
        : botName;
  const sources = message.author !== 'visitor' ? message.payload.sources : undefined;
  return (
    <div
      className="replyo-row"
      data-author={message.author}
      data-status={message.status}
      data-testid="replyo-message"
    >
      {message.author === 'agent' ? (
        <span className="replyo-label" aria-hidden="true">
          {strings.team}
        </span>
      ) : null}
      <div className="replyo-bubble">
        <span className="replyo-sr-only">{who}: </span>
        <Linkified text={message.text} />
      </div>
      {sources && sources.length > 0 ? <Sources sources={sources} /> : null}
      {message.author === 'bot' && message.payload.rateable ? <Rating message={message} /> : null}
      {message.status === 'sending' ? <span className="replyo-meta">{strings.sending}</span> : null}
      {message.status === 'pending' ? <span className="replyo-meta">{strings.pending}</span> : null}
      {message.status === 'failed' ? (
        <span className="replyo-meta" data-failed="">
          {strings.failed}{' '}
          <button
            type="button"
            className="replyo-link-button"
            onClick={() => message.clientMessageId && retry(message.clientMessageId)}
          >
            {strings.retry}
          </button>
        </span>
      ) : null}
    </div>
  );
}

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(
    element: HTMLElement,
    options: { sitekey: string; callback: (token: string) => void },
  ): string;
  remove(widgetId: string): void;
}

let turnstileLoading: Promise<TurnstileApi> | undefined;
function loadTurnstile(): Promise<TurnstileApi> {
  const existing = (globalThis as { turnstile?: TurnstileApi }).turnstile;
  if (existing) return Promise.resolve(existing);
  turnstileLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => {
      const api = (globalThis as { turnstile?: TurnstileApi }).turnstile;
      if (api) resolve(api);
      else reject(new Error('Turnstile did not load'));
    };
    script.onerror = () => {
      turnstileLoading = undefined;
      reject(new Error('Turnstile did not load'));
    };
    document.head.appendChild(script);
  });
  return turnstileLoading;
}

/** Cloudflare Turnstile, shown only while the bot is under attack (D-065). */
function BotCheck({ siteKey }: { siteKey: string }) {
  const { strings } = useReplyoContext();
  const { solveBotCheck } = useReplyoChat();
  const container = useRef<HTMLDivElement>(null);
  const solve = useRef(solveBotCheck);
  solve.current = solveBotCheck;
  useEffect(() => {
    let widget: string | undefined;
    let cancelled = false;
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled || !container.current) return;
        widget = turnstile.render(container.current, {
          sitekey: siteKey,
          callback: (token) => void solve.current(token),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (widget !== undefined)
        (globalThis as { turnstile?: TurnstileApi }).turnstile?.remove(widget);
    };
  }, [siteKey]);
  return (
    <div className="replyo-check" role="group" aria-label={strings.botCheck}>
      <p>{strings.botCheck}</p>
      <div ref={container} />
    </div>
  );
}

function Composer({
  autoFocus,
  disabled,
  draft,
}: {
  autoFocus?: boolean;
  disabled?: boolean;
  draft: Draft;
}) {
  const { strings } = useReplyoContext();
  const { send } = useReplyoChat();
  const [text, setShown] = useState(draft.current);
  const setText = (value: string) => {
    draft.current = value;
    setShown(value);
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  useEffect(() => {
    if (autoFocus) input.current?.focus();
  }, [autoFocus]);
  // A chat that starts over (for someone else, EC-P12) starts with an empty field.
  useChatRestart(() => setText(''));
  const submit = () => {
    if (!text.trim() || disabled) return;
    try {
      send(text);
      setText('');
    } catch {
      // empty or too long: the field stays as it is
    }
    input.current?.focus();
  };
  return (
    <form
      className="replyo-composer"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        submit();
      }}
    >
      <label htmlFor={id} className="replyo-sr-only">
        {strings.inputLabel}
      </label>
      <textarea
        id={id}
        ref={input}
        className="replyo-input"
        value={text}
        rows={Math.min(5, Math.max(1, text.split('\n').length))}
        maxLength={4000}
        placeholder={strings.placeholder}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          // Enter sends; Shift+Enter is a new line. Never while an IME is composing (Hindi):
          // Safari sends the Enter that confirms a composition after it ends, as key code 229.
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <button
        type="submit"
        className="replyo-send"
        disabled={disabled || !text.trim()}
        aria-label={strings.send}
        title={strings.send}
      >
        <SendIcon />
      </button>
    </form>
  );
}

const keyOf = (message: ChatMessage | undefined) =>
  message && (message.clientMessageId ?? message.id);

/** The chat itself: shared by <ChatPanel /> and <ChatBubble />'s window. */
export function PanelBody({
  showHeader = true,
  autoFocus,
  onClose,
  titleId,
  draft,
}: {
  showHeader?: boolean;
  autoFocus?: boolean;
  onClose?: () => void;
  titleId?: string;
  draft: Draft;
}) {
  const { strings } = useReplyoContext();
  const chat = useReplyoChat();
  const log = useRef<HTMLDivElement>(null);
  const [olderFailed, setOlderFailed] = useState(false);
  const name = chat.bot?.name ?? '';
  const visitorWrote = chat.messages.some((m) => m.author === 'visitor');
  const online = chat.connection === 'live' || chat.connection === 'polling';

  // Follow the conversation while the person is at its end, however tall the new message;
  // once they scroll up to read, stay where they are. "At the end" is noted as they scroll,
  // because after a long reply has been added it is too late to measure.
  const stuck = useRef(true);
  const shown = useRef<{ first?: string; last?: string; height: number }>({ height: 0 });
  const firstKey = keyOf(chat.messages[0]);
  const lastKey = keyOf(chat.messages.at(-1));
  const lastAuthor = chat.messages.at(-1)?.author;
  useLayoutEffect(() => {
    const element = log.current;
    if (!element) return;
    const before = shown.current;
    if (before.first !== undefined && before.first !== firstKey && before.last === lastKey) {
      // Earlier messages came in above: the ones being read stay where they were.
      element.scrollTop += element.scrollHeight - before.height;
      stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
    } else if (stuck.current || (lastKey !== before.last && lastAuthor === 'visitor')) {
      element.scrollTop = element.scrollHeight;
      stuck.current = true;
    }
    shown.current = { first: firstKey, last: lastKey, height: element.scrollHeight };
  });
  const onScroll = () => {
    const element = log.current;
    if (element) {
      stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
    }
  };

  const loadOlder = () => {
    setOlderFailed(false);
    chat.loadOlder().catch(() => setOlderFailed(true));
  };

  const fatal = chat.status === 'error' && !chat.botCheck;
  // A paused bot: said calmly, in the kit's own words (not the server's, not an error).
  const unavailable = chat.status === 'unavailable';
  return (
    <div className="replyo-panel">
      {showHeader ? (
        <div className="replyo-header">
          <span className="replyo-avatar" aria-hidden="true" data-online={online ? '' : undefined}>
            {(Array.from(name.trim())[0] ?? '•').toUpperCase()}
          </span>
          <span className="replyo-title" id={titleId}>
            {name || '…'}
          </span>
          {onClose ? (
            <button
              type="button"
              className="replyo-close"
              aria-label={strings.closeChat}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          ) : null}
        </div>
      ) : null}
      {chat.connection === 'offline' ? (
        <div className="replyo-banner" role="status">
          {strings.offline}
        </div>
      ) : chat.connection === 'reconnecting' ? (
        <div className="replyo-banner" role="status">
          {strings.reconnecting}
        </div>
      ) : null}
      {fatal ? (
        <div className="replyo-banner" role="alert">
          {chat.error?.message ?? strings.error}
        </div>
      ) : null}
      {unavailable ? (
        <div className="replyo-banner" role="status">
          {strings.unavailable}
        </div>
      ) : null}
      <div
        ref={log}
        className="replyo-log"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label={strings.chatWith(name)}
        onScroll={onScroll}
      >
        {chat.hasMore ? (
          <div className="replyo-older">
            <button type="button" disabled={chat.loadingOlder} onClick={loadOlder}>
              {strings.loadOlder}
            </button>
            {olderFailed ? (
              <span className="replyo-meta" data-failed="">
                {strings.error}
              </span>
            ) : null}
          </div>
        ) : null}
        {chat.bot && chat.messages.length === 0 ? (
          <div className="replyo-row" data-author="bot">
            <div className="replyo-bubble">
              <Linkified text={chat.bot.greeting ?? strings.greeting(name)} />
            </div>
          </div>
        ) : null}
        {chat.messages.map((message) => (
          <Message key={message.clientMessageId ?? message.id} message={message} botName={name} />
        ))}
        {chat.isTyping ? (
          <div className="replyo-typing" role="status">
            <span className="replyo-sr-only">{strings.typing(name)}</span>
            <span className="replyo-dot" aria-hidden="true" />
            <span className="replyo-dot" aria-hidden="true" />
            <span className="replyo-dot" aria-hidden="true" />
          </div>
        ) : null}
      </div>
      {chat.botCheck ? <BotCheck siteKey={chat.botCheck.siteKey} /> : null}
      {!visitorWrote && chat.bot ? (
        // The AI and privacy notice, above the input, before the first message (§18.10).
        <p className="replyo-notice">
          {strings.notice(name)}{' '}
          {/^https?:\/\//i.test(chat.bot.privacyUrl) ? (
            <a href={chat.bot.privacyUrl} target="_blank" rel="noopener noreferrer">
              {strings.privacy}
            </a>
          ) : null}
        </p>
      ) : null}
      {chat.botCheck ? null : (
        <Composer autoFocus={autoFocus} disabled={fatal || unavailable} draft={draft} />
      )}
    </div>
  );
}
