import type { QueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';

/**
 * Live updates (D-020): the server sends hints — "sources changed", "a message arrived" — and
 * the page refetches what it shows. A hint never carries data, so a missed one costs nothing:
 * after any reconnect, everything on screen is fetched again (EC-G09).
 */

const REFRESH: Record<string, string[]> = {
  'source.updated': ['sources', 'bots', 'faqs'],
  // The website card too: its link and QR code carry the handle, and it says whether it's live.
  'bot.updated': ['bots', 'bot', 'channels', 'web'],
  'gap.updated': ['gaps'],
  'conversation.updated': ['conversations', 'messages', 'conversation', 'inbox', 'work', 'leads'],
  'message.updated': ['messages', 'conversations', 'inbox', 'work'],
  // The inbox's saved replies: the reply box's "/" list and the page that edits them.
  'saved-reply.updated': ['saved-replies'],
  // A booking made, held, approved, cancelled or blocked, or the setup changed: the day grid,
  // the Bookings tab, and the free times "Add booking" offers. Also sent when Razorpay is
  // connected or disconnected for advances (the Payments card, and the warnings on services),
  // and when the account's WhatsApp templates for bookings change (every bot's Bookings tab).
  'booking.updated': [
    'bookings',
    'booking-setup',
    'booking-slots',
    'booking-payments',
    'booking-templates',
  ],
};

export function connectLive(
  queryClient: QueryClient,
  onStatus: (connected: boolean) => void,
): () => void {
  // Same origin, WebSocket only (no sticky sessions needed, D-020). The cookie goes along.
  const socket = io({ path: '/socket.io', transports: ['websocket'] });
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // A burst of hints (a file being read, a busy chat) becomes one refetch.
  const refresh = (keys: string[]) => {
    keys.forEach((key) => pending.add(key));
    timer ??= setTimeout(() => {
      for (const key of pending) void queryClient.invalidateQueries({ queryKey: [key] });
      pending.clear();
      timer = undefined;
    }, 250);
  };
  for (const [event, keys] of Object.entries(REFRESH)) socket.on(event, () => refresh(keys));

  let everConnected = false;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const reconnectSoon = (delayMs: number) => {
    if (closed || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (!closed) socket.connect();
    }, delayMs);
  };
  socket.on('connect', () => {
    failures = 0;
    onStatus(true);
    if (everConnected) void queryClient.invalidateQueries();
    everConnected = true;
  });
  socket.on('disconnect', (reason) => {
    onStatus(false);
    // The server ended it (a password change, a session ended elsewhere): try again once. A
    // session that is really over is refused at the handshake, and that is the end of it.
    if (reason === 'io server disconnect') reconnectSoon(1_000);
  });
  socket.on('connect_error', (err) => {
    onStatus(false);
    // A refusal from the server's handshake stops socket.io's own retries for good. "Signed out"
    // is final; anything else (the database or Redis busy for a moment) is tried again, backing
    // off up to half a minute, so live updates come back without a reload.
    if (socket.active || err.message === 'signed_out') return;
    failures += 1;
    reconnectSoon(Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5)));
  });

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    if (retry) clearTimeout(retry);
    socket.disconnect();
  };
}
