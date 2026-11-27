# Replyo — Building Phases 3, 4 and 5 in parallel

> 24 Nov 2026 · Your choice: parallel tracks (D-058, D-059). This page is the agreement between
> them: who owns what, which numbers each may use, the contracts they share, and how they come
> back together. Read it before changing anything shared.

## The tracks

| | Track A — Phase 3 | Track C — Phase 4 | Track B — Phase 5, backend |
|---|---|---|---|
| **Builds** | Everything in [PLAN.md](PLAN.md) Phase 3: chat API v1, the `web` channel, `pk_`/`sk_` keys, identity tokens, live events (SSE), abuse limits, `@replyo/client`, `@replyo/react`, the script-tag bubble, the shareable link page, the example shop | Phase 4's dashboard: sign-in by invitation, roles, sessions, CSRF, rate limits, the audit log; the dashboard API and live updates; the bot builder (create from a type, content with progress and errors, settings); conversations; the gap list; costs; connecting Telegram and WhatsApp; privacy (notice page, delete my data, retention purge, export) | Phase 5's engine: tool calling in the answer step, the tools (D-015), the plugin interface and a sample plugin (D-048), order connectors (Shopify against a fake, order CSV, "your own API"), "Share my phone number" on Telegram (D-036), products, store hours, tickets, handoff triggers, lead capture and the owner's email |
| **Not this round** | Publishing to npm and making the repo public: both need your accounts, so the track prepares them (CI workflow, `npm publish --dry-run`, steps in the README) and you run them | The parts built on track A: the builder's test chat (the kit's `<ChatPanel />`) and the web publish options (script tag, link and QR code, React snippet, API keys). The track leaves clear places for them | Every screen: the team inbox, the leads list, browser notifications, photos in the inbox. They live in the dashboard, so they come after tracks C and B merge |
| **Branch** | `phase-3-kit-web` | `phase-4-dashboard` | `phase-5-skills-backend` |
| **Starts from** | `phases-3-5` at d2508b9 | `phases-3-5` with this page's update | `phases-3-5` at d2508b9 |

## Numbers each track may use

| | Migrations | Decisions | Threats (SECURITY.md) | Edge cases (EDGE_CASES.md) |
|---|---|---|---|---|
| Preparation (done) | 0010 | D-058, D-059 | — | — |
| Track A | from 0011, no gaps | D-060 – D-069 | T-60 – T-69 | new rows numbered from 60 within a section |
| Track C | from 0011, no gaps | D-070 – D-079 | T-70 – T-79 | from 70 |
| Track B | from 0011, no gaps | D-080 – D-089 | T-80 – T-89 | from 80 |

Migrations must be numbered without gaps (the runner checks), so every track starts at 0011.
When merging, track C's migrations are renumbered to follow track A's, then track B's to follow
track C's. To make that safe: a track's migrations never depend on another track's tables, and
code never mentions a migration number. Track databases are throwaway, so renumbering is safe.

## Who owns what

- **Track A:** the public chat API in `apps/api` (its own router files, mounted under `/v1`),
  the `web` adapter in `packages/channels`, delivery to web chats in `core/outbound`, new
  packages (`packages/client`, `packages/react`), the bubble and link-page app, the example shop,
  API keys and identity secrets.
- **Track C:** `apps/dashboard`; the dashboard API in its own router files in `apps/api`,
  mounted under `/api`; sign-in, roles and invitations; live updates (Socket.IO); the audit log;
  the privacy jobs (erasure, retention purge, export); invitation commands for the command line.
- **Track B:** `core/ai/answer.ts` and `core/ai/prompt.ts` (the tool-calling loop and the tool
  rules), the tools, plugins and connectors, the Telegram share-phone keyboard, and the tables
  for products, orders, tickets and leads.
- **Shared, handle with care:** `core/ai/turn.ts` (track A may add only what the web channel
  needs; the rest is track B's), `apps/api/src/app.ts` and `apps/api/src/index.ts` (mount
  lines only: A mounts `/v1`, C mounts `/api` and Socket.IO), `apps/worker/src/jobs.ts`
  (registering new jobs), `packages/db/src/schema.ts`, `packages/core/src/index.ts`,
  `packages/config/src/schema.ts`, `core/texts.ts`, `apps/migrate/src/manage.ts`,
  `docker-compose.yml`, the README and the docs. **Append; don't reorder, rename or reformat**
  what's there. New command-line commands go in a new file of your own, hooked into
  `manage.ts` with the smallest possible change. In the docs, add your own sections.

## Contracts the tracks share

1. **Who a customer is** (`core/identity.ts`, migration 0010). A verified phone lives on the
   contact as `phone_e164` + `phone_verified_at`, a verified email as `email` +
   `email_verified_at`. `verifiedIdentityOf(contact)` returns only what a channel vouched for.
   - WhatsApp writes the sender's number (already built).
   - Telegram writes the phone from "Share my phone number", the sender's own contact card only
     (track B, D-036).
   - The web writes it from the signed identity token: the contact becomes `user:<id>`, and the
     token's phone or email is saved as verified (track A). Anonymous web visitors are
     `visitor:<random id>`.
   - Order tools trust `verifiedIdentityOf` and nothing else. With no verified identity, they
     answer: on Telegram, ask to share the phone; on an anonymous web chat, "please log in, or
     continue on WhatsApp" (track B writes these replies).
2. **One AI path for every channel.** Web messages arrive like webhooks: checked, saved, then
   queued, and the AI turn answers them (ARCHITECTURE §2). The api never calls the AI. Track A
   doesn't change the answer pipeline; track B doesn't change how any channel receives or
   delivers.
3. **Reply messages.** `payload.sources` (title, url, page) stays as it is. New `payload` fields
   are optional, and the kit and the dashboard ignore fields they don't know.
4. **The answer pipeline's entry point.** `composeAnswer(deps, input)` keeps working for
   `pnpm replyo ask` and `pnpm eval`; tools are added through the dependencies, so existing
   callers keep compiling.
5. **Deleting a person's data** (track C owns the erasure job). Every table that holds what a
   person said or gave — messages, leads, tickets and the like — links to their contact or
   conversation with `ON DELETE CASCADE`, or is added to the erasure list in track C's code with
   a comment. Track B's new tables follow this, so erasure keeps working after the merge.

## Working rules, the same for every track

- **Tests:** `pnpm test`. Each worktree gets its own test database automatically
  (`replyo_test_<folder>_<hash>`, see `test/support.ts`); Redis is shared, with random queue
  prefixes. PostgreSQL and Redis come from the main checkout's Docker stack (ports 55432 and
  56379); if they're down, start only those: `docker compose up -d postgres redis`.
- **Running an app** (a dev server, Playwright): the main checkout's stack holds ports 3000,
  3001, 4010 and 5173. Use your own range — track A 3100–3199, track C 3200–3299, track B
  3300–3399 — and your own databases (`<your test database>_e2e_web` for the web chat's
  Playwright stack, `…_e2e_dash` for the dashboard's), never `replyo`. Mailpit is
  shared: SMTP on 1025, its web page on 8025.
- **Don't** run `docker compose up` (the whole stack), `down` or `build` from a track: one
  stack runs at a time, on fixed ports. Full-stack checks happen after merging. Never prune
  Docker or delete Colima volumes: other projects keep data there.
- **Commits:** one per milestone on the track's branch; `gitleaks git --pre-commit --staged
  --redact --no-banner .` before each; never stage `.env`; no AI attribution in commit
  messages. Don't push and don't merge into other branches.
- **Keys and tokens** never go into chat or files; the existing scripts read them hidden.
- **Docs stay current:** DECISIONS (your number block), PLAN progress, ARCHITECTURE as built,
  README, EDGE_CASES and SECURITY.

## Coming back together

The main session merges into `phases-3-5`, in this order: track A, then track C (its
migrations renumbered to follow A's), then track B (renumbered to follow C's). It fixes what the
merges break and runs the full stack. Then each phase's "done when" list is checked, including
the parts that need two tracks:

- Phase 4's test chat and the web publish options (on track A's kit and keys);
- Phase 5's team inbox and leads list (in track C's dashboard, on track B's engine);
- order status for a logged-in user in the example shop (track A's identity, track B's tools);
- deleting a person's data across every track's tables (contract 5).

When a track is merged, drop its databases: `DROP DATABASE replyo_test_<folder>_<hash>` (and
`…_upgrade`, `…_e2e_web`, `…_e2e_dash`).

## How the merge went (25 Nov 2026)

All three tracks are merged into `phases-3-5`, in the agreed order: track A (3efddc3), track C
(bfc72b1, and its review fixes in aa39393), then track B (a5b43ec). Migrations now run 0011
(A), 0012–0013 (C), 0014–0016 (B) and 0017 (made at the merge).

What the merge found, and what changed:

- **Types:** track C's dashboard knew only Telegram and WhatsApp; track A added the `web`
  channel. The type check caught it. The dashboard now labels a bot's "Web chat", and each
  bot's privacy page explains the web chat when the bot has one.
- **Two names clashed in `@replyo/core`:** `normalizeEmail` (track C's throws on a bad address,
  track B's returns nothing) — C's is exported as `normalizeInvitationEmail`; `Mailer` (track
  C's sends and closes, track B's only sends) — B's is now `AlertMailer`.
- **Order of messages:** two rows made in the same millisecond could swap places in lists
  sorted by ID. IDs now count up within a millisecond (D-027).
- **Security, older than the tracks:** the lookups across accounts were executable by every
  database role, despite the revokes. Migration 0017 fixes it, with a catalog test
  (SECURITY.md §10).
- **Contract 5, deleting a person:** the erasure job now also deletes a web visitor's raw
  messages and the imported orders matching the person's verified phone or email. Deleting a
  bot revokes its API keys, ends its web chats and removes its identity secrets (EC-Q06).
- **The lockfile** was regenerated with `pnpm install`, never merged by hand.

Left as they are, on purpose:

- Two proxy settings: `TRUST_PROXY_HOPS` for the web chat (`/v1`, `/c/`, reached directly;
  only the builder's test chat comes through the dashboard's nginx) and `TRUSTED_PROXY_HOPS`
  for the dashboard's `/api` (behind that nginx). Both are right today because different
  proxies stand in front; they could become one setting if everything ever sits behind one load
  balancer. Production must set both on purpose (27 Nov 2026).
- Two SMTP senders: the dashboard's (invitations, password resets) and the worker's (owner
  alerts). Same `SMTP_URL` and `EMAIL_FROM`; they can share one later.

The parts that needed two tracks were built right after the merge, on 25 Nov 2026: Phase 4's
test chat and web publish options (D-100 – D-102), Phase 5's team inbox, leads list and
customers' photos (D-103 – D-105), order status for a logged-in customer in the example shop,
and a lead from a link page. Each phase's "done when" list in [PLAN.md](PLAN.md) says what is
proven, and what only you can still do.
