# Replyo — Building Phases 3 and 5 in parallel

> 24 Nov 2026 · Your choice: two parallel tracks (D-058). This page is the agreement between
> them: who owns what, which numbers each may use, the contracts they share, and how they come
> back together. Read it before changing anything shared.

## The tracks

| | Track A — Phase 3 | Track B — Phase 5, backend |
|---|---|---|
| **Builds** | Everything in [PLAN.md](PLAN.md) Phase 3: chat API v1, the `web` channel, `pk_`/`sk_` keys, identity tokens, live events (SSE), abuse limits, `@replyo/client`, `@replyo/react`, the script-tag bubble, the shareable link page, the example shop | Phase 5's engine: tool calling in the answer step, the tools (D-015), the plugin interface and a sample plugin (D-048), order connectors (Shopify against a fake, order CSV, "your own API"), "Share my phone number" on Telegram (D-036), products, store hours, tickets, handoff triggers, lead capture and the owner's email |
| **Not this round** | Publishing to npm and making the repo public: both need your accounts, so the track prepares them (CI workflow, `npm publish --dry-run`, steps in the README) and you run them | Every screen: the team inbox, the leads list, browser notifications, photos in the inbox. They need the dashboard, so they come after Phase 4 |
| **Branch** | `phase-3-kit-web` | `phase-5-skills-backend` |
| **Starts from** | the `phases-3-5` branch: Phase 2 plus this preparation | the same |

Phase 4 (track C, the dashboard) starts later, once track A has settled how the API looks: the
dashboard is built on the kit and on track A's keys.

## Numbers each track may use

| | Migrations | Decisions | Threats (SECURITY.md) | Edge cases (EDGE_CASES.md) |
|---|---|---|---|---|
| Preparation (done) | 0010 | D-058 | — | — |
| Track A | from 0011, no gaps | D-060 – D-069 | T-60 – T-69 | new rows numbered from 60 within a section |
| Track C (later) | after A's | D-070 – D-079 | T-70 – T-79 | from 70 |
| Track B | from 0011, no gaps | D-080 – D-089 | T-80 – T-89 | from 80 |

Migrations must be numbered without gaps (the runner checks), so both tracks start at 0011. When
track B merges after track A, its migrations are renumbered to follow A's. To make that safe:
track B's migrations never depend on track A's tables, and code never mentions a migration
number. Track databases are throwaway, so renumbering them is safe.

## Who owns what

- **Track A:** the public chat routes in `apps/api` (in their own router files), the `web`
  adapter in `packages/channels`, delivery to web chats in `core/outbound`, new packages
  (`packages/client`, `packages/react`), the bubble and link-page app, the example shop, API
  keys and identity secrets.
- **Track B:** `core/ai/answer.ts` and `core/ai/prompt.ts` (the tool-calling loop and the tool
  rules), the tools, plugins and connectors, the Telegram share-phone keyboard, and the tables
  for products, orders, tickets and leads.
- **Shared, handle with care:** `core/ai/turn.ts` (track A may add only what the web channel
  needs; the rest is track B's), `packages/db/src/schema.ts`, `packages/core/src/index.ts`,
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
   are optional, and the kit ignores fields it doesn't know.
4. **The answer pipeline's entry point.** `composeAnswer(deps, input)` keeps working for
   `pnpm replyo ask` and `pnpm eval`; tools are added through the dependencies, so existing
   callers keep compiling.

## Working rules, the same for both

- **Tests:** `pnpm test`. Each worktree gets its own test database automatically
  (`replyo_test_<folder>_<hash>`, see `test/support.ts`); Redis is shared, with random queue
  prefixes. PostgreSQL and Redis come from the main checkout's Docker stack (ports 55432 and
  56379); if they're down, start only those: `docker compose up -d postgres redis`.
- **Don't** run `docker compose up` (the whole stack), `down` or `build` from a track: one
  stack runs at a time, on fixed ports. Full-stack checks happen after merging. Never prune
  Docker or delete Colima volumes: other projects keep data there.
- **Commits:** one per milestone on the track's branch; `gitleaks git --pre-commit --staged
  --redact --no-banner .` before each; never stage `.env`; no AI attribution in commit
  messages. Don't push and don't merge.
- **Keys and tokens** never go into chat or files; the existing scripts read them hidden.
- **Docs stay current:** DECISIONS (your number block), PLAN progress, ARCHITECTURE as built,
  README, EDGE_CASES and SECURITY.

## Coming back together

The main session merges, in this order: track A into `phases-3-5`, then (later) track C, then
track B, renumbering B's migrations, fixing what the merges break, and running the full stack.
Then each phase's "done when" list is checked, including the parts that need two tracks:

- Phase 4's test chat and publish screen (on track A's kit and keys);
- Phase 5's team inbox and leads list (on Phase 4's dashboard);
- order status for a logged-in user in the example shop (track A's identity, track B's tools).

When a track is merged, drop its test databases:
`DROP DATABASE replyo_test_<folder>_<hash>` (and `…_upgrade`).
