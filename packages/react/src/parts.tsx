'use client';

import type { ChatMessage, Source } from '@replyo/client';
import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useReplyoContext } from './context.js';
import { KIT_CSS, KIT_CSS_ID } from './styles.js';
import { darkModeCss, themeStyle } from './theme.js';
import { useReplyoChat } from './use-replyo-chat.js';

/** The class and inline variables that scope one kit element's theme. */
export function useThemeRoot(): {
  className: string;
  style: CSSProperties;
  styles: ReactNode;
} {
  const { theme, nonce } = useReplyoContext();
  const themeClass = `replyo-theme-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const dark = darkModeCss(themeClass, theme);
  return {
    className: themeClass,
    style: themeStyle(theme),
    styles: (
      <>
        {/* React 19 moves these to <head> and keeps one copy of each (by href). */}
        <style href={KIT_CSS_ID} precedence="default" nonce={nonce}>
          {KIT_CSS}
        </style>
        {dark ? (
          <style href={themeClass} precedence="default" nonce={nonce}>
            {dark}
          </style>
        ) : null}
      </>
    ),
  };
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
        aria-pressed={current === 'up'}
        onClick={() => press('up')}
      >
        <span aria-hidden="true">👍</span>
      </button>
      <button
        type="button"
        aria-label={strings.notHelpful}
        aria-pressed={current === 'down'}
        onClick={() => press('down')}
      >
        <span aria-hidden="true">👎</span>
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

function Composer({ autoFocus, disabled }: { autoFocus?: boolean; disabled?: boolean }) {
  const { strings } = useReplyoContext();
  const { send } = useReplyoChat();
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  useEffect(() => {
    if (autoFocus) input.current?.focus();
  }, [autoFocus]);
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
          // Enter sends; Shift+Enter is a new line; never while an IME is composing (Hindi).
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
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
      >
        {strings.send}
      </button>
    </form>
  );
}

const CloseIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

/** The chat itself: shared by <ChatPanel /> and <ChatBubble />'s window. */
export function PanelBody({
  showHeader = true,
  autoFocus,
  onClose,
  titleId,
}: {
  showHeader?: boolean;
  autoFocus?: boolean;
  onClose?: () => void;
  titleId?: string;
}) {
  const { strings } = useReplyoContext();
  const chat = useReplyoChat();
  const log = useRef<HTMLDivElement>(null);
  const name = chat.bot?.name ?? '';
  const visitorWrote = chat.messages.some((m) => m.author === 'visitor');

  // Follow new messages, unless the person scrolled up to read.
  const count = chat.messages.length;
  useEffect(() => {
    const element = log.current;
    if (!element) return;
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
    if (nearBottom || chat.messages.at(-1)?.author === 'visitor') {
      element.scrollTop = element.scrollHeight;
    }
  }, [count, chat.isTyping, chat.messages]);

  const fatal = chat.status === 'error' && !chat.botCheck;
  return (
    <div className="replyo-panel">
      {showHeader ? (
        <div className="replyo-header">
          <span className="replyo-avatar" aria-hidden="true">
            {(name.trim()[0] ?? '•').toUpperCase()}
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
      <div
        ref={log}
        className="replyo-log"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label={strings.chatWith(name)}
      >
        {chat.hasMore ? (
          <button
            type="button"
            className="replyo-older"
            disabled={chat.loadingOlder}
            onClick={() => void chat.loadOlder()}
          >
            {strings.loadOlder}
          </button>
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
      {chat.botCheck ? null : <Composer autoFocus={autoFocus} disabled={fatal} />}
    </div>
  );
}
