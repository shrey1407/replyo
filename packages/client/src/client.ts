import { ReplyoError } from './errors.js';
import { callApi, type HttpOptions } from './http.js';
import { readEventStream, type SseEvent } from './sse.js';
import { resolveStorage } from './storage.js';
import type { BotInfo, ChatMessage, ChatState, ServerSession, StorageLike } from './types.js';

/**
 * The framework-free chat client (D-052): sessions, sending with retries, history, live events
 * that resume after a dropped connection, and a queue while offline. It's a small store —
 * `getState()` and `subscribe()` — so any UI (React, Vue, Svelte, plain JavaScript, React
 * Native) can render it. Nothing happens until `start()`, so creating one on a server is safe.
 */

export interface ReplyoClientOptions {
  /** Where the chat API lives, e.g. https://api.your-replyo.example. */
  apiUrl: string;
  /** A publishable key (`pk_…`). Never a secret key: those are for servers. */
  publishableKey?: string;
  /** Replyo's own pages only (the shareable link): the bot's handle instead of a key. */
  bot?: string;
  /**
   * A session your own server started, instead of a key (Replyo's dashboard uses this for its
   * test chat). Called whenever a session is needed: first, and again when one expires.
   * Nothing is kept in storage.
   */
  getSession?: () => Promise<ServerSession>;
  /** A logged-in user: an identity token your server signed. */
  identityToken?: string | null;
  /**
   * Asked for a token when there is none yet, and again when one expires or is refused:
   * return a fresh token from your server, or null for an anonymous chat.
   */
  getIdentityToken?: () => Promise<string | null | undefined> | string | null | undefined;
  /** The person's language, e.g. "hi" or "en-IN". Defaults to the browser's. */
  locale?: string;
  /** Where the anonymous visitor's ID and session are kept. Default: localStorage; null: memory. */
  storage?: StorageLike | null;
  fetch?: typeof globalThis.fetch;
  /**
   * Retry and reconnect timing (tests make them short). `idleMs`: a live stream that sends
   * nothing for this long (the server pings every 15 s) is presumed dead and replaced.
   */
  timing?: {
    retryBaseMs?: number;
    retryMaxMs?: number;
    pollMs?: number;
    typingMs?: number;
    idleMs?: number;
  };
}

export interface ReplyoClient {
  getState: () => ChatState;
  subscribe: (listener: () => void) => () => void;
  /** Starts (or resumes) the chat: session, history, live events, the offline queue. */
  start: () => Promise<void>;
  /** Closes the live connection; `start()` picks up again. */
  stop: () => void;
  /** Sends a message. It shows at once (pending while offline) and is retried until saved. */
  send: (text: string) => ChatMessage;
  /** Tries a failed message again, with the same client ID. */
  retry: (clientMessageId: string) => void;
  /**
   * Loads the page before the oldest message. Rejects with the error if it couldn't (catch it
   * to offer "try again"); left uncaught (`void`) it is never an unhandled rejection.
   */
  loadOlder: () => Promise<void>;
  /**
   * The user logged in, logged out, or their token was refreshed. The same user keeps their
   * chat; anyone else starts a new one, and the previous person's messages are cleared.
   */
  identify: (token: string | null) => Promise<void>;
  /** The Turnstile token, after the person passed the bot check. */
  solveBotCheck: (turnstileToken: string) => Promise<void>;
  /**
   * 👍 ("up") or 👎 ("down") on one of the AI's answers (`payload.rateable`); null takes it
   * back. Shows at once; put back as it was if Replyo couldn't save it.
   */
  rate: (messageId: string, rating: 'up' | 'down' | null) => Promise<void>;
  destroy: () => void;
}

interface SessionResponse {
  token: string;
  expiresAt: string;
  identity: { kind: 'user' } | { kind: 'visitor'; visitorId: string; rejected?: string };
  bot: BotInfo;
}

interface HistoryResponse {
  messages: ServerMessage[];
  hasMore: boolean;
  lastEventId: string;
}

type ServerMessage = Omit<ChatMessage, 'status'>;

export const MAX_MESSAGE_LENGTH = 4000;

const INITIAL: ChatState = {
  status: 'idle',
  connection: 'idle',
  messages: [],
  isTyping: false,
  bot: null,
  identity: null,
  hasMore: false,
  loadingOlder: false,
  error: null,
  botCheck: null,
};

/** A random client message ID: 16 bytes, URL-safe. */
function randomId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Whose token this is, read (not verified) to tell a refresh from another user. */
function subjectOf(token: string | null | undefined): string | undefined {
  const part = token?.split('.')[1];
  if (!part) return undefined;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const sub = (JSON.parse(json) as { sub?: unknown }).sub;
    return typeof sub === 'string' || typeof sub === 'number' ? String(sub) : undefined;
  } catch {
    return undefined;
  }
}

const isOffline = () =>
  typeof navigator !== 'undefined' && 'onLine' in navigator && navigator.onLine === false;

/** Cancellable wait: resolves early when `wake()` is called (back online, or stopped). */
function createWaiter() {
  const wakers = new Set<() => void>();
  return {
    sleep(ms: number) {
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        wakers.add(done);
      });
    },
    wake() {
      for (const wake of [...wakers]) wake();
    },
  };
}

const sortByTime = (a: ChatMessage, b: ChatMessage) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;

export function createReplyoClient(options: ReplyoClientOptions): ReplyoClient {
  if (!options.apiUrl) throw new Error('Replyo: apiUrl is required.');
  if (!options.publishableKey && !options.bot && !options.getSession) {
    throw new Error('Replyo: pass a publishableKey (pk_…).');
  }
  if (options.publishableKey?.startsWith('sk_')) {
    throw new Error(
      'Replyo: that is a secret key. Use a publishable key (pk_…) in apps and browsers.',
    );
  }
  const http: HttpOptions = {
    apiUrl: options.apiUrl.replace(/\/+$/, ''),
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
  };
  const timing = {
    retryBaseMs: options.timing?.retryBaseMs ?? 1_000,
    retryMaxMs: options.timing?.retryMaxMs ?? 30_000,
    pollMs: options.timing?.pollMs ?? 4_000,
    typingMs: options.timing?.typingMs ?? 30_000,
    idleMs: options.timing?.idleMs ?? 45_000,
  };
  const storage = resolveStorage(options.storage);
  const scope = options.publishableKey ?? (options.bot ? `bot:${options.bot}` : 'server-session');
  const keys = { visitor: `replyo:${scope}:visitor`, session: `replyo:${scope}:session` };
  const locale =
    options.locale ?? (typeof navigator !== 'undefined' ? navigator.language : undefined);

  let state: ChatState = INITIAL;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<ChatState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  // Messages: what Replyo saved (sorted by time), then ours that it hasn't confirmed yet.
  const saved = new Map<string, ChatMessage>();
  let local: ChatMessage[] = [];
  /** Client IDs still to be sent, in order. */
  let outbox: string[] = [];
  const publish = () => set({ messages: [...[...saved.values()].sort(sortByTime), ...local] });

  let identityToken = options.identityToken ?? null;
  let identitySubject = subjectOf(identityToken);
  let session: { token: string; expiresAt: number } | null = null;
  let sessionPromise: Promise<string> | null = null;
  /**
   * Bumped by identify() when someone else starts (or stops) chatting: a session still being
   * started for the previous person is then dropped, never handed to the next one.
   */
  let person = 0;
  let turnstileToken: string | undefined;
  let lastEventId: string | undefined;
  let running = false;
  /** Bumped by stop() and by a change of user: work from an older generation stops. */
  let generation = 0;
  /** The open live stream: stop() aborts it to close it, the checks below to replace it. */
  let events: AbortController | null = null;
  /** When the live stream last sent anything, pings included. */
  let lastHeard = 0;
  let flushing = false;
  let typingTimer: ReturnType<typeof setTimeout> | undefined;
  const waiter = createWaiter();
  const onOnline = () => {
    if (state.connection === 'offline') set({ connection: 'reconnecting' });
    // A connection from before the network dropped rarely survives it: a new one resumes.
    events?.abort();
    waiter.wake();
  };
  const onOffline = () => set({ connection: 'offline' });
  const onVisible = () => {
    // Browsers slow down (or freeze) timers in background tabs, so the stream's watchdog may
    // not have run: back on screen, a stream that has gone quiet is replaced at once.
    if (
      document.visibilityState === 'visible' &&
      state.connection === 'live' &&
      Date.now() - lastHeard > timing.idleMs
    ) {
      events?.abort();
    }
  };

  const backoff = (attempt: number) =>
    Math.min(timing.retryBaseMs * 2 ** Math.max(0, attempt - 1), timing.retryMaxMs) *
    (1 + Math.random() * 0.2);

  // ---- Messages --------------------------------------------------------------------------
  function accept(message: ServerMessage) {
    saved.set(message.id, { ...message, status: 'sent', payload: message.payload ?? {} });
    if (message.clientMessageId) {
      const id = message.clientMessageId;
      local = local.filter((m) => m.clientMessageId !== id);
      outbox = outbox.filter((m) => m !== id);
    }
  }
  const setLocal = (clientMessageId: string, status: ChatMessage['status']) => {
    local = local.map((m) => (m.clientMessageId === clientMessageId ? { ...m, status } : m));
    publish();
  };

  // ---- Sessions ---------------------------------------------------------------------------
  async function freshIdentity(): Promise<string | null> {
    if (!options.getIdentityToken) return null;
    try {
      return (await options.getIdentityToken()) ?? null;
    } catch {
      return null;
    }
  }

  function storedSession(): { token: string; expiresAt: number } | null {
    try {
      const raw = storage.getItem(keys.session);
      const parsed = raw ? (JSON.parse(raw) as { token?: unknown; expiresAt?: unknown }) : null;
      if (
        typeof parsed?.token === 'string' &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > Date.now() + 60_000
      ) {
        return { token: parsed.token, expiresAt: parsed.expiresAt };
      }
    } catch {
      // unreadable: start a new one
    }
    return null;
  }

  async function createSession(): Promise<string> {
    // Each step counts only while the same person is chatting: if identify() switched to
    // someone else meanwhile, this start is dropped before it changes anything (EC-P12).
    const forPerson = person;
    const still = async <T>(step: Promise<T>): Promise<T> => {
      const result = await step;
      if (person !== forPerson) throw new ReplyoError('unknown', 'Someone else is chatting now.');
      return result;
    };
    if (options.getSession) {
      // Started by the app's own server: used as it is, never stored.
      const started = await still(options.getSession());
      session = { token: started.token, expiresAt: Date.parse(started.expiresAt) };
      set({ bot: started.bot, identity: 'visitor', botCheck: null });
      return started.token;
    }
    if (!identityToken && options.getIdentityToken) identityToken = await still(freshIdentity());
    identitySubject = subjectOf(identityToken);
    if (!identityToken) {
      // Anonymous: the same browser resumes its chat (EC-P07).
      const stored = storedSession();
      const bot = loadStoredBot();
      if (stored && bot) {
        session = stored;
        set({ bot, identity: 'visitor' });
        return stored.token;
      }
    }
    const request = async (token: string | null) =>
      callApi<SessionResponse>(http, 'POST', '/v1/sessions', {
        token: options.publishableKey,
        body: {
          ...(options.bot && !options.publishableKey ? { bot: options.bot } : {}),
          ...(storage.getItem(keys.visitor) ? { visitorId: storage.getItem(keys.visitor) } : {}),
          ...(token ? { identityToken: token } : {}),
          ...(locale ? { locale: locale.slice(0, 16) } : {}),
          ...(turnstileToken ? { turnstileToken } : {}),
        },
      });
    let response = await still(request(identityToken));
    // An expired or refused token: ask the app for a fresh one, once (EC-R10, EC-P04).
    if (response.identity.kind === 'visitor' && response.identity.rejected && identityToken) {
      const fresh = await still(freshIdentity());
      if (fresh && fresh !== identityToken) {
        identityToken = fresh;
        identitySubject = subjectOf(fresh);
        response = await still(request(fresh));
      }
    }
    turnstileToken = undefined;
    session = { token: response.token, expiresAt: Date.parse(response.expiresAt) };
    if (response.identity.kind === 'visitor') {
      storage.setItem(keys.visitor, response.identity.visitorId);
      // Only anonymous sessions are kept: a signed-in user's chat starts from their token.
      storage.setItem(keys.session, JSON.stringify(session));
      storage.setItem(`${keys.session}:bot`, JSON.stringify(response.bot));
    }
    set({ bot: response.bot, identity: response.identity.kind, botCheck: null });
    return response.token;
  }

  function loadStoredBot(): BotInfo | null {
    try {
      const raw = storage.getItem(`${keys.session}:bot`);
      return raw ? (JSON.parse(raw) as BotInfo) : null;
    } catch {
      return null;
    }
  }

  /** The current session's token, starting a session if needed. One start at a time. */
  function ensureSession(): Promise<string> {
    if (session && session.expiresAt > Date.now() + 30_000) return Promise.resolve(session.token);
    if (!sessionPromise) {
      const starting: Promise<string> = createSession().finally(() => {
        // Unless identify() has already put the next person's start in its place.
        if (sessionPromise === starting) sessionPromise = null;
      });
      sessionPromise = starting;
    }
    return sessionPromise;
  }

  function dropSession() {
    session = null;
    storage.removeItem(keys.session);
  }

  // ---- History ----------------------------------------------------------------------------
  async function loadHistory(gen: number) {
    const token = await ensureSession();
    const page = await callApi<HistoryResponse>(http, 'GET', '/v1/messages?limit=30', { token });
    if (gen !== generation) return;
    saved.clear();
    for (const message of page.messages) accept(message);
    lastEventId = page.lastEventId;
    set({ hasMore: page.hasMore });
    publish();
  }

  function loadOlder(): Promise<void> {
    const loading = loadOlderPage();
    // Often called from a button as `void loadOlder()`: the error is there for a caller that
    // catches it, and never becomes an unhandled rejection for one that doesn't.
    loading.catch(() => undefined);
    return loading;
  }

  async function loadOlderPage() {
    const oldest = [...saved.values()].sort(sortByTime)[0];
    if (!oldest || !state.hasMore || state.loadingOlder) return;
    const gen = generation;
    set({ loadingOlder: true });
    try {
      const token = await ensureSession();
      const page = await callApi<HistoryResponse>(
        http,
        'GET',
        `/v1/messages?limit=30&before=${encodeURIComponent(oldest.id)}`,
        { token },
      );
      // Stopped, or someone else is chatting now: this page belongs to the chat before.
      if (gen !== generation) return;
      for (const message of page.messages) accept(message);
      set({ hasMore: page.hasMore });
      publish();
    } catch (err) {
      if (gen !== generation) return;
      throw err;
    } finally {
      // After a stop, stop() has already ended this load (the next chat may have its own).
      if (gen === generation) set({ loadingOlder: false });
    }
  }

  // ---- Live events ------------------------------------------------------------------------
  function onEvent(event: SseEvent, gen: number) {
    if (gen !== generation) return;
    if (event.id) lastEventId = event.id;
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    switch (event.event) {
      case 'ready': {
        const position = (data as { lastEventId?: unknown }).lastEventId;
        if (!lastEventId && typeof position === 'string') lastEventId = position;
        return;
      }
      case 'message': {
        const message = data as ServerMessage;
        if (typeof message?.id !== 'string') return;
        accept(message);
        if (message.author !== 'visitor') stopTyping();
        publish();
        return;
      }
      case 'typing': {
        if ((data as { typing?: unknown }).typing === true) {
          set({ isTyping: true });
          clearTimeout(typingTimer);
          // If "typing… off" never comes (a worker died), it fades by itself.
          typingTimer = setTimeout(stopTyping, timing.typingMs);
        } else stopTyping();
        return;
      }
      case 'reset':
        // The server no longer has our position: PostgreSQL is the truth.
        lastEventId = undefined;
        return;
      default:
      // Events this version doesn't know are ignored (newer servers may send more).
    }
  }

  function stopTyping() {
    clearTimeout(typingTimer);
    if (state.isTyping) set({ isTyping: false });
  }

  async function runEvents(gen: number) {
    let attempt = 0;
    while (running && gen === generation) {
      if (isOffline()) {
        set({ connection: 'offline' });
        await waiter.sleep(timing.retryMaxMs);
        continue;
      }
      // This stream's own controller, so nothing can abort (or reuse) another run's stream.
      const stream = new AbortController();
      events = stream;
      // The server pings every 15 s. A connection can die without a word (a phone that
      // switched networks, a laptop that slept): after idleMs of silence it is replaced.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        lastHeard = Date.now();
        clearTimeout(watchdog);
        watchdog = setTimeout(() => stream.abort(), timing.idleMs);
      };
      try {
        if (!lastEventId) await loadHistory(gen);
        const token = await ensureSession();
        if (!running || gen !== generation) return;
        set({ connection: attempt === 0 ? 'connecting' : 'reconnecting' });
        const result = await readEventStream({
          url: `${http.apiUrl}/v1/events`,
          token,
          lastEventId,
          fetch: http.fetch,
          signal: stream.signal,
          onOpen: () => {
            attempt = 0;
            heard();
            set({ connection: 'live' });
          },
          onChunk: heard,
          onEvent: (event) => onEvent(event, gen),
        });
        if (result === 'unsupported') return runPolling(gen);
        // The server ended the stream (a restart, its time limit): pick up where we were.
        if (gen === generation && running) set({ connection: 'reconnecting' });
      } catch (err) {
        if (!running || gen !== generation) return;
        if (stream.signal.aborted) {
          // Replaced on purpose (gone quiet, back online, shown again): at once, resuming
          // from lastEventId, so nothing is missed.
          set({ connection: 'reconnecting' });
          attempt += 1;
          continue;
        }
        const error = err instanceof ReplyoError ? err : undefined;
        if (error?.code === 'session_expired' || error?.code === 'unauthorized') {
          dropSession();
          if (error.code === 'unauthorized' && attempt > 2) return fail(error);
        } else if (error && !error.retryable && error.code !== 'unknown') {
          return fail(error);
        }
        set({ connection: 'reconnecting' });
        attempt += 1;
        await waiter.sleep(error?.retryAfterMs ?? backoff(attempt));
        continue;
      } finally {
        clearTimeout(watchdog);
      }
      attempt += 1;
      await waiter.sleep(Math.min(backoff(attempt), 2_000));
    }
  }

  /** For environments that can't read a stream (some React Native setups): check every few seconds. */
  async function runPolling(gen: number) {
    set({ connection: 'polling' });
    while (running && gen === generation) {
      await waiter.sleep(timing.pollMs);
      if (!running || gen !== generation) return;
      try {
        const token = await ensureSession();
        const page = await callApi<HistoryResponse>(http, 'GET', '/v1/messages?limit=30', {
          token,
        });
        if (gen !== generation) return;
        for (const message of page.messages) accept(message);
        publish();
      } catch (err) {
        if (err instanceof ReplyoError && err.code === 'session_expired') dropSession();
      }
    }
  }

  function fail(error: ReplyoError) {
    if (error.code === 'bot_check_required' || error.code === 'bot_check_failed') {
      const siteKey = error.details.siteKey;
      set({
        status: 'error',
        connection: 'idle',
        error,
        botCheck: typeof siteKey === 'string' ? { siteKey } : null,
      });
      return;
    }
    // A paused bot (a draft, an account that is closing) isn't an error: it's unavailable.
    const status = error.code === 'bot_unavailable' ? 'unavailable' : 'error';
    set({ status, connection: 'idle', error });
  }

  // ---- Sending ----------------------------------------------------------------------------
  async function flush(gen: number) {
    if (flushing) return;
    flushing = true;
    try {
      let attempt = 0;
      while (running && gen === generation && outbox.length > 0) {
        const clientMessageId = outbox[0]!;
        const message = local.find((m) => m.clientMessageId === clientMessageId);
        if (!message) {
          outbox.shift();
          continue;
        }
        if (isOffline()) {
          setLocal(clientMessageId, 'pending');
          await waiter.sleep(timing.retryMaxMs);
          continue;
        }
        setLocal(clientMessageId, 'sending');
        try {
          const token = await ensureSession();
          await callApi(http, 'POST', '/v1/messages', {
            token,
            body: { text: message.text, clientMessageId },
          });
          if (gen !== generation) return;
          outbox = outbox.filter((id) => id !== clientMessageId);
          // Saved by Replyo; its own copy replaces this one when it arrives.
          if (local.some((m) => m.clientMessageId === clientMessageId)) {
            setLocal(clientMessageId, 'sent');
          }
          attempt = 0;
        } catch (err) {
          if (gen !== generation) return;
          const error = err instanceof ReplyoError ? err : new ReplyoError('unknown', String(err));
          if (error.code === 'session_expired') {
            dropSession();
            continue;
          }
          if (!error.retryable) {
            outbox = outbox.filter((id) => id !== clientMessageId);
            setLocal(clientMessageId, 'failed');
            // Paused while chatting: the whole chat is unavailable, not just this message.
            set(error.code === 'bot_unavailable' ? { status: 'unavailable', error } : { error });
            continue;
          }
          // Offline, or the service is busy: keep it, and try again with the same ID (EC-R05).
          setLocal(clientMessageId, 'pending');
          attempt += 1;
          await waiter.sleep(error.retryAfterMs ?? backoff(attempt));
        }
      }
    } finally {
      flushing = false;
    }
  }

  function send(text: string): ChatMessage {
    const trimmed = text.trim();
    if (!trimmed) throw new ReplyoError('invalid_request', 'The message is empty.');
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      throw new ReplyoError(
        'invalid_request',
        `Messages can be up to ${MAX_MESSAGE_LENGTH} characters.`,
      );
    }
    const clientMessageId = randomId();
    const message: ChatMessage = {
      id: `local:${clientMessageId}`,
      clientMessageId,
      author: 'visitor',
      text: trimmed,
      createdAt: new Date().toISOString(),
      status: isOffline() || !running ? 'pending' : 'sending',
      payload: {},
    };
    local = [...local, message];
    outbox = [...outbox, clientMessageId];
    publish();
    if (running) void flush(generation);
    return message;
  }

  function retry(clientMessageId: string) {
    const message = local.find((m) => m.clientMessageId === clientMessageId);
    if (!message || message.status !== 'failed') return;
    outbox = [...outbox, clientMessageId];
    setLocal(clientMessageId, 'pending');
    if (running) void flush(generation);
  }

  // ---- Lifecycle --------------------------------------------------------------------------
  async function start() {
    if (running) return;
    running = true;
    const gen = generation;
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', onOnline);
      globalThis.addEventListener('offline', onOffline);
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    set({ status: 'starting', error: null });
    try {
      await ensureSession();
      if (gen !== generation) return;
      await loadHistory(gen);
      if (gen !== generation) return;
      set({ status: 'ready' });
    } catch (err) {
      if (gen !== generation) return;
      running = false;
      const error = err instanceof ReplyoError ? err : new ReplyoError('unknown', String(err));
      if (error.retryable) {
        // No connection yet: keep the chat usable and try again in the background.
        running = true;
        set({ status: 'ready', connection: 'offline' });
      } else {
        return fail(error);
      }
    }
    void runEvents(gen);
    void flush(gen);
  }

  function stop() {
    running = false;
    generation += 1;
    events?.abort();
    events = null;
    waiter.wake();
    stopTyping();
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', onOnline);
      globalThis.removeEventListener('offline', onOffline);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisible);
    }
    // An older page still on its way is dropped when it arrives (see loadOlderPage).
    if (state.connection !== 'idle' || state.loadingOlder) {
      set({ connection: 'idle', loadingOlder: false });
    }
  }

  async function identify(token: string | null) {
    const subject = subjectOf(token);
    if (token && subject && subject === identitySubject) {
      // A refreshed token for the same user: their chat carries on.
      identityToken = token;
      return;
    }
    if (token === identityToken) return;
    // Someone else, or nobody: a new chat. The previous person's messages never show (EC-P12).
    const wasRunning = running;
    stop();
    if (!token && identityToken) {
      // Logged out: this device gets a fresh anonymous visitor too.
      storage.removeItem(keys.visitor);
    }
    identityToken = token;
    identitySubject = subject;
    // A session still being started was for the previous person: dropped, not waited for.
    person += 1;
    sessionPromise = null;
    dropSession();
    saved.clear();
    local = [];
    outbox = [];
    lastEventId = undefined;
    set({ ...INITIAL });
    if (wasRunning) await start();
  }

  async function rate(messageId: string, rating: 'up' | 'down' | null) {
    const message = saved.get(messageId);
    if (!message?.payload.rateable) return;
    const before = message.payload.rating ?? null;
    const show = (value: 'up' | 'down' | null) => {
      const current = saved.get(messageId);
      if (!current) return;
      const { rating: _old, ...rest } = current.payload;
      saved.set(messageId, { ...current, payload: value ? { ...rest, rating: value } : rest });
      publish();
    };
    show(rating);
    try {
      const token = await ensureSession();
      await callApi(http, 'POST', `/v1/messages/${encodeURIComponent(messageId)}/feedback`, {
        token,
        body: { rating },
      });
    } catch (err) {
      show(before);
      throw err;
    }
  }

  async function solveBotCheck(token: string) {
    turnstileToken = token;
    set({ botCheck: null, error: null });
    stop();
    await start();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    stop,
    send,
    retry,
    loadOlder,
    identify,
    solveBotCheck,
    rate,
    destroy() {
      stop();
      listeners.clear();
    },
  };
}
