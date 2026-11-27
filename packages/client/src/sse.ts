import { errorFrom } from './http.js';

/** One Server-Sent Event. */
export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

/**
 * An incremental Server-Sent Events parser (the WHATWG rules: `field: value` lines, events end
 * with a blank line, `:` starts a comment, several `data:` lines join with newlines).
 */
export function createSseParser(onEvent: (event: SseEvent) => void) {
  let buffer = '';
  let data: string[] = [];
  let event = '';
  let id: string | undefined;
  const dispatch = () => {
    if (data.length > 0) onEvent({ id, event: event || 'message', data: data.join('\n') });
    data = [];
    event = '';
    id = undefined;
  };
  return (chunk: string) => {
    buffer += chunk;
    // A chunk can end between the \r and \n of one line break: wait for the next chunk.
    const held = buffer.endsWith('\r') ? '\r' : '';
    const lines = (held ? buffer.slice(0, -1) : buffer).split(/\r\n|\r|\n/);
    buffer = (lines.pop() ?? '') + held;
    for (const line of lines) {
      if (line === '') {
        dispatch();
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'event') event = value;
      else if (field === 'id' && !value.includes('\u0000')) id = value;
    }
  };
}

export type StreamResult = 'ended' | 'unsupported';

/**
 * Reads GET /v1/events with fetch (so the session can go in a header, which EventSource can't
 * do). Resolves when the server ends the stream; rejects with a ReplyoError for an error
 * response; 'unsupported' when this environment can't read a response as a stream.
 */
export async function readEventStream(options: {
  url: string;
  token: string;
  lastEventId?: string;
  fetch: typeof globalThis.fetch;
  signal: AbortSignal;
  onOpen: () => void;
  onEvent: (event: SseEvent) => void;
  /** Anything arrived, `: ping` comments included: the connection is still alive. */
  onChunk?: () => void;
}): Promise<StreamResult> {
  const response = await options.fetch(options.url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    signal: options.signal,
    headers: {
      accept: 'text/event-stream',
      authorization: `Bearer ${options.token}`,
      ...(options.lastEventId ? { 'last-event-id': options.lastEventId } : {}),
    },
  });
  if (!response.ok) throw await errorFrom(response);
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') return 'unsupported';
  options.onOpen();
  const parse = createSseParser(options.onEvent);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      options.onChunk?.();
      parse(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  return 'ended';
}
