# @replyo/client

The framework-free client for [Replyo](../../README.md) chatbots: sessions, sending with
retries, history, live events that resume after a dropped connection, and a queue while
offline. Use it from plain JavaScript, Vue, Svelte or React Native — or use
[`@replyo/react`](../react/README.md), which is built on it.

```bash
npm install @replyo/client
```

```ts
import { createReplyoClient } from '@replyo/client';

const chat = createReplyoClient({ apiUrl: 'https://api.your-replyo.example', publishableKey: 'pk_…' });

chat.subscribe(() => {
  const { messages, isTyping, connection, error } = chat.getState();
  render(messages); // show message.text as text, never as HTML
});

await chat.start();
chat.send('Do you ship to Pune?');
```

- **State:** `status`, `connection` (`live`, `reconnecting`, `offline`, `polling`), `messages`
  (oldest first; the visitor's own show at once as `sending`, `pending` while offline,
  `failed` if refused), `isTyping`, `bot`, `identity`, `hasMore`, `error`, `botCheck`.
- **Sending:** each message gets a client ID; retries reuse it, so the same message is never
  saved twice. Offline, messages wait and go out when the device is back.
- **Live events:** read with `fetch` (the session goes in a header), resumed with
  `Last-Event-ID`; where a response can't be read as a stream, the client checks the history
  every few seconds instead.
- **Logged-in users:** pass `identityToken`, or `getIdentityToken()` to fetch a fresh one from
  your server when needed; `chat.identify(token | null)` when the user changes.
- **The bot check:** when `botCheck` is set, show Cloudflare Turnstile with its `siteKey` and
  pass the token to `chat.solveBotCheck(token)`.
- **Storage:** the anonymous visitor's ID lives in `localStorage`. Pass `storage` for another
  synchronous store (on React Native, MMKV for example), or `null` to keep it in memory.
- **A session your server started:** instead of a key, pass `getSession()`, returning
  `{ token, expiresAt, bot }` from your own server; it's called again when the session ends,
  and nothing is stored. Replyo's dashboard uses this for its test chat.

On your server only, `@replyo/client/server` signs identity tokens:

```ts
import { signIdentityToken } from '@replyo/client/server';
const token = await signIdentityToken({ id: user.id, phone: user.phone }, process.env.REPLYO_IDENTITY_SECRET!);
```

MIT licensed.
