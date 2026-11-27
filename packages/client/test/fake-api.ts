/**
 * A fake chat API for the kit's tests: the same routes and shapes as `/v1`, in memory, with
 * controls to drop the network, end live streams, and send events.
 */

interface FakeMessage {
  id: string;
  author: 'visitor' | 'bot' | 'agent';
  text: string;
  createdAt: string;
  clientMessageId?: string;
  payload: Record<string, unknown>;
}

interface Stream {
  token: string;
  lastEventId?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
}

export interface FakeApiOptions {
  /** Reply automatically to each visitor message (echo, typing, then a bot reply). */
  autoReply?: boolean;
}

export class FakeChatApi {
  readonly requests: {
    method: string;
    path: string;
    body?: Record<string, unknown>;
    headers: Record<string, string>;
  }[] = [];
  readonly messages: FakeMessage[] = [];
  /** Every event ever sent, in order: what Last-Event-ID resumes from. */
  readonly log: { id: string; event: string; data: unknown }[] = [];
  readonly streams = new Set<Stream>();
  online = true;
  /** Responses to force on the next calls to a path (status and body). */
  readonly forced = new Map<
    string,
    { status: number; body: unknown; headers?: Record<string, string> }[]
  >();
  validTokens = new Set<string>();
  /** Identity tokens the fake treats as valid; anything else is "expired". */
  goodIdentityTokens = new Set<string>();
  /** Every session started, in order: whose it is. */
  readonly sessions: { token: string; user: boolean }[] = [];
  streaming = true;
  private seq = 0;
  private eventSeq = 0;
  private readonly held = new Map<string, Promise<void>[]>();

  constructor(private readonly options: FakeApiOptions = {}) {}

  bot = {
    name: 'Kurta Corner',
    handle: 'kurta-corner',
    greeting: null as string | null,
    language: 'auto' as const,
    handoff: true,
    privacyUrl: 'https://replyo.example/privacy',
    appearance: {},
  };

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    // Like the network: never synchronous.
    await Promise.resolve();
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const body =
      typeof init.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    this.requests.push({
      method: init.method ?? 'GET',
      path: url.pathname + url.search,
      body,
      headers,
    });
    if (!this.online) throw new TypeError('Failed to fetch');
    const gate = this.held.get(url.pathname)?.shift();
    if (gate) await gate;
    const forced = this.forced.get(url.pathname)?.shift();
    if (forced) return json(forced.status, forced.body, forced.headers);
    const token = headers.authorization?.replace(/^Bearer /, '');
    switch (`${init.method ?? 'GET'} ${url.pathname}`) {
      case 'POST /v1/sessions':
        return this.session(body ?? {});
      case 'POST /v1/messages':
        if (!token || !this.validTokens.has(token)) return json(401, { error: 'session_expired' });
        return this.receive(body ?? {});
      case 'GET /v1/messages': {
        if (!token || !this.validTokens.has(token)) return json(401, { error: 'session_expired' });
        const before = url.searchParams.get('before');
        const limit = Number(url.searchParams.get('limit') ?? 30);
        let list = [...this.messages].reverse();
        if (before) list = list.slice(list.findIndex((m) => m.id === before) + 1);
        return json(200, {
          messages: list.slice(0, limit),
          hasMore: list.length > limit,
          lastEventId: this.log.at(-1)?.id ?? '0-0',
        });
      }
      case 'GET /v1/events':
        if (!token || !this.validTokens.has(token)) return json(401, { error: 'session_expired' });
        return this.events(token, headers['last-event-id'], init.signal ?? undefined);
      default:
        return json(404, { error: 'not_found' });
    }
  };

  private session(body: Record<string, unknown>) {
    const token = `ses_${'s'.repeat(39)}${String((this.seq += 1)).padStart(4, '0')}`;
    this.validTokens.add(token);
    const identityToken = body.identityToken as string | undefined;
    const user = identityToken && this.goodIdentityTokens.has(identityToken);
    this.sessions.push({ token, user: Boolean(user) });
    return json(201, {
      token,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      identity: user
        ? { kind: 'user' }
        : {
            kind: 'visitor',
            visitorId:
              (body.visitorId as string | undefined) ?? `visitor-${'v'.repeat(16)}${this.seq}`,
            ...(identityToken ? { rejected: 'expired' } : {}),
          },
      bot: this.bot,
    });
  }

  private receive(body: Record<string, unknown>) {
    const clientMessageId = String(body.clientMessageId);
    if (!this.messages.some((m) => m.clientMessageId === clientMessageId)) {
      const message = this.add({ author: 'visitor', text: String(body.text), clientMessageId });
      if (this.options.autoReply) {
        queueMicrotask(() => {
          this.emit('message', message);
          this.emit('typing', { typing: true });
          this.reply(`(mock AI) You said: ${String(body.text)}`);
          this.emit('typing', { typing: false });
        });
      }
    }
    return json(202, { clientMessageId, status: 'accepted' });
  }

  add(
    message: Omit<FakeMessage, 'id' | 'createdAt' | 'payload'> & {
      payload?: Record<string, unknown>;
    },
  ) {
    const stored: FakeMessage = {
      payload: {},
      ...message,
      id: `m-${String((this.seq += 1)).padStart(6, '0')}`,
      createdAt: new Date(Date.now() + this.seq).toISOString(),
    };
    this.messages.push(stored);
    return stored;
  }

  /** A bot reply, saved and sent live. */
  reply(text: string, payload: Record<string, unknown> = {}) {
    const message = this.add({ author: 'bot', text, payload });
    this.emit('message', message);
    return message;
  }

  emit(event: string, data: unknown) {
    const id = `${1_700_000_000_000 + (this.eventSeq += 1)}-0`;
    this.log.push({ id, event, data });
    for (const stream of this.streams)
      write(stream, `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** The server's keep-alive comment (every 15 s in production). */
  ping() {
    for (const stream of this.streams) write(stream, ': ping\n\n');
  }

  /** The next request to this path waits on the network until released (to stage races). */
  hold(path: string): () => void {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held.set(path, [...(this.held.get(path) ?? []), gate]);
    return release;
  }

  /** Ends every open stream, as a server restart would. */
  endStreams() {
    for (const stream of this.streams) stream.controller.close();
    this.streams.clear();
  }

  private events(token: string, lastEventId: string | undefined, signal?: AbortSignal) {
    if (!this.streaming)
      return new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    let stream!: Stream;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = { token, lastEventId, controller };
        this.streams.add(stream);
        write(
          stream,
          `event: ready\ndata: ${JSON.stringify({ lastEventId: lastEventId ?? this.log.at(-1)?.id ?? '0-0' })}\n\n`,
        );
        if (lastEventId) {
          const at = this.log.findIndex((e) => e.id === lastEventId);
          if (at < 0 && this.log.length > 0) {
            write(stream, 'event: reset\ndata: {}\n\n');
            controller.close();
            this.streams.delete(stream);
            return;
          }
          for (const e of this.log.slice(at + 1)) {
            write(stream, `id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
          }
        }
      },
      cancel: () => void this.streams.delete(stream),
    });
    signal?.addEventListener('abort', () => {
      this.streams.delete(stream);
      try {
        stream.controller.error(new DOMException('aborted', 'AbortError'));
      } catch {
        // already closed
      }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  requestsTo(method: string, path: string) {
    return this.requests.filter((r) => r.method === method && r.path.split('?')[0] === path);
  }
}

const encoder = new TextEncoder();
function write(stream: Stream, text: string) {
  try {
    stream.controller.enqueue(encoder.encode(text));
  } catch {
    // closed
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
