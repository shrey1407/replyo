# Changelog

All notable changes to `@replyo/client`. The package follows [semver](https://semver.org): a
breaking change needs a new major version, and anything removed is deprecated for one minor
version first, with a console warning.

## Unreleased

- `getSession()`: chat on a session your own server started, instead of with a publishable
  key (the dashboard's test chat uses it). Called again when the session ends; nothing is
  stored. The `ServerSession` type describes what it returns.
- A paused bot (or a draft, or an account that is closing): `status: 'unavailable'` with the
  new error code `bot_unavailable`, when the chat starts or when a message is refused.
- Live events notice a connection that died without a word: after 45 s with nothing from the
  server (it pings every 15 s; `timing.idleMs`), when the device is back online, or when a tab
  that was quiet in the background is shown again, the stream is replaced and resumes with
  `Last-Event-ID`.
- `identify()` while a session is still starting: the start is dropped and the new person
  gets their own session (before, they could end up on the previous person's).
- `loadOlder()` still rejects when a page can't be loaded, but a `void loadOlder()` is never an
  unhandled rejection; a page that arrives after `identify()` or `stop()` is dropped.

## 0.1.0 — 24 Nov 2026

First release.

- `createReplyoClient()`: sessions with a publishable key, anonymous visitors remembered per
  browser, logged-in users from your server's identity token (refreshed through
  `getIdentityToken()`).
- Sending with a client message ID, retried until saved — offline included.
- History with paging; live replies and "typing…" over Server-Sent Events that resume with
  `Last-Event-ID`, and a polling fallback where streams can't be read.
- The bot check (Cloudflare Turnstile) when a bot is under attack.
- `@replyo/client/server`: `signIdentityToken()` for your server (Web Crypto).
