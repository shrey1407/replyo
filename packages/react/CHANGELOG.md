# Changelog

All notable changes to `@replyo/react`. The package follows [semver](https://semver.org): a
breaking change needs a new major version, and anything removed is deprecated for one minor
version first, with a console warning.

## Unreleased

- A paused bot's chat says "This chat isn't available right now." (the new `unavailable`
  string) instead of an error.
- The row under an answer reads "From:" instead of "Sources:" (the `sources` string), and its
  labels say what people recognise: the question a Q&A pair answers, a web page's own title,
  a file's name without ".pdf" (D-121, done by the server; nothing to change in your app).

## 0.1.0 — 24 Nov 2026

First release.

- `ReplyoProvider`, `<ChatBubble />`, `<ChatPanel />` and the headless `useReplyoChat()`.
- `lightTheme()`, `darkTheme()` and `autoTheme()` with `accentColor`, `radius` and `fontStack`;
  every value is a `--replyo-*` CSS variable, and every class is `replyo-…`.
- English and Hindi, and any text can be overridden.
- Keyboard and screen-reader support; no animations with `prefers-reduced-motion`.
- Ready for Next.js (`"use client"`; nothing runs on the server).
