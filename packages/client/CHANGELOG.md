# Changelog

All notable changes to `@replyo/client`. The package follows [semver](https://semver.org): a
breaking change needs a new major version, and anything removed is deprecated for one minor
version first, with a console warning.

## Unreleased

- `getSession()`: chat on a session your own server started, instead of with a publishable
  key (the dashboard's test chat uses it). Called again when the session ends; nothing is
  stored. The `ServerSession` type describes what it returns.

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
