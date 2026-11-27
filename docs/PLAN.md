# Replyo — Project Plan

> **Every question, answered.**
> Plan v1.3 · 24 Nov 2026 · Status: **Phase 2 built (24 Nov 2026), waiting for its real-AI eval
> run. Phases 3, 4 and 5 built (25 Nov 2026): in parallel tracks, merged, then joined — see
> [TRACKS.md](TRACKS.md) (D-058, D-059). Left for you: publishing the kit on npm, an order
> check on your own phone, and the real-AI eval.**
> v1.1: Telegram is now a second channel, and all live testing happens on Telegram (your
> addition of 24 Nov 2026 — see the addendum in [BRIEF.md](BRIEF.md)).
> v1.2: Replyo is open source under the MIT license — a personal project for your resume, with
> a live demo. A chat widget for businesses' own websites and apps joins WhatsApp and Telegram
> (Phase 3). Order data comes from Shopify, an order CSV or the business's own API (your
> additions of 24 Nov 2026 — see Addendum 2 in [BRIEF.md](BRIEF.md)).
> v1.3: Replyo is a **chatbot builder**. Anyone makes a bot from their own content — a Q&A bot,
> customer care, lead capture, or one from scratch — and puts it on a website, a shareable link,
> Telegram, WhatsApp, or inside their own app with a RainbowKit-style React kit. Customer care
> becomes one bot type among four (your additions of 24 Nov 2026 — see Addendum 3 in
> [BRIEF.md](BRIEF.md)).

Start here. This file is the map; the other docs go deeper.

| Doc | What's inside |
|---|---|
| [BRIEF.md](BRIEF.md) | Your original brief, unchanged, plus your later additions |
| **PLAN.md** (this file) | Big picture, phases, "done" checklists, risks, open questions |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How it works inside: message flow, queues, AI pipeline, channels, data model, real-time, AWS |
| [SECURITY.md](SECURITY.md) | Threats and defences, privacy law (DPDP) and platform terms, incident plan |
| [EDGE_CASES.md](EDGE_CASES.md) | 270+ edge cases: what happens, which phase handles it, how it is tested |
| [DECISIONS.md](DECISIONS.md) | Every big design choice: options, pick, why — your interview notes |

---

## 1. Replyo in one minute

Replyo lets anyone — a shop, a coaching institute, a clinic, a creator, a developer — **build an
AI chatbot from their own content and put it anywhere**.

1. **Pick a type.** A *Q&A bot* answers from your content: FAQs, courses, docs, events.
   *Customer care* adds handing chats to your team, a shared inbox, tickets and order status.
   *Lead capture* adds collecting interested people's names and phone numbers. Or *start from
   scratch* with your own instructions. A type only decides which skills start switched on;
   every bot runs on the same engine (D-050).
2. **Feed it.** Write instructions, paste text, add Q&A pairs, upload PDF, Word or CSV files, or
   give a website link.
3. **Make it yours and test it.** Name, avatar, colours, tone, language and greeting, then a
   test chat before it goes live.
4. **Put it anywhere** (D-052):
   - a chat bubble on any website, with one line of code;
   - a shareable link: the bot's own chat page, so no website is needed;
   - a Telegram bot or a WhatsApp number;
   - inside a developer's own app with the React kit: ready-made chat components and themes,
     the way RainbowKit works for wallets — or the logic alone, with their own design;
   - the API, for servers and everything else.

What happens when someone writes to a bot — *"bhaiya COD milega?"*:

1. The message arrives: Telegram and Meta call Replyo's webhooks; the bubble, the link and the
   kit call the chat API. Replyo checks it's genuine, **saves it**, and only then says "got it".
2. A background worker waits ~2 seconds in case more messages are coming, then searches that
   bot's own content.
3. The AI writes a short reply **in the person's language and style** (Hinglish here), using only
   that content — or says it doesn't know and shares the owner's contact. Replyo sends it back
   through the same channel, usually within 10 seconds.
4. Skills add more. A customer-care bot can look up an order (only the customer's own) or hand
   the chat to a person, who replies from the team inbox. A lead-capture bot can ask for a phone
   number, with consent.
5. The owner sees every conversation, what the bot couldn't answer, and the cost in ₹.

On Telegram, every bot first asks for an **Agree** tap: Telegram's rules say messages may only go
to an AI after people explicitly agree. On WhatsApp and the web, a short AI and privacy notice
comes first.

Replyo is **open source** (MIT): anyone can read the code and run the whole system with one
command (D-046).

## 2. The big picture

```mermaid
flowchart LR
    C1["Person on WhatsApp"] <--> M["Meta WhatsApp Cloud API"]
    C2["Person on Telegram"] <--> TG["Telegram Bot API"]
    C3["Person on a website, a shareable link, or a developer's app"] <-->|chat API: HTTPS + live events| API
    M -->|signed webhook| API["Replyo API"]
    TG -->|webhook with secret header| API
    API -->|save first| DB[("PostgreSQL + pgvector")]
    API -->|then queue a job| Q[("Redis + BullMQ")]
    Q --> W["Workers + channel adapters"]
    W <-->|read and write| DB
    W <-->|understand and answer| LLM["LLM provider"]
    W <-->|order status, customer-care bots| SH["Shopify, order CSV or the owner's own API"]
    W -->|send reply| M
    W -->|send reply| TG
    W -->|live events| Q
    Q -->|pub/sub| API
    API <-->|REST + WebSocket| D["Builder dashboard - React"]
    D --- T["Owner and team"]
```

Five ideas carry the whole design:

- **Save first, work later.** The webhook only verifies, saves and queues. Slow work (AI,
  sending) happens in background workers, so a crash never loses a message.
- **Safe to repeat.** Every step can run twice without a double effect (idempotency),
  because retries and duplicates *will* happen.
- **Walls between accounts.** Every row has a `tenant_id`, and the database itself
  (Row-Level Security) blocks cross-account access — even if our code has a bug.
- **One core, many channels.** WhatsApp, Telegram and the web (bubble, link, kit and API) each
  get a thin adapter that translates; everything else — saving, retries, AI, handoff,
  analytics — is shared and tested once.
- **One engine, many bot types.** A bot type is a preset that switches skills on or off, not a
  separate product. What every bot needs is built once (D-050).

## 3. Rules we never break

1. **Never lose a customer message.** It is saved before we say "received". Every message
   ends up answered, handed to a human, or visibly flagged as failed — never silently dropped.
2. **Never mix accounts' data.** Enforced by code *and* by the database, and tested on
   every commit.
3. **The AI never makes things up.** Q&A, customer-care and lead bots answer only from their
   owner's content, or say "I'm not sure" and share the owner's contact — or offer a person,
   when the bot has one. Only start-from-scratch bots may use general knowledge.
4. **Security and privacy from day one** — not bolted on in Phase 7.
5. **Anything can crash at any moment, and the system heals itself.**
6. **No secrets in code.** All configuration comes from environment variables, checked at
   startup.
7. **Every phase ships with tests** — webhook, queue and tenant isolation above all.
8. **Every message costs something.** WhatsApp charges per delivered reply (since 1 Oct 2026)
   and every AI reply costs tokens on either app, so we never send a message that isn't needed.
9. **Each app's rules are our rules.** Meta's and Telegram's terms are part of the security
   model: breaking them could get every bot on that app banned.

## 4. What I changed or added to your brief (and why)

| # | Change | Why |
|---|---|---|
| 1 | Added **Phase 0 — Foundations** | Repo, Docker Compose, config, masked logging, database safety (RLS), CI. Everything later stands on it. |
| 2 | **Tests and CI start in Phase 0**, not at the end | Bugs are cheapest the day they're written. Phase 7 adds deploy, load tests and hardening. |
| 3 | Privacy work spread across phases | Log masking (P0), STOP opt-out and Telegram consent (P1), delete-my-data + retention (P4), consent for leads (P5). Privacy can't wait until the end. |
| 4 | The **handoff switch** in Phase 1; AI **tools** and the **team inbox** with the customer-care skill (Phase 5) | The AI could say "I need a person" from day one. Tools and the inbox only matter to bots with a team behind them. |
| 5 | Customer **order data is never put into the AI search index** | Otherwise a clever question could pull one customer's order into another customer's answer. |
| 6 | Cost tracking uses **Meta's own billing data from webhooks** plus a dated price table | Prices change (they just did, on 1 Oct 2026); this stays correct without code changes. |
| 7 | **Fake WhatsApp and fake Telegram APIs** (`mock-channels`) + a chat simulator | Automated tests must not depend on the internet, and CI can't chat on real Telegram. |
| 8 | Meta Business Verification is **off the critical path** | We build and test on Telegram; Meta's approvals only matter before a real WhatsApp launch. |
| 9 | Bots stay **on their owner's topics**; WhatsApp only takes bots about the owner's own business (D-030, narrowed by D-050) | Meta has banned general-purpose AI assistants on the WhatsApp Business API since 15 Jan 2026; a business's own AI support is allowed. Start-from-scratch bots may be general, but only on the web and Telegram. |
| 10 | Billing comes late, in **Phase 6** | The brief's stack list says "Billing (phase 2)" and its phase list says Phase 5. Billing is pointless before the product works, so it sits in Phase 6, after everything it charges for. |
| 11 | **Telegram as a second channel**, through a channel-adapter layer (D-031) | Your addition. One shared core means the hard parts (dedupe, AI, handoff, analytics) are written and tested once. |
| 12 | **All live testing on Telegram** (D-034) | Your addition. Telegram bots are free and instant, with no business verification. WhatsApp-only rules are covered by the fake Meta API and recorded payloads, plus a one-day live check before the first real WhatsApp business. |
| 13 | **Explicit AI consent on Telegram** (D-037) | Telegram's developer terms require explicit, revocable consent before user data goes to an AI. It costs one tap, at the moment Telegram already shows a Start button. |
| 14 | **Open source under MIT** (D-046) | Your addition. It's a personal project for your resume: the simplest, best-known license lets anyone read, run and reuse it. |
| 15 | **A chat bubble for any website**, a third channel through the same core, in Phase 3 (D-047) | Your addition. The no-code script tag runs the chat in an isolated iframe; developers use the React kit instead (row 20). A logged-in customer is vouched for by the owner's own server, so order lookups need no phone. |
| 16 | **Plugins instead of forks**, plus a built-in "your own API" order connector, in Phase 5 (D-048) | Your forking idea works, but forks drift and miss security fixes. A plugin folder and a documented HTTP connector let anyone add tools and order sources without touching the core. |
| 17 | **Abuse limits for anonymous visitors** (Phase 3) | Anyone on the internet can open a bubble, a link or a kit-based chat. Per-visitor, per-key and per-bot limits, AI budgets and a bot check stop strangers from burning an owner's AI budget. |
| 18 | **Replyo is a chatbot builder**: four bot types — Q&A, customer care, lead capture, start from scratch — as presets over one engine (D-050) | Your addition. People want FAQ bots and simple chatbots as much as support. One engine means channels, reliability and safety are built and tested once. |
| 19 | **Accounts with many bots**; each bot's settings drive the AI (D-051) | Each bot needs its own content, instructions and channels. Isolation between accounts (RLS) stays exactly as it is. |
| 20 | **A developer kit**: `@replyo/client` and `@replyo/react` — ready-made chat components, themes and hooks, the way RainbowKit works for wallets — plus a shareable link and a chat API (D-052) | Your addition. Developers get a working chat in minutes and can still customise every layer. The bubble, the link page and the dashboard's test chat are all built from the same kit. |
| 21 | **New phase order**: bots and knowledge → developer kit and web → builder dashboard → skills → sign-up, billing and analytics → AWS (D-053) | Each phase leaves something usable. The kit comes before the dashboard, because the dashboard's test chat is built from it. One phase more than before. |

## 5. Facts checked today (24 Nov 2026)

**WhatsApp**

- **Service replies cost money since 1 Oct 2026** — your brief is right. Free-form replies
  inside the 24-hour window are charged per **delivered** message at the same rate as utility
  messages in that market. The first **1,000 service messages per business number per month
  are free** (no rollover). Utility templates sent inside the window are now charged too.
  → Design consequences: merge bursts into one reply, don't split replies needlessly, don't
  answer "ok 👍", and track cost per business.
- Meta's status webhooks carry a `pricing` object (`billable`, `pricing_model`, `category`,
  `type`, `subtype` such as `free_tier`). We treat it as the truth about what was charged.
- A WhatsApp Business account **without a payment method** risks service messages stopping.
  Onboarding must check this.
- **General-purpose AI chatbots are banned** on the WhatsApp Business API since
  15 Jan 2026. Businesses using AI for their own customer support are not affected.
  Platforms like Replyo are not explicitly addressed, so only bots about the owner's own
  business may use WhatsApp — never start-from-scratch bots (D-050) — and we alert if Meta ever
  tags our messages with the `general_purpose_ai` category.
- **Meta now sells its own AI "Business Agent"** (charged per token since Aug 2026). That
  is a competitor. Replyo's edge has to be: every channel and bot type in one place, a
  developer kit, Hinglish quality, cost control in ₹ and DPDP tooling.

**Telegram** (from Telegram's own docs; the current Bot API is 10.5, released 22 Nov 2026)

- **Bot messages are free.** Only "paid broadcasts" (more than 30 messages a second) cost
  Telegram Stars, and we never need them. → A Telegram chat costs us AI tokens only.
- **Webhooks prove themselves with a secret header, not a signature.** We pick a secret per
  bot and Telegram sends it with every request. HTTPS only, on ports 443, 80, 88 or 8443.
  Failed deliveries are retried; undelivered updates are kept for at most 24 hours. A bot uses
  either a webhook or polling, never both.
- **Limits:** about 1 message per second per chat and about 30 per second per bot; going over
  returns error 429 with a wait time. Texts up to 4,096 characters; bots can download files up
  to 20 MB.
- **No phone number by default.** A bot only gets a customer's number when they tap a "Share
  my phone number" button — so on Telegram, order lookups start with that tap.
- **Telegram's Bot Developer Terms:**
  - every bot needs a privacy policy;
  - keep only what's needed, and delete it when asked;
  - user data may not be used for AI products without explicit, revocable consent.

  → On Telegram, no message reaches the AI until the customer taps **Agree** (D-037). *Our
  reading of the terms — confirm with a lawyer.*
- **Bots can now stream replies while they're being written** (`sendMessageDraft`, open to all
  bots since March 2026). We deliberately don't: every safety check needs the whole answer
  (D-038).
- **Telegram Business bots no longer need Premium** (since May 2026). This is a later option for
  answering from the shop's own Telegram account (D-032).

**India**

- **DPDP Rules 2025** were notified in Nov 2025 with a 12–18 month phase-in (most duties
  apply by about May 2027). On a breach: tell the Data Protection Board without delay, with a
  detailed report within 72 hours. Keep processing logs for at least one year. *(From law-firm
  summaries — confirm with a lawyer before launch.)*

Sources are listed at the end of this file.

## 6. How we work, every phase

1. **Before:** I explain the phase in simple words (each phase below has a first version).
2. **You approve** or change it.
3. **Build** in small steps, each with tests; CI must stay green.
4. **After:** I explain what was built and why, with a demo checklist you can try yourself.
5. **DECISIONS.md** gets every real choice we made, in interview-ready form.
6. A phase is "done" only when its checklist below is fully ticked.

## 7. Start now — outside the code

**Needed for building and testing (all on Telegram):**

- [ ] **Telegram** on your phone — you play the customer. Optional: a second Telegram account
      (another SIM, or a family member's phone) to test two customers at once.
- [ ] **Two dev bots** from @BotFather (`/newbot`), one per demo business — for example a store
      and a clinic — so tenant isolation is tested live. Bot usernames must end in `bot`. For
      each one, turn **Allow groups** off (`/setjoingroups`). Keep the tokens in a password
      manager: never in chat, screenshots or git.
- [ ] **OpenAI API** account with a monthly spend limit (e.g. $20).
- [ ] **GitHub** repo — private while we build, public by the end of Phase 3, when the kit is
      published (its npm pages link to the source). Before it goes public: an MIT `LICENSE`
      file and a short note on how to report security bugs (D-046). Free **Sentry** project.
- [ ] **npm** account with 2FA (Phase 3), to publish the developer kit.
- [ ] **Shopify Partners** account (Phase 5) → free development store with ~10 test orders. Put
      **your Telegram account's phone number** on some of them, so "Share my phone number" can
      match. *(Checked 24 Nov 2026: since 1 Jan 2026 apps are made in Shopify's Dev Dashboard.
      Give yours `read_orders`, `read_customers` and access to customers' phone and email,
      install it on the store, then `bash scripts/connect-shopify.sh demo-store <store>.myshopify.com`
      — it asks for the client ID and secret, hidden.)*
- [ ] **Razorpay** test-mode account (Phase 6).
- [ ] **AWS** account: MFA on root, an admin user via IAM Identity Center, a $30 budget alarm,
      region `ap-south-1` (Mumbai). Needed by Phase 7 — together with a third bot, the
      **staging bot**, because one bot can't be polled by your laptop and get webhooks on AWS at
      the same time.
- [ ] A **domain name** for the live demo, shareable links and privacy pages (Telegram requires a
      privacy policy for bots; the builder generates one per bot in Phase 4).

**Only before a real WhatsApp launch (not needed for this build):**

- [ ] Meta developer account + Business portfolio → an app with the WhatsApp product → test
      number (max 5 recipients; temporary tokens expire in 24 h).
- [ ] Meta Business Verification (needs legal business documents; without it, businesses use
      the bring-your-own path — D-029).
- [ ] A payment method on the WhatsApp Business account.

## 8. The phases

| Phase | Goal in one line | Size (rough focused days) |
|---|---|---|
| **0 Foundations** — built | A safe workshop: repo, Docker, config, masked logs, DB isolation, CI | 2–3 |
| **1 Chat ↔ AI** — built | Messages on Telegram and WhatsApp → a reliable AI reply | 7–9 |
| **2 Bots + knowledge** | Accounts with many bots; each answers from its own content | 8–10 |
| **3 Developer kit + web** | Chat API, React kit, website bubble and shareable link | 8–10 |
| **4 Builder dashboard** | Owners create, feed, test and publish bots in the browser | 9–11 |
| **5 Skills** | Customer care (handoff, team inbox, tickets, orders) and lead capture | 9–11 |
| **6 Sign-up, billing + analytics** | Anyone signs up, picks a plan, and sees quality and ₹ cost | 7–9 |
| **7 Production** | AWS, auto-deploys, monitoring, backups, load test, live demo | 5–7 |

Sizes are rough guesses for planning. Plan v1.3 (24 Nov 2026) reordered the phases after
Phase 1 (D-053). Edge cases for each phase are the rows tagged with that phase in
[EDGE_CASES.md](EDGE_CASES.md).

### Phase 0 — Foundations

**In simple words:** Before building the house, we set up the workshop: the folder layout, a
one-command local environment, safe configuration, logs that never leak personal data or
tokens, a database that enforces "each business sees only its own rows", and automatic checks on
every code change.

**We build**
- pnpm monorepo: `apps/api`, `apps/worker`, `apps/dashboard` (placeholder), `apps/mock-channels`,
  `packages/*` — including `packages/channels` with the channel-adapter interface (D-031).
- TypeScript (strict), ESLint, Prettier, Vitest.
- Docker Compose: PostgreSQL 17 + pgvector, Redis (`noeviction`), Mailpit (local email),
  mock-channels. `docker compose up` brings everything up healthy and runs migrations + a demo
  seed automatically — with fake WhatsApp, fake Telegram and fake AI, so it works with zero keys.
  *(As built: local S3 moved to Phase 2, because MinIO's community Docker images are no longer
  published.)*
- Config loader: every environment variable validated at startup; the app refuses to start
  with missing or invalid config (including Telegram polling in production); `.env.example`
  documents each one.
- Logger: JSON logs with request/job IDs; phone numbers, emails and tokens masked — including
  Telegram bot tokens, which hide inside API URLs; message text never logged. Sentry with
  personal-data scrubbing.
- Database: migrations, three DB roles (migrator / app / ops), a `withTenant()` helper,
  Row-Level Security switched on, first tables (`tenants`, `channels`, `whatsapp_accounts`,
  `telegram_bots`).
- `/healthz` and `/readyz` endpoints; graceful shutdown.
- GitHub Actions CI: lint, typecheck, tests against real Postgres + Redis, secret scanning
  (gitleaks), dependency audit.

**Tests:** config validation · log masking and token redaction · "every tenant table has RLS +
FORCE + a policy" schema test · no tenant context → zero rows.

**Done when** (checked 24 Nov 2026)
- [x] Fresh clone → `docker compose up` → all services healthy (11 s from empty volumes, once
      the images are built).
- [ ] CI green on a pull request. Every CI step passes locally, and gitleaks fails on a planted
      Telegram token. The workflow first runs on GitHub after the first push, which needs your
      private repo.
- [x] RLS tests pass, and the schema guard catches an unprotected table.

**Interview takeaway:** environment-based config, why logs are masked, what RLS is.
**Decisions:** D-001, D-002, D-009, D-010, D-023, D-024, D-026, D-027, D-034, D-039 – D-042.

### Phase 1 — Chat in, AI reply out

**In simple words:** You message your test business's Telegram bot from your own phone and get a
helpful AI reply within seconds. Underneath, one shared pipeline serves both apps: Telegram is
what we test live, and WhatsApp runs through the same pipeline, proven with a fake Meta server.
The real work is reliability: duplicate deliveries don't cause double replies, crashes don't lose
messages, failed sends retry, a burst of messages gets one combined reply — and on Telegram the
AI only starts after the customer taps Agree. The AI only knows the business's name and
description for now; real knowledge arrives in Phase 2.

**Progress, in three milestones**
- **Milestone 1 — pipes, no AI yet: built 24 Nov 2026.**
  - Telegram updates arrive by webhook, or by polling on your laptop. They are saved first and
    deduplicated.
  - Commands, consent and STOP are handled by plain code.
  - A fixed acknowledgement goes out through a send queue with retries, pacing and flood
    control.
  - Bot tokens are encrypted at rest (D-044).
  - `pnpm demo` shows all of it on the fake Telegram, and `pnpm demo --crash` also kills the
    worker mid-chat.
  - *As built:* the first live demo caught two bugs that the tests had missed. Both are fixed,
    each with a test that fails without the fix:
    - the workers listened for jobs under a different Redis prefix than the one jobs were added
      under;
    - the poller's saved offset skipped new messages once update IDs went backwards (D-045).
- **Milestone 2 — the AI brain: built 24 Nov 2026.**
  - A burst of messages waits 2.5 s and gets one reply. A lease on the conversation means two
    workers never answer the same chat. The draft is checked once more just before saving, so
    a newer message or a human takeover wins.
  - The AI answers in a strict structure — a reply, "no reply needed", or "needs a person" — so
    code, not the model, decides what happens (D-049).
  - OpenAI by default (`gpt-5-mini`), any OpenAI-compatible API through `LLM_BASE_URL`, and a free
    mock without a key. A circuit breaker and a polite fallback cover outages.
  - Card numbers, OTPs, Aadhaar and PAN are removed before anything reaches the model. Every
    call is recorded with tokens and cost, never text.
  - *As built:* a burst can arrive out of order, because events are processed in parallel. The
    model reads it in the order the customer wrote it (Telegram's message numbers), while
    arrival order still decides which job answers. And "pin code 560001" is an Indian postal
    code, not a PIN: it is kept.
- **Milestone 3 — WhatsApp through the same pipeline, plus self-healing: built 24 Nov 2026.**
  - WhatsApp, bring-your-own (D-029): each number has its own webhook URL, verify token and
    app secret. The signature is checked on the raw bytes before anything is parsed. A notice
    goes out on first contact (no Agree button on WhatsApp), receipts only move a message
    forward, and the 24-hour window is checked before every send.
  - A fake WhatsApp in `mock-channels`, and `pnpm demo:whatsapp`, which runs whatever Telegram
    is set to.
  - The reconciler re-queues stuck work every minute; the drift check looks at every webhook
    bot every 15 minutes. Both run as scheduled jobs, once per tick however many workers run.
  - One contract test suite runs the same cases against both adapters.
  - *As built:*
    - The WhatsApp adapter was built in parallel by a helper agent, from a written brief,
      against Meta's docs as of 24 Nov 2026: Graph API v27.0, payloads up to 3 MB, and
      username-based customer IDs (BSUIDs) since 2026.
    - Its review caught three things, now fixed: a NUL character would have failed the save,
      and Meta would have retried for 7 days; one customer's rate limit (131056) would have
      paused the whole number; and a late "failed" receipt for a payment problem now pauses
      the number.
    - The full test run then caught a fourth: WhatsApp's dedupe key was the body's fingerprint
      alone, so two businesses receiving identical bodies would collide. It is now per channel,
      like Telegram's.
    - Re-adding a finished job in BullMQ is silently ignored, so the reconciler removes a
      finished copy before queuing again.

**We build**
- **Channel layer:** normalised events, capability flags, and the shared adapter contract test
  suite (D-031).
- **Telegram adapter** (tested live):
  - webhook with a per-bot secret header and a random URL key (D-033);
  - long polling for your laptop, so no tunnel (D-034);
  - our own small Bot API client that never logs URLs (D-035);
  - private chats only; other bots ignored; groups left;
  - commands (`/start`, `/stop`, `/help`, `/human`, `/privacy`);
  - first-contact notice with "Agree & continue" (D-037);
  - block and unblock events;
  - HTML formatting with a plain-text fallback;
  - error classes, including `retry_after`;
  - typing indicator;
  - webhook drift check;
  - a `connect-telegram` CLI command (`getMe` → `setWebhook` → `setMyCommands`).
- **WhatsApp adapter** (tested with the fake Meta API): `GET` verification handshake; `POST` with
  signature check on the raw bytes; status updates (sent / delivered / read / failed — only ever
  moving forward); 24-hour window check; Meta error classes; mark-as-read and typing indicator.
- **Shared pipeline:**
  - `events` worker: find the business and channel; save contacts, conversations and messages
    (a unique provider message ID → duplicates ignored); handle every message type (text,
    voice, image, stickers, buttons…).
  - `ai` worker: 2.5-second wait for bursts; one AI turn per conversation at a time (a
    "lease"); LLM provider interface (OpenAI + mock); recent history; replies in the
    customer's language and script, in each app's formatting; "no reply needed" for "ok 👍";
    loop and spam protection; a fallback message when the LLM is down; no streaming (D-038).
  - `outbound` worker: per-channel send; error classification (retry vs give up); exponential
    backoff with jitter; per-business, per-bot and per-customer rate limits.
  - Reconciler: a sweeper that re-queues anything stuck (events, replies, sends).
  - STOP / START opt-out handled by plain code, not AI (English, Hindi and Hinglish keywords,
    plus Telegram commands).
- **mock-channels:** fake Graph API + fake Telegram Bot API + a chat-simulator page where you
  play a WhatsApp or a Telegram customer. *(As built: control APIs that play the customer, and
  the `pnpm demo` and `pnpm demo:whatsapp` scripts, instead of a simulator page. Phase 3's
  shareable link page gives a chat in the browser.)*

**Tests:** full webhook suite for both apps (signature, secret header, unknown key,
redelivery) · queue suite (dedupe, debounce, lease, retries, permanent errors, crash recovery,
reconciler) · adapter contract suite · token redaction · conversations and messages isolated
between two tenants (two bots).

**Done when**
- [ ] Your phone ↔ your dev bot on Telegram: the round trip works, in your language.
      *(The round trip works from your phone (milestone 1) and the AI is in (milestone 2);
      "in your language" needs your OpenAI key: README, "Real AI replies".)*
- [x] A second demo business with its own bot never sees the first business's chats.
- [x] Same update delivered 5× → exactly 1 reply (and the same for a WhatsApp webhook through
      the fake API).
- [x] Worker killed mid-reply → the reply still arrives once after restart. *(At-least-once: a crash
      in the instant after Telegram accepts a reply, before we record it, can repeat it — D-006.)*
- [x] Telegram `429` and fake-Meta `500` → send retried and succeeds.
- [x] 4 rapid messages → 1 combined reply.
- [x] No AI reply before "Agree"; `/stop` silences the AI; `/start` brings it back.
- [x] Webhook with a wrong secret → `401`; bot added to a group → it leaves.

**Interview takeaway:** webhooks, signatures vs shared secrets, queues, idempotency, backoff,
debounce, the adapter pattern.
**Decisions:** D-003 – D-008, D-011, D-016, D-030 – D-033, D-035, D-037, D-038, D-043 – D-045,
D-049.

### Phase 2 — Bots and knowledge

**In simple words:** Replyo becomes a home for many bots. An account can have several bots, each
with its own type, instructions, content and channels. Then each bot learns its content: the
owner gives text, Q&A pairs, files or a website link; Replyo cuts them into small pieces, turns
each piece into a "meaning fingerprint" (an embedding) and stores it. When someone asks a
question, Replyo finds the most relevant pieces and the AI answers only from them, showing where
the answer came from — or says it doesn't know and shares the owner's contact. Until the
dashboard (Phase 4), bots are created and fed from the command line (D-055).

**Progress, in three milestones**
- **Milestone 1 — bots: built 24 Nov 2026.** Accounts have many bots; each has a type, settings
  and its own channels. Migration 0007 upgraded the Phase 1 data in place (tested on a database
  holding Phase 1 data, and on your local one). Telegram's notice, help and command menu follow
  the bot's skills, and the AI's prompt is built from the bot. Demo Store is now a customer-care
  bot and Demo Clinic a Q&A bot with health rules.
- **Milestone 2 — content: built 24 Nov 2026.** Text, Q&A pairs, files (PDF, Word, CSV, text,
  Markdown) and websites become searchable pieces, each with an embedding and a keyword index.
  `pnpm replyo content:…` adds them and waits for the result; checked on the full Docker stack
  with real files and a real website. Also built: a safe website fetcher (private addresses,
  redirects, DNS rebinding, compressed bombs), re-syncs that cost nothing when nothing changed,
  and a revision per source so a change made during a read is never lost (D-056).
  *As built:* files are kept in Postgres until Phase 7 (D-054), and there's no admin API — the
  command line calls the core functions directly (D-055).
- **Milestone 3 — answers: built 24 Nov 2026.** Bots answer from their content: the
  understand step rewrites each question for search, hybrid search finds the pieces, and the
  answer says which ones it used. Questions it can't answer go on a gap list, where the owner
  turns them into Q&A pairs. A per-bot daily budget, a link allowlist, re-embedding after a
  model change, demo content for both demo bots, `pnpm replyo ask`, and the eval set
  (`pnpm eval`, 163 questions). The mock AI now answers from what search finds, so keyless
  demos show retrieval working. *Still to do:* the eval run with a real key (the mock scores
  about 50%, as expected; search finds the needed fact for about 87% of answerable questions
  even with the mock's word-hashing vectors).

**We build**
- **Bots (D-051):**
  - accounts with many bots; each channel belongs to one bot;
  - the four types as presets of skills (D-050): Q&A bot, customer care, lead capture, start
    from scratch;
  - bot settings: name, instructions, tone, language, greeting, the owner's contact for "I
    don't know", "answer only from my content", health-topics rules;
  - a migration that turns each Phase 1 business into an account with one bot, so nothing
    built so far breaks. Demo Store becomes a customer-care bot; Demo Clinic becomes a Q&A bot.
- **Behaviour from the bot's settings:** the AI's prompt is built from the bot. "Talk to a
  person" and `/human` appear only when the bot has handoff; otherwise "I don't know" shares
  the owner's contact. Telegram's Agree step stays for every type (D-037).
- **Content:** paste text, Q&A pairs, files (PDF, DOCX, TXT, CSV) and a website link (an
  SSRF-safe crawler); files stored in S3, with a local S3 chosen for Docker; an admin API and
  CLI until the dashboard. *(As built: files in Postgres until Phase 7, D-054; a CLI and no
  admin API, D-055.)*
- **`ingest` worker:** extract text → cut into chunks → skip duplicates → embed → swap old
  content for new in one step; clear error messages; per-account limits.
- **Hybrid search** (meaning + keywords) scoped to the bot; Q&A pairs boosted; a confidence
  score.
- **AI turn v2:** *understand* (language, intent, an English search query) → search → *answer*
  with sources (D-012). Questions it couldn't answer go to a gap list.
- **Safety:** content is information, never instructions (prompt-injection defences); a link
  allowlist; health-topics rules (no diagnosis or dosage); start-from-scratch bots can never
  be connected to WhatsApp.
- A per-bot daily AI budget; usage and cost per bot.
- **Eval harness:** ~150 golden questions for the demo bots (English, Hindi, Hinglish,
  injection attempts, off-topic, "not in the content") with a pass-rate report.
- Stretch: voice-note transcription.

**Tests:** RLS on every new table · a bot only ever searches its own content (two bots in one
account, and two accounts) · SSRF suite · nasty-file parsers · chunker · "I don't know" when the
answer isn't in the content · Telegram consent still required for every type · `/human` hidden
when handoff is off · budget guard · the Phase 1 data migrates with every channel still working.

**Done when**
- [x] One account runs two bots of different types on two Telegram bots, each answering only
      from its own content. *(Tests: two bots in one account never see each other's content;
      on your phone, Demo Store and Demo Clinic each answer from their own.)*
- [ ] Eval pass rate ≥ 90%, and 100% on injection, "never invent" and "not in the content"
      cases. *(The harness is built; this needs one run with a real key: `pnpm eval`.)*
- [x] Unanswerable questions → "I don't know" plus the owner's contact (or a person, when the
      bot has handoff), and they appear in the gap list.
- [x] Bad files fail with clear, human-readable reasons.

**Interview takeaway:** RAG, embeddings, hybrid search, grounding and citations, prompt
injection, SSRF, migrating a live data model without breaking anything.
**Decisions:** D-012 – D-014, D-028, D-050, D-051, D-054 – D-057.

### Phase 3 — Developer kit and web

**In simple words:** Bots leave the messaging apps for the web, the way developers like it. A
public chat API lets any website or app talk to a bot. On top sits a developer kit: install
`@replyo/react`, wrap the app in `<ReplyoProvider>`, drop in `<ChatBubble />` or
`<ChatPanel />`, and you have a complete, themeable chat — like RainbowKit does for wallets.
Developers who want their own design get the same logic through one hook. For everyone else, a
one-line script tag adds the bubble to any website, and every bot gets a shareable link: its own
chat page, so no website is needed.

**Progress, in three milestones** (track A of two parallel tracks, [TRACKS.md](TRACKS.md))
- **Milestone 1 — chat API and the `web` channel: built 24 Nov 2026.** Websites, apps and
  servers can chat with a bot through `/v1`. Web messages take the same path as webhooks
  (saved, queued, answered by the same AI turn — D-060). Publishable and secret keys (D-061),
  identity tokens for logged-in users with their phone and email saved as verified (D-062),
  sessions tied to where they started (D-063), live replies and "typing…" over Server-Sent
  Events that resume exactly (D-064), and limits per visitor, IP, key and bot with a bot check
  that switches on under attack (D-065). Keys, identity secrets, allowed origins and the web
  chat on/off are set with `pnpm replyo` until the dashboard.
- **Milestone 2 — the developer kit: built 24 Nov 2026.** `@replyo/client` is a small,
  framework-free store over the chat API: sessions, sending with retries and an offline queue,
  history, live events that resume, identity changes and the bot check (D-066).
  `@replyo/react` renders it: `ReplyoProvider`, `<ChatBubble />`, `<ChatPanel />`,
  `useReplyoChat()`, light, dark and auto themes, English and Hindi, keyboard and screen-reader
  support, sources under answers, scoped styles (D-067). Tested with Testing Library; both
  packages build and pack for npm.
- **Milestone 3 — the bubble, the link page, the example shop: built 24 Nov 2026.** The
  script-tag bubble (a 3.7 KB loader and an iframe page, shown only on the bot's allowed sites)
  and each bot's shareable link page with a QR code, both the React kit compiled with Preact
  (D-068); a Next.js example shop with a pretend login; Playwright on all three, including a
  phone; a bundle-size budget and `npm publish --dry-run` in CI; a release workflow with npm
  trusted publishing and provenance (D-069). *Your steps:* make the GitHub repo, publish the
  packages (README, "Publishing the kit").

**We build**
- **Chat API v1 (D-052):**
  - start a chat with a publishable key (`pk_`) — plus, for logged-in users, an identity token
    signed by the developer's own server;
  - send messages (safe to retry: each carries its own ID) and fetch history;
  - live replies and "typing…" over Server-Sent Events, which resume exactly where they left off
    after a dropped connection;
  - secret keys (`sk_`) for server-to-server calls;
  - a `web` channel adapter, like WhatsApp's and Telegram's, passing the shared contract tests.
- **Keys:** a publishable key belongs to one bot and works only on that bot's allowed domains;
  secret keys are stored only as hashes and shown once, and a secret key sent from a browser is
  refused.
- **`@replyo/client`:** plain TypeScript — sessions, sending, history, reconnects, retries while
  offline. No framework, so Vue, Svelte, plain JavaScript and React Native can use it too.
- **`@replyo/react`:**
  - `ReplyoProvider`, `<ChatBubble />`, `<ChatPanel />`, and `useReplyoChat()` for your own
    design;
  - `lightTheme()` and `darkTheme()` with accent colour, radius and font;
  - English and Hindi built in; keyboard and screen-reader support; ready for Next.js;
  - styles scoped with `--replyo-*` variables and prefixed class names, so it never touches the
    host app's CSS.
- **Script-tag bubble:** the same kit, compiled small, inside an iframe from Replyo's domain, and
  shown only on the bot's allowed domains (D-047).
- **Shareable link:** a chat page per bot, built from `<ChatPanel />`, with a QR code.
- **Example app:** a small Next.js shop using the kit, including a logged-in user.
- **Abuse limits:** per-visitor, per-IP, per-key and per-bot limits, the daily AI budget, and a
  bot check that switches on under attack.
- **Publishing:** versioned packages (semver, a changelog), published to npm from CI with
  provenance; the repo goes public with the MIT `LICENSE`.

**Tests:** chat API contract tests · forged and expired identity tokens · domains that aren't
allowed · a secret key from a browser is refused · the same message sent twice → saved once ·
live events resume after a dropped connection · XSS strings render as plain text · kit
component tests (Testing Library) · Playwright on the example shop and the link page · a bundle
size budget in CI.

**Done when**
- [x] A developer goes from `npm install` to a working, themed chat in their own React app in
      under 5 minutes, following the README. *(Three commands and a provider: README, "Put the
      chat in your React app". Until the packages are on npm, `pnpm build:kit` stands in for
      `npm install`.)*
- [x] In the example shop, a logged-in user's chat follows them across devices. *(Playwright:
      two browser contexts, the same customer.)*
- [x] The script-tag bubble works on a plain HTML page and refuses to load on a domain that
      isn't allowed. *(Playwright: a plain page on an allowed origin and one on another; the
      second refuses even an iframe put in by hand.)*
- [x] A bot's shareable link works on a phone. *(Playwright, as a Pixel 7.)*
- [ ] `@replyo/client` and `@replyo/react` are on npm. *(Prepared: the packages build, pack and
      pass `npm publish --dry-run`; publishing needs your npm account — README, "Publishing the
      kit".)*

**Interview takeaway:** designing a public API and SDK, layered libraries (a framework-free core
under a React layer, like RainbowKit on wagmi), publishable vs secret keys, Server-Sent Events,
CSS isolation, embedding safely in someone else's page, semver and package publishing.
**Decisions:** D-047, D-052, D-060 – D-069.

### Phase 4 — Builder dashboard

**In simple words:** Owners get a website where they do everything without code: create a bot,
pick its type, add content, make it theirs, test it in a chat built from the kit, and publish
it — copy the script tag or the link, connect Telegram or WhatsApp, or create API keys. They see
every conversation and what their bots couldn't answer. And when someone asks for their data to
be deleted, it really happens.

**Progress — track C of [TRACKS.md](TRACKS.md), in three milestones**
- **Milestone 1 — sign-in and the dashboard API: built 24 Nov 2026.** Better Auth for who you
  are, our own RLS tables for what you may do (D-070), called as a library behind six routes of
  our own (D-071). Accounts by invitation (`pnpm replyo invite`, emails through Mailpit locally);
  owner / admin / agent checked on every route, with a test that calls every route as every
  role; CSRF tokens, Origin checks, rate limits with growing lockouts, an append-only audit log.
  REST routes for bots, content, the gap list, conversations, costs and connecting Telegram and
  WhatsApp, all through `withTenant`. Live updates over Socket.IO, fed by the job queues' own
  events (D-073). Deleting a bot keeps its conversations until retention ends (D-074).
- **Milestone 2 — the dashboard: built 24 Nov 2026.** Sign in, invitations, password reset and
  an account switcher; the account's bots; a new bot from one of the four types; per bot, a
  content tab whose reading progress and failure reasons update live, settings (name, look,
  greeting, tone, language, instructions, fallback contact, skills, budget), publish (draft →
  live with a warning when there's no content, Telegram's guided BotFather steps with the token
  in a hidden field, the WhatsApp bring-your-own form, never for start-from-scratch bots) and
  the gap list with "Add answer"; conversations with search; costs; the team; the audit log.
  The test chat and the web publish options have marked places for track A's kit. The dashboard
  and its API share one origin through a proxy (D-072).
- **Milestone 3 — privacy and the end-to-end test: built 25 Nov 2026.** A privacy notice per
  bot, generated from what it does (D-077). "Delete my data" from Telegram (`/delete_my_data`,
  two buttons on one single-use nonce), WhatsApp (DELETE MY DATA, then DELETE EVERYTHING) and
  the dashboard, all becoming one request and one job that deletes the person and everything
  that cascades from them, keeping keyed hashes only (D-075). A nightly retention purge inside
  each account's scope (D-076); an export of one person's data. Playwright, on track C's ports:
  invitation → sign in → create a bot → add a PDF → see it ready → connect a fake Telegram bot →
  go live, plus a hostile customer name shown as text and a deletion from the dashboard.
  *Still to do after track A merges:* the test chat and the web publish options (script tag,
  link and QR code, React snippet, API keys), and the Playwright steps that use them.
- **Joined work after the merge — built 25 Nov 2026.** The test chat is the kit's own
  `<ChatPanel />` on a session the dashboard's API starts, answered while the bot is still a
  draft (D-100). "Website, link and app" on the publish screen: the web chat on or off, the
  websites it may run on, the shareable link and its QR code, the script tag with an install
  check that reads the page through the SSRF-safe fetcher (D-102), the React snippet, API keys
  (owners create and revoke them; a secret key is shown once) and the identity secret for
  logged-in customers. The dashboard reaches the chat API on its own origin (D-101). Deleting a
  bot revokes its keys and ends its web chats. Playwright now runs the whole story.

**We build**
- Auth (Better Auth library): login, secure sessions, roles (owner / admin / agent), invites,
  password reset, email verification, rate limits, CSRF protection, an audit log. Accounts are
  created by invitation until Phase 6's open sign-up.
- REST API with role checks on every route; live updates over WebSocket (Socket.IO, D-020).
- **Bot builder:** create a bot from a type → add content (with ingest progress and errors) →
  make it yours (name, avatar, colours, greeting, tone, language, instructions, fallback
  contact, skills on or off) → test it in the kit's `<ChatPanel />` → publish.
- **Publish screen:**
  - the script tag, with an install check;
  - the shareable link and its QR code;
  - the React kit snippet, and API keys (create, limit to domains, revoke);
  - Telegram: a guided BotFather walkthrough — paste the token, checks run, live in about a
    minute (D-032);
  - WhatsApp: the bring-your-own form (D-029), offered only for bots about the owner's own
    business.
- **Conversations:** every chat of every bot, across channels, searchable; the gap list, with one
  click to add the missing answer.
- Costs per bot and per day (from `llm_runs`); a generated privacy-notice page per bot (Telegram
  requires one, and every first-contact notice links to it).
- Privacy: "delete my data" (WhatsApp keywords, Telegram `/delete_my_data`, the kit, or the
  dashboard), a retention purge job, and an export of one person's data.

**Tests:** auth flows · role matrix · cross-account API and WebSocket tests · XSS strings show as
plain text · erasure leaves no personal data in the database, S3 or Redis · Playwright end to
end: sign in → create a bot → add a PDF → test → publish → chat on its link page.

**Done when**
- [x] Someone who has never seen Replyo creates, feeds, tests and publishes a Q&A bot on a
      shareable link and on Telegram in under 10 minutes. *(Playwright does it in about 25
      seconds: invitation → sign in → Q&A bot → PDF → test chat → Telegram → live → a chat on
      its link page.)*
- [x] All tests above green. *(Auth flows, the role × route matrix, cross-account API and
      WebSocket tests, XSS as plain text, erasure leaving nothing in the database (Redis holds
      IDs only; files stay in Postgres until Phase 7's S3), and the Playwright story above.)*

**Interview takeaway:** sessions vs tokens, RBAC, building a product on your own SDK, job
progress in a UI, DPDP rights.
**Decisions:** D-018 – D-020, D-029, D-032; as built, D-070 – D-077.

### Phase 5 — Skills: customer care and lead capture

**In simple words:** The skills that turn a Q&A bot into a customer-care or a lead-capture bot.
Customer care: the bot looks up orders (only the customer's own), searches products, tells the
opening hours, raises tickets, and hands the chat to a person; the team replies from a shared
inbox while the bot stays quiet in that chat. Lead capture: when someone is interested, the bot
asks for their name and phone with a clear consent line, saves the lead and emails the owner.

**Progress: the engine, in three milestones (track B, [TRACKS.md](TRACKS.md))**
- **Milestone 1 — tools and plugins: built 24 Nov 2026.** The AI uses tools: it asks, Replyo
  checks the arguments and runs them, and the results go back to it — at most 3 rounds, 5 s per
  tool, one second chance for an invalid call (D-080). A bot gets the tools its skills switch
  on. The plugin interface v1 (`@replyo/plugin-api`) and a sample plugin in `plugins/` that adds
  a delivery pin-code check without touching the core (D-081). `handoff_to_human`,
  `get_store_hours` (time zones, overnight hours, holidays, special days) and
  `create_support_ticket`. Command line: `hours`, `hours:set`, `hours:clear`, `tickets`.
- **Milestone 2 — orders and products: built 24 Nov 2026.** `get_order_status` and
  `list_my_recent_orders` find only the verified customer's orders, with the same "not found"
  for someone else's order and a missing one, 5 lookups an hour. On Telegram, "where's my
  order?" → one tap on "Share my phone number" (only your own contact card counts) → the
  order (D-082). Three sources: an order CSV (customers kept as keyed hashes, D-083), Shopify
  (tested against a fake Shopify; a Dev Dashboard app's client credentials or an older custom
  app's token) and "your own API" (signed requests, D-085), with a sample store that answers
  "where's my order?" end to end. A products CSV and `search_products` (prices in paise,
  D-084). Command line: `orders`, `orders:connect`, `orders:disconnect`, `orders:import`,
  `products`, `products:import`; `scripts/connect-shopify.sh` asks for Shopify credentials
  hidden.
- **Milestone 3 — handoff triggers and lead capture: built 24 Nov 2026.** A chat goes to a
  person when they ask, when the AI decides, when they're angry, when the AI is unsure twice,
  when they ask the same thing three times, when a tool keeps failing, or when the budget is
  used up (D-086) — with a message that knows the business hours, an AI summary for the
  agent, and an email to the owner if nobody answers for 15 minutes of opening hours.
  `capture_lead` asks once, under a fixed consent line, checks the phone and email it reads
  from the person's own messages, and saves only after they answer (D-087); the owner is
  emailed through an outbox (D-088; SMTP, Mailpit locally). Command line: `alerts`, `leads`,
  `leads:export`, `handoffs`.
- *Not this round:* every screen (team inbox, leads list, composer, browser notifications,
  photos in the inbox) — after Phase 4's dashboard.
- **Joined work after the merge — the inbox and the leads list: built 25 Nov 2026.** The team
  inbox in the dashboard: chats waiting for a person, mine, all open and done, across bots and
  channels; claim (two at once: one wins), give to someone (owners and admins), reply under each
  app's rules (D-104), notes, back to the AI, resolve (the next message reopens it with the AI),
  delivery ticks and "Send again" for a failed reply, the AI's summary, a waiting count and a
  browser notification (D-103). A person replying to a chat the AI has takes it over. The leads
  list with a CSV download (owners and admins). Playwright: a customer asks for a person on
  Telegram → it waits in the inbox → taken → replied to → resolved.
- **Joined work — customers' photos and files: built 25 Nov 2026.** A photo, document, voice
  note or video keeps only the app's reference; the inbox fetches it through our API when it's
  opened, up to 20 MB, and stores nothing. Real pictures show inline; anything else, SVG
  included, is a download that can't run (D-105).

**We build**
- **Tools** (D-015): `get_order_status` (Shopify, order CSV or the owner's own API; the order's
  phone must match the customer's verified phone), `list_my_recent_orders`, `search_products`,
  `get_store_hours`, `create_support_ticket`, `handoff_to_human`.
- **Verified identity:** WhatsApp's own number; on Telegram, one tap on "Share my phone number"
  (only the sender's own contact card counts — D-036); on the web and in the kit, the identity
  token the owner's server signs (D-052).
- **Order connectors and plugins (D-048):** Shopify (custom-app token first), order CSV, and the
  documented "your own API" connector. Tools and connectors share one small, versioned plugin
  interface, and the core still enforces the identity checks for every tool.
- **Team inbox** (customer-care bots):
  - lists and filters across channels;
  - a composer that follows each app's rules (WhatsApp's 24-hour window; nothing goes to a
    customer who blocked the bot);
  - claim / assign / resolve, hand back to the AI, internal notes;
  - delivery ticks, retry for failed sends, browser notifications, an AI summary on handoff;
  - customers' photos and documents (stored in S3, shown safely; Telegram files up to 20 MB).
- **Handoff triggers:** the customer asks; the AI is unsure; the same question three times; an
  angry customer; a tool keeps failing; the budget is used up. Messages that know the business
  hours; an email if a handoff sits unclaimed for 15 minutes.
- **Lead capture:** a `capture_lead` tool that asks only once, with a consent line saying how the
  details will be used; phone and email checked; a leads list with CSV export; an email alert to
  the owner.
- Order data never goes into the search index; it stays in its own tables (D-013).

**Tests:** the order tool refuses a phone mismatch · a forwarded contact card never unlocks
orders · lookup rate limit · the "your own API" connector: signatures, timeouts, malformed
answers, and a wrong order never shown · handoff race (an agent takes over while the AI is
typing → the AI message is never sent) · claim race · a lead is never asked twice and never saved
without consent · Playwright: customer asks → handoff → agent replies → resolve.

**Done when**
- [ ] On Telegram: "where's my order?" → one tap to share the phone → the right order status.
      *(Built, and proven on the fake Telegram. To tick: on your phone, after importing an order
      CSV with your number — README, "Orders".)*
- [x] In the example shop (the kit, logged in): order status with no phone step. *(Playwright: a
      customer logged in on the example shop asks the bubble "where is my order?" and sees
      their orders' status, matched by the phone and the email the shop's token vouched for; an
      anonymous visitor is asked to log in, and sees no order. An integration test runs it
      through the worker's queues, with someone else's order "not found". Locally: README, "The
      example shop".)*
- [x] An agent can run a full day of support from the inbox. *(Waiting, mine, all open and
      done across bots and channels; claim, give to someone, reply under each app's rules,
      notes, back to the AI, resolve; delivery ticks and "Send again"; the AI's summary; a
      browser notification; customers' photos and files (D-103 – D-105). Playwright: a customer
      asks for a person → taken → replied to → resolved.)*
- [x] A lead-capture bot on a link page saves a lead, and the owner gets the email.
      *(Playwright: on a lead-capture bot's link page, the consent line under the ask, then the
      details → the lead saved in the database and the owner's email sent by the worker's
      housekeeping job. An integration test runs it through the worker's queues: nothing is
      kept before the person answers the line, and after a "no" a number is never saved.
      Locally: `/c/demo-academy`, README "Handoffs and leads".)*
- [x] A sample plugin adds a tool without touching the core; a sample store with its own API
      answers "where's my order?" end to end. *(Tests: `plugins/delivery-pincode` on the fake
      Telegram; the sample store in `apps/mock-channels`, signed requests and all.)*

**Interview takeaway:** tool calling, proving identity on a channel that doesn't give you a
phone number, race conditions, plugin interfaces, consent for marketing data.
**Decisions:** D-013, D-015 – D-017, D-036, D-048.

### Phase 6 — Sign-up, billing and analytics

**In simple words:** Anyone can sign up on their own and pick a plan (Razorpay's test mode). And
owners see how well their bots do and what they cost: how many questions were answered without
a person, how fast people get answers, what people ask most, what the bots couldn't answer, and
rupees spent per day — per bot and per channel.

**Progress, in three steps (approved 25 Nov 2026)**
- **Step 1a — open sign-up: built 25 Nov 2026.** Sign up with a name, email and password;
  confirm the email by link before the first sign-in; one answer for new and taken addresses
  (the owner of a taken one is emailed); a bot check from an address's fourth sign-up in an
  hour; start an account of your own (three at most) and follow a getting-started checklist to
  a live bot (D-106). Playwright: a stranger goes from sign-up to a bot chatting on its link
  page.
- **Step 1b — two-step sign-in and "confirm it's you": built 25 Nov 2026.** An authenticator
  app's code after the password (QR set-up, ten one-time backup codes, an email when it's
  turned on or off), a reminder for owners until it's on, and the password plus a code again
  before turning it off, making new backup codes or making someone an owner (D-107). Every
  dashboard API answer is now `no-store`. Playwright: an owner turns it on, signs in with a
  code and with a backup code, invites a second owner, and turns it off.
- **Step 1c — the end of an account, and operators: built 25 Nov 2026.** Export everything
  as a ZIP; delete the account (closed at once, deleted for good after 30 days unless an owner
  keeps it, by a database function that refuses early); suspended and closing accounts answer
  no one (D-108). Operator commands, as the operator role, each use logged append-only:
  accounts, usage, suspend, unsuspend, two-step reset (D-109). Playwright: an owner exports,
  deletes and keeps the account.
- **Step 2 — plans and billing, Razorpay test mode: built 25 Nov 2026.** A 14-day free trial
  and two plans with demo prices, limiting bots, AI replies a month and people. Paying on
  Razorpay's hosted page; signed webhooks, after which Razorpay's API is asked what is true;
  failed payments retried, then 7 days' grace; switching and cancelling after "confirm it's
  you". A fake Razorpay serves local use and every test until you set your own test keys
  (`scripts/set-razorpay-keys.sh`). No GST or invoices (D-110, D-111). Playwright: an owner
  on the trial chooses a plan, pays with the test card, and switches plans.
- **Step 3 — insights and costs: built 25 Nov 2026.** An Insights page: conversations, the
  AI alone, handoffs, first reply and pickup (median and 90th percentile), top questions
  (the AI's topic, now kept), unanswered questions, leads per day, Telegram consent, 👍/👎
  from the web chat — per bot and app, each figure defined. Costs gain apps, WhatsApp in
  rupees from Meta's own word on each message and an operator-set dated price list, and the
  costliest chats. Nightly rollups plus a live today; CSVs with formulas defused; emails at
  80 % and 100 % of a bot's daily budget and of the plan's AI replies (D-112, D-113).
  Playwright: a visitor rates an answer and the owner finds it in Insights and Costs.

**We build**
- Open sign-up, email verification, 2FA for owners and admins, an onboarding checklist (create
  a bot → add content → test → publish).
- Razorpay subscriptions: plans (bots and messages per month), a trial, hosted checkout, signed
  and idempotent webhooks, plan limits, a grace period, GST details. The browser's "payment
  success" is never trusted.
- Account data export and account deletion (30-day grace); a minimal, audited super-admin
  console.
- **Analytics:** answered-without-a-person rate, handoff rate, first-response time (median and
  p90), volume, top topics, grouped unanswered questions with "Add an answer", optional 👍/👎,
  leads per day; every metric per bot and per channel; Telegram's consent rate.
- **Cost:** WhatsApp cost from Meta's pricing data × a dated rate card (₹), counting the free
  tier; AI cost from tokens; cost per day, per bot, per channel and per conversation; budget
  alerts.
- Nightly rollups in the account's timezone, plus a live "today"; CSV export protected against
  spreadsheet formula injection.

**Tests:** sign-up → live bot end to end · Razorpay test-mode lifecycle (activate, charge, fail,
halt, cancel, duplicate webhooks) · plan-limit enforcement · deletion completeness · metric
fixtures calculated by hand · IST day boundaries · a price change in mid-month · free-tier
counting · CSV injection.

**Done when**
- [ ] A stranger goes from sign-up to a live bot in under 10 minutes without help, on a test
      plan.
- [ ] Every number on the analytics screens matches the hand-calculated fixtures.

**Interview takeaway:** self-serve onboarding, payment webhooks, idempotency with money,
defining metrics precisely, percentiles vs averages, pre-aggregation.
**Decisions:** D-021, D-022.

### Phase 7 — Production on AWS

> **Not planned (25 Nov 2026).** Replyo is a personal resume project: it runs locally with one
> command, and a later demo may go to Railway (the always-on api and worker, Postgres with
> pgvector, Redis) or Vercel (static parts only). This section is kept as the design for running
> it at scale. After Phase 6 the codebase was reviewed and hardened instead (docs/REVIEW.md).

**In simple words:** Move from the laptop to a real, monitored, backed-up, auto-deploying setup
in Mumbai, prove it holds load, and open a live demo you can link from your resume.

**We build**
- Terraform: network (VPC), load balancer + WAF, ECS Fargate (api, worker), RDS PostgreSQL
  (encrypted, backups), ElastiCache Redis, S3 + CloudFront (the bubble, link pages and kit
  assets), Secrets Manager, KMS.
- Delivery pipeline: GitHub Actions → build images → scan → push to ECR → run migrations →
  deploy with automatic rollback. AWS access through OIDC (no stored AWS keys). Staging
  first, production after approval.
- A **staging bot** on the real webhook path (load balancer + WAF) — never your dev bot.
- Monitoring: Sentry, CloudWatch logs and metrics, alarms (queue lag, failed sends, LLM
  errors, signature and secret-header failures, Telegram drift check, chat API errors, DB/Redis
  health), an admin-only queue dashboard.
- Backups plus a real restore drill; runbooks (Meta token expired, Telegram token leaked, a
  secret API key leaked, LLM outage, queue backlog, data breach).
- Load test with k6; security pass (OWASP checklist, ZAP scan, dependency and image scans).
- **Live demo:** a demo account with a Q&A bot on its shareable link and the example shop, on
  tight budgets.
- README: one-command local setup, architecture diagram, env table, testing, deploying.
- **Release v1.0:** a changelog; the README links the live demo (D-046).
- Stretch: a nightly automated chat with the staging bot on real Telegram (to investigate:
  Telegram's test environment, or the bot-to-bot messaging added in Bot API 10.0).

**Done when**
- [ ] A push to `main` deploys automatically and rolls back on failure.
- [ ] Alarms proven to fire; restore drill completed and timed.
- [ ] Load test meets the targets in section 11.
- [ ] The staging bot answers through the real webhook path.
- [ ] The live demo works from a phone, and README setup works on a clean machine.

**Interview takeaway:** infrastructure as code, zero-downtime deploys, observability, DR.
**Decisions:** D-025.

### After Phase 7 — WhatsApp live check (before the first real WhatsApp business)

Not part of this build, because we test only on Telegram (D-034). Before any business goes live
on WhatsApp, we connect Meta's test number and run a one-day checklist:
- signature verification;
- every message type;
- status and pricing webhooks;
- the 24-hour window and templates;
- error codes;
- media download.

Any difference from our recorded payloads becomes a new contract test.

## 9. Tech stack (final picks)

| Area | Pick | Why (details in DECISIONS.md) |
|---|---|---|
| Runtime | Node.js 24 LTS, TypeScript 6.0 (strict) | Your brief; LTS for stability. TypeScript 7 (the new Go-based compiler) waits until typescript-eslint supports it |
| HTTP | Express 5 | Your brief; async errors handled natively |
| Validation | zod | One tool for env, requests, webhooks and AI tool arguments |
| Database | PostgreSQL 17 + pgvector ≥ 0.8 | Your brief; RLS for isolation; vectors next to the data |
| DB access | Drizzle ORM + SQL migrations | Typed, close to SQL (D-010) |
| Queue | BullMQ on Redis 7 | Your brief |
| Channels | WhatsApp Cloud API + Telegram Bot API + the web (our chat API), behind one adapter interface; our own small Telegram client | D-031, D-035, D-052 |
| Developer kit | `@replyo/client` (framework-free TypeScript) + `@replyo/react` (React 18+, ready for Next.js, scoped CSS variables), published to npm with provenance | Layered like RainbowKit on wagmi (D-052) |
| Website bubble | A small loader script plus the React kit compiled with Preact (tiny and React-compatible), inside an iframe | Fast on Indian mobile networks; isolated from the host page (D-047) |
| Real-time | Server-Sent Events for the public chat API; Socket.IO + Redis adapter for the dashboard | Plain HTTP any client can use, resuming after a drop (D-052); rooms and multi-server for the dashboard (D-020) |
| Auth | Better Auth | Sessions, organisations, invites, 2FA; data in our DB (D-019) |
| AI | OpenAI by default, behind a provider interface; DeepSeek optional | D-011 |
| Embeddings | `text-embedding-3-small` (1536 dimensions) | D-014 |
| Dashboard | React + TypeScript + Vite, TanStack Query, React Router, Tailwind + shadcn/ui, Recharts | Fast, accessible components; its test chat is the kit's own `<ChatPanel />` |
| Files | S3 (MinIO locally) | |
| Email | Amazon SES (Mailpit locally) | |
| Logs and errors | pino with masking and token redaction, Sentry with scrubbing | D-023 |
| Tests | Vitest, Supertest, real Postgres/Redis in Docker, fake channel APIs, Testing Library (kit), Playwright, k6, AI eval set; live tests on Telegram | D-026, D-034 |
| Infra | Docker (one bundled file per service on distroless images — D-040), Terraform, ECS Fargate, RDS, ElastiCache, S3, CloudFront, ALB, WAF, Secrets Manager, KMS in `ap-south-1` | D-025 |
| CI/CD | GitHub Actions with OIDC to AWS | |
| Billing | Razorpay Subscriptions | Phase 6 |
| Monorepo | pnpm workspaces | D-002 |
| License | MIT | D-046 |

## 10. Repository layout

```text
replyo/
├─ apps/
│  ├─ api/            Express: webhooks, chat API, REST API, WebSocket, auth
│  ├─ worker/         BullMQ workers: events, ai, outbound, ingest, media, notify, maintenance (+ the dev-only Telegram poller)
│  ├─ migrate/        Database CLI: bootstrap, migrate, seed, connect channels
│  ├─ dashboard/      React + Vite builder dashboard
│  ├─ web-chat/       The script-tag bubble (loader + iframe page) and shareable link pages, built from the kit
│  └─ mock-channels/  Fake WhatsApp Cloud API + fake Telegram Bot API + a fake store API (dev and tests only)
├─ packages/
│  ├─ client/         @replyo/client: the chat API from any JavaScript (published to npm)
│  ├─ react/          @replyo/react: provider, chat components, hooks, themes (published to npm)
│  ├─ core/           Business logic: bots, AI turn, RAG, tools, handoff, policies (no Express/BullMQ inside)
│  ├─ db/             Schema, SQL migrations (incl. RLS), withTenant(), seed
│  ├─ channels/       Adapter interface + whatsapp/, telegram/ and web/: auth, parsing, sending, formatting, errors
│  ├─ llm/            Provider interface, OpenAI-compatible and mock providers, prices
│  ├─ crypto/         Envelope encryption, keyed hashes, random tokens
│  ├─ queue/          Queue names, job options, retry backoff
│  ├─ shared/         IDs, graceful shutdown, health checks
│  ├─ config/         Environment loading and validation
│  └─ observability/  Logger with masking and token redaction, Sentry
├─ examples/
│  └─ nextjs-shop/    A small shop using @replyo/react (Phase 3)
├─ plugins/           Extra tools and order connectors, without editing the core (D-048)
├─ evals/             Golden question sets and runner
├─ infra/terraform/   AWS (Phase 7)
├─ scripts/           Build script, demos, local helpers
├─ docs/              PLAN, ARCHITECTURE, SECURITY, EDGE_CASES, DECISIONS, BRIEF
├─ docker-compose.yml
├─ .env.example
└─ .github/workflows/ CI and CD
```

## 11. Quality targets

| What | Target |
|---|---|
| Webhook acknowledged (both apps) | p99 under 500 ms |
| AI reply after the customer's last message | p90 under 10 s (includes the 2.5 s burst wait) |
| Lost messages | 0 — every inbound message ends answered, handed off, or visibly failed |
| Duplicate replies | under 0.1% (only possible on network timeouts — D-006) |
| Uptime (MVP) | 99.5% per month |
| AI eval pass rate | ≥ 90% overall, 100% on safety cases |
| Restore from backup | under 1 hour, tested |
| Website bubble | loader under 10 KB; the chat opens in under 1 s on 4G |
| `@replyo/react` | under 30 KB gzipped (React not counted); works with React 18 and 19 |
| Developer setup | from `npm install` to a working chat in under 5 minutes |

## 12. Risks and what we do about them

| Risk | Impact | Plan |
|---|---|---|
| WhatsApp is never tested live in this build | Surprises when the first WhatsApp business goes live | The shared core is tested live through Telegram; WhatsApp contract tests from Meta's documented payloads; a one-day live check before launch (D-034) |
| Meta approvals are slow (verification, Tech Provider, App Review) | WhatsApp launch delayed | Off our path: we build and test on Telegram, and WhatsApp starts with bring-your-own (D-029) |
| AI gives wrong answers | Lost trust, wrong prices | Answer only from retrieved content; "not sure" + the owner's contact or a person; eval set as a gate |
| Weak Hinglish retrieval | Poor answers | Rewrite the question into English before searching; Hinglish eval cases |
| Cost blow-up (WhatsApp + AI) | Losses | Burst merging, no reply to "ok", daily budgets, cost dashboard, alerts |
| WhatsApp policy or price changes | Breakage or surprise bills | Only business-scoped bots on WhatsApp (D-050); pricing read from webhooks; dated rate card |
| Telegram's terms on AI and data change | A bot could be banned | Explicit consent, a privacy page per bot, minimal data; terms re-checked every phase |
| Telegram changes fast (Bot API 9.0 in April 2025 → 10.5 in November 2026) | New fields or behaviours break parsing | Request only the updates we use, ignore unknown fields, pin behaviour with contract fixtures, read the changelog each phase |
| A business's Telegram bot token leaks (pasted somewhere, a screenshot) | Someone reads or sends as that business | Encrypted storage, token redaction, a 15-minute drift check, a "revoke in @BotFather" runbook |
| WhatsApp is where most Indian customers talk to businesses | Telegram alone may not sell | WhatsApp stays the main market; Telegram is the test channel and a second channel |
| Data leak across businesses | Fatal for trust, legal exposure | RLS + composite keys + isolation tests in CI |
| Personal-data breach | DPDP penalties up to ₹250 crore | Encryption, masking, least privilege, runbook, 72-hour process |
| Meta's own Business Agent competes | Fewer users | Differentiate: every channel and bot type in one place, a developer kit, Indian languages, ₹ cost control, DPDP |
| LLM, Meta or Telegram outage | Delayed replies | Retries, circuit breaker, fallback message, handoff |
| Public code helps attackers find bugs | Exploits against the live demo | Nothing relies on secrecy; the same CI security checks; GitHub's private vulnerability reporting switched on |
| Strangers abuse the public demo's bubble, link or kit | Your OpenAI bill, spam in the inbox | Per-visitor, per-IP, per-key and per-bot limits, a daily AI budget, OpenAI's own monthly spend cap, a bot check, allowed domains only (D-047, D-052) |
| Start-from-scratch bots used as free general chatbots | Your OpenAI bill; Meta's WhatsApp ban | Per-bot budgets and limits; scratch bots can never use WhatsApp (D-050) |
| One engine for many bot types grows complicated | A change for one type breaks another | Types are presets of a few on/off skills, not separate code paths; contract tests and evals run for every type |
| A public SDK is a promise | A breaking change breaks developers' apps | Semver and a changelog; a deprecation warning for one minor version before anything is removed; the chat API is versioned (`/v1`) |
| A malicious release of the kit on npm (stolen account, poisoned build) | Developers install malware | npm 2FA, publishing only from CI with provenance, no install scripts, lockfile review (D-042) |
| Solo bandwidth and scope creep | Delays | Strict phase gates; "stretch" items are optional |

## 13. Open questions for you (my default in bold)

1. **LLM provider** → **OpenAI.** DeepSeek works through the same interface, but it stores
   data in China (a data-transfer and trust question for Indian businesses) and has no
   embeddings API.
2. **Hosting budget** → **build for ECS Fargate** (roughly $100–180/month for a prod-like
   setup; the NAT gateway and load balancer are fixed costs; staging can be torn down between
   demos). Cheaper alternative: one EC2 machine with Docker Compose (~$25–40/month), less resilient.
3. **Auth** → **Better Auth library**, rather than writing our own (more to learn and explain,
   more risk) or a paid service.
4. **Voice notes** → **polite fallback in Phase 1; transcription as a Phase 2 stretch** (both
   apps). Or later?
5. **Telegram mode** → **one bot per business** (the owner pastes its BotFather token). Later
   option: a Telegram Business connection, so customers chat with the shop's own account (no
   Premium needed since May 2026, but replies only within 24 hours of the customer's last message).
6. **WhatsApp go-live** → **built and contract-tested in this build; a one-day live check before
   the first real WhatsApp business.** Or should all WhatsApp work wait until after Phase 7?
7. **AI consent on WhatsApp** → **notice only, as today; one-tap consent as a per-business
   option.** On Telegram, consent is required by its terms.
8. **Registered business?** Only needed for Meta Business Verification before a WhatsApp
   launch — not for this build.
9. **Pilot:** is there a real business, institute or creator that could try Replyo after
   Phase 4 (the builder) — ideally one whose users are on Telegram?
10. **Domain name** for staging/production and the privacy pages (Telegram bots need a
    privacy-policy link).
11. **Open source?** → decided 24 Nov 2026: **yes, under the MIT license**; it's a personal
    project for your resume, with a live demo in Phase 7 (D-046).
12. **When does the website chat come?** → decided 24 Nov 2026: **Phase 3** (D-047). Since plan
    v1.3 it ships with the developer kit, and the team inbox moves to Phase 5.
13. **When does the repo go public?** → **by the end of Phase 3**, when the kit is published on
    npm (its pages link to the source). Earlier is fine too: nothing in it is secret.
14. **What is Replyo?** → decided 24 Nov 2026: **a chatbot builder**; customer care is one bot
    type among four (D-050).
15. **A developer kit like RainbowKit?** → decided 24 Nov 2026: **yes, React first**
    (`@replyo/react` on `@replyo/client`); a Web Component and React Native later (D-052).
16. **npm package names** → **`@replyo/client` and `@replyo/react` if the `replyo` scope is free
    on npm**, otherwise under your npm username. Decided in Phase 3, with your npm account.
17. **Ask first: the AI or a person?** → **the AI first**, with a person one message away when
    the bot has handoff; a per-bot "ask first" switch in Phase 5 if you want it.

## 14. Glossary (simple words)

| Term | Meaning |
|---|---|
| Webhook | Meta or Telegram calling our URL to say "something happened" (a new message, a delivery receipt, a button tap). |
| Signature (HMAC) | A stamp Meta computes from the message and a shared secret; we recompute it to prove the webhook is genuine and unchanged. |
| Secret token (Telegram) | A random password we give Telegram when we set the webhook; Telegram sends it back on every request, which proves the request came from Telegram. |
| Queue / job / worker | A to-do list (queue) of tasks (jobs) done in the background by worker programs, so the webhook can answer fast. |
| Idempotency | Doing something twice has the same effect as doing it once (same message ID → saved once). |
| At-least-once | We guarantee a job runs — maybe more than once. Combined with idempotency, the effect is "exactly once". |
| Debounce | Wait a moment for the customer to finish sending several messages, then reply once. |
| Lease | A lock with an expiry time; if the worker holding it crashes, the lock frees itself. |
| Exponential backoff + jitter | Retry after 5 s, 10 s, 20 s… plus a random bit, so retries don't stampede. |
| Reconciler | A periodic sweeper that finds stuck work and puts it back in the queue. |
| Account (tenant) | One user of Replyo — a business, a creator or a team. An account can have many bots; the database keeps accounts apart. |
| Bot (in Replyo) | One chatbot with its own type, instructions, content and channels. On Telegram, "bot" also means the Telegram account it answers from. |
| Bot type (template) | A starting preset — Q&A, customer care, lead capture or start from scratch — that switches skills on or off. |
| Skill | One thing a bot can do: answer from content, hand over to a person, raise tickets, look up orders, collect leads. |
| Grounded answers | Answers only from the bot's own content; otherwise "I don't know". |
| Shareable link | A bot's own chat page on Replyo's domain, so no website is needed. |
| SDK / UI kit | Ready-made code developers install: `@replyo/client` (the logic) and `@replyo/react` (the chat components). |
| Headless | Using the kit's logic (a hook) with your own design instead of its components. |
| Publishable key / secret key | `pk_…` goes in browsers and can only chat with one bot; `sk_…` stays on servers and is stored only as a hash. |
| Server-Sent Events (SSE) | A plain HTTP connection the server keeps open to push live events; after a drop it resumes where it left off. |
| Row-Level Security (RLS) | A PostgreSQL feature that hides rows not matching a rule (here: "tenant_id = current account"), enforced by the database itself. |
| Channel / channel adapter | A messaging app (WhatsApp, Telegram) / the small piece of code that translates between that app and Replyo. |
| Bot, BotFather, bot token | On Telegram, a business's chat account is a "bot", created in the @BotFather chat. The token is its password: whoever has it controls the bot. |
| Update / `update_id` | One event Telegram sends a bot (a message, a button tap, a block); `update_id` numbers them, and we use it to drop duplicates. |
| Long polling | Our server asks Telegram "anything new?" and waits up to 25 s for an answer — used on your laptop instead of a webhook, so no public URL is needed. |
| Deep link | A `t.me/ShopBot?start=diwali_ad` link that opens the bot and tells us where the customer came from. |
| Inline button / callback | A button under a bot message; tapping it sends us a small piece of data (≤ 64 bytes) that we check against the database. |
| "Share my phone number" | A Telegram button (`request_contact`) that sends the customer's own, Telegram-verified number — only when they tap it. |
| AI consent | The customer's recorded "yes" to having their messages processed by AI; required on Telegram before any AI call. |
| Embedding | A list of numbers that captures the meaning of a text; similar meanings sit close together. |
| Vector search | Finding stored texts whose embeddings are closest to the question's embedding. |
| RAG | Retrieval-Augmented Generation: first fetch the relevant business info, then let the AI answer using only that. |
| Hybrid search / RRF | Combining meaning-based and keyword-based results into one ranking (Reciprocal Rank Fusion). |
| Tool calling | The AI asks our code to run a function (e.g. check order 1042); our code runs it safely and returns the result. |
| Prompt injection | Text that tries to trick the AI into breaking its rules ("ignore previous instructions…"). |
| SSRF | Tricking our server into fetching internal addresses (like cloud credentials) through a "website URL" field. |
| 24-hour window | On WhatsApp, after a customer messages, the business may send free-form replies for 24 hours; after that only pre-approved templates. Telegram bots have no such window. |
| Template message | A pre-approved WhatsApp message format, required to message a customer outside the 24-hour window. |
| WABA / phone_number_id / wamid | WhatsApp Business Account / Meta's ID for a business number / ID of one WhatsApp message. |
| Circuit breaker | After repeated failures of a dependency, stop calling it for a while and use a fallback. |
| Data Fiduciary / Data Processor | Under DPDP: the business decides why data is used (fiduciary); Replyo processes it on the business's behalf (processor). |
| SLO | A target for how well the system performs (e.g. 90% of replies under 10 s). |
| Infrastructure as code | Servers and networks described in files (Terraform), so environments can be rebuilt exactly. |

## Sources

- Meta — [Pricing on the WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
- Meta — [Pricing updates for service and utility messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/non-template-messages/)
- Meta — [AI providers on the WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers)
- TechCrunch — [WhatsApp changes its terms to bar general-purpose chatbots](https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform/)
- Telegram — [Bot API reference](https://core.telegram.org/bots/api)
- Telegram — [Bot API changelog](https://core.telegram.org/bots/api-changelog)
- Telegram — [Webhooks guide](https://core.telegram.org/bots/webhooks)
- Telegram — [Bots FAQ (limits, polling and webhooks)](https://core.telegram.org/bots/faq)
- Telegram — [Bot features (deep links, privacy mode, business bots)](https://core.telegram.org/bots/features)
- Telegram — [Bot Platform Developer Terms of Service](https://telegram.org/tos/bot-developers)
- Telegram — [Standard Bot Privacy Policy](https://telegram.org/privacy-tpa)
- Hogan Lovells — [India's DPDP Act brought into force](https://www.hoganlovells.com/en/publications/indias-digital-personal-data-protection-act-2023-brought-into-force-)
- Khaitan & Co — [DPDP Rules ERGO note, Nov 2025](https://www.khaitanco.com/sites/default/files/2025-11/ERGO%20-%20Digital%20Personal%20%20Data%20Protection%20Rules%20-%2015%20November%202025.pdf)
- Bar & Bench — [MeitY notifies final DPDP Rules 2025](https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025)
- India Briefing — [DPDP Rules 2025 notified](https://www.india-briefing.com/news/dpdp-rules-2025-india-data-protection-law-compliance-40769.html/)
