# @replyo/react

A complete, themeable chat for your React app, talking to a [Replyo](../../README.md) bot — the
way RainbowKit does wallets. Drop in `<ChatBubble />` or `<ChatPanel />`, or build your own
design on `useReplyoChat()`.

```bash
npm install @replyo/react
```

React 19 or newer. Works with Next.js (the components are marked `"use client"`, and nothing
chat-related runs on the server).

## Five minutes to a working chat

You need your Replyo API's address and the bot's **publishable key** (`pk_…`), with your site's
origin on the bot's allowed list:

```bash
pnpm replyo keys:create my-bot --type publishable
pnpm replyo web:origins my-bot --add http://localhost:5173
```

Then wrap your app and drop in a component:

```tsx
import { ChatBubble, ReplyoProvider } from '@replyo/react';

export function App() {
  return (
    <ReplyoProvider apiUrl="http://localhost:3000" publishableKey="pk_…">
      <YourApp />
      <ChatBubble />
    </ReplyoProvider>
  );
}
```

`<ChatBubble />` is a launcher in the corner that opens a chat window (full screen on phones).
`<ChatPanel />` is the same chat inline: it fills its container, so give that a height.

## Themes

```tsx
import { autoTheme, darkTheme, lightTheme } from '@replyo/react';

<ReplyoProvider theme={lightTheme({ accentColor: '#0f766e', radius: 'large', fontStack: 'rounded' })} …>
```

`autoTheme()` follows the device's light or dark setting. Every value is a `--replyo-*` CSS
variable on the kit's own elements, every class starts with `replyo-`, and there are no global
styles: your CSS and the kit's never mix. A site with a strict Content-Security-Policy can pass
a `nonce` for the kit's `<style>` elements.

## Logged-in users

Your server signs a short identity token with the bot's identity secret
(`pnpm replyo identity:rotate my-bot`), and the chat follows the user across devices:

```tsx
<ReplyoProvider
  apiUrl={API}
  publishableKey="pk_…"
  getIdentityToken={() => fetch('/api/replyo-token').then((r) => (r.ok ? r.text() : null))}
>
```

On your server (Node 20+, edge runtimes):

```ts
import { signIdentityToken } from '@replyo/client/server';

const token = await signIdentityToken({ id: user.id, email: user.email }, process.env.REPLYO_IDENTITY_SECRET!);
```

Any JWT library works too: HS256, `{ sub, email?, phone?, name?, exp }`, at most an hour. The
kit asks `getIdentityToken()` again when a token expires. When another user logs in, pass their
token (`identityToken`): they get their own chat, and the previous person's messages are cleared.

## Your own design

```tsx
import { useReplyoChat } from '@replyo/react';

function MyChat() {
  const { messages, send, isTyping, status, error } = useReplyoChat();
  // render messages[i].text as text — never as HTML
}
```

## Languages

`locale="hi"` shows the kit in Hindi; English is the default. Override any text with
`strings={{ placeholder: 'Ask us anything…' }}`.

## Accessibility

New messages are announced through an ARIA live region; everything works with a keyboard
(Enter sends, Shift+Enter adds a line, Escape closes the bubble and returns the focus); and
there are no animations when the device asks for reduced motion.

MIT licensed.
