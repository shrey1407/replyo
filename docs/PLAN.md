# Replyo — Project Plan

> **Every customer, answered.**
> Plan v1.2 · 24 Nov 2026 · Status: **Phase 1 built (24 Nov 2026) — your live check with real
> AI replies next, then Phase 2**
> v1.1: Telegram is now a second channel, and all live testing happens on Telegram (your
> addition of 24 Nov 2026 — see the addendum in [BRIEF.md](BRIEF.md)).
> v1.2: Replyo is open source under the MIT license — a personal project for your resume, with
> a live demo. A chat widget for businesses' own websites and apps joins WhatsApp and Telegram
> (Phase 3). Order data comes from Shopify, an order CSV or the business's own API (your
> additions of 24 Nov 2026 — see Addendum 2 in [BRIEF.md](BRIEF.md)).

Start here. This file is the map; the other docs go deeper.

| Doc | What's inside |
|---|---|
| [BRIEF.md](BRIEF.md) | Your original brief, unchanged, plus your later additions |
| **PLAN.md** (this file) | Big picture, phases, "done" checklists, risks, open questions |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How it works inside: message flow, queues, AI pipeline, channels, data model, real-time, AWS |
| [SECURITY.md](SECURITY.md) | Threats and defences, privacy law (DPDP) and platform terms, incident plan |
| [EDGE_CASES.md](EDGE_CASES.md) | 230+ edge cases: what happens, which phase handles it, how it is tested |
| [DECISIONS.md](DECISIONS.md) | Every big design choice: options, pick, why — your interview notes |

---

## 1. Replyo in one minute

A customer messages a shop — in the chat bubble on its website or app, on its Telegram bot, or
on its WhatsApp number: *"bhaiya mera order kab aayega? 1042"*

1. Telegram (or Meta, for WhatsApp) forwards the message to Replyo's webhook; the website
   widget sends it to Replyo directly.
2. Replyo checks it really came from Telegram or Meta, **saves it**, and only then says "got it".
3. A background worker works out which business it belongs to, waits ~2 seconds in case
   more messages are coming, and works out what the customer wants.
4. It searches the business's own information (policies, products) and, through a safe
   "tool", looks up the order — only if that order belongs to this customer's phone number.
   WhatsApp gives us the number; on Telegram the customer shares it once, with one tap; on the
   business's own site, a logged-in customer is vouched for by the site itself.
5. The AI writes a short reply **in the customer's language and style** (Hinglish here) and
   Replyo sends it back through the same app or widget — usually within 10 seconds.
6. If the AI isn't sure, or the customer asks for a person, the chat moves to the shared
   inbox, the AI goes quiet in that chat, and a human takes over.
7. The owner sees it all live in the dashboard: chats from every channel, what the AI couldn't
   answer, reply speed, and the ₹ cost per day.

On Telegram there is one extra step at the very start: a short notice with an **Agree** button.
Telegram's rules say a customer's messages may only go to an AI after they explicitly agree.
The website widget shows a short AI and privacy notice before the first message.

Replyo is **open source** (MIT): anyone can read the code and run the whole system with one
command (D-046).

## 2. The big picture

```mermaid
flowchart LR
    C1["Customer on WhatsApp"] <--> M["Meta WhatsApp Cloud API"]
    C2["Customer on Telegram"] <--> TG["Telegram Bot API"]
    C3["Customer on the business's site or app"] <-->|chat widget: HTTPS + WebSocket| API
    M -->|signed webhook| API["Replyo API"]
    TG -->|webhook with secret header| API
    API -->|save first| DB[("PostgreSQL + pgvector")]
    API -->|then queue a job| Q[("Redis + BullMQ")]
    Q --> W["Workers + channel adapters"]
    W <-->|read and write| DB
    W <-->|understand and answer| LLM["LLM provider"]
    W <-->|order status| SH["Shopify, order CSV or the business's own API"]
    W -->|send reply| M
    W -->|send reply| TG
    W -->|live events| Q
    Q -->|pub/sub| API
    API <-->|REST + WebSocket| D["Dashboard - React"]
    D --- T["Owner and agents"]
```

Four ideas carry the whole design:

- **Save first, work later.** The webhook only verifies, saves and queues. Slow work (AI,
  sending) happens in background workers, so a crash never loses a message.
- **Safe to repeat.** Every step can run twice without a double effect (idempotency),
  because retries and duplicates *will* happen.
- **Walls between businesses.** Every row has a `tenant_id`, and the database itself
  (Row-Level Security) blocks cross-business access — even if our code has a bug.
- **One core, many channels.** WhatsApp, Telegram and the website chat widget each get a thin
  adapter that translates;
  everything else — saving, retries, AI, handoff, analytics — is shared and tested once.

## 3. Rules we never break

1. **Never lose a customer message.** It is saved before we say "received". Every message
   ends up answered, handed to a human, or visibly flagged as failed — never silently dropped.
2. **Never mix businesses' data.** Enforced by code *and* by the database, and tested on
   every commit.
3. **The AI never makes things up about the business.** It answers from the business's own
   data, or says "I'm not sure" and offers a human.
4. **Security and privacy from day one** — not bolted on in Phase 6.
5. **Anything can crash at any moment, and the system heals itself.**
6. **No secrets in code.** All configuration comes from environment variables, checked at
   startup.
7. **Every phase ships with tests** — webhook, queue and tenant isolation above all.
8. **Every message costs something.** WhatsApp charges per delivered reply (since 1 Oct 2026)
   and every AI reply costs tokens on either app, so we never send a message that isn't needed.
9. **Each app's rules are our rules.** Meta's and Telegram's terms are part of the security
   model: breaking them could get every business on that app banned.

## 4. What I changed or added to your brief (and why)

| # | Change | Why |
|---|---|---|
| 1 | Added **Phase 0 — Foundations** | Repo, Docker Compose, config, masked logging, database safety (RLS), CI. Everything later stands on it. |
| 2 | **Tests and CI start in Phase 0**, not Phase 6 | Bugs are cheapest the day they're written. Phase 6 adds deploy, load tests and hardening. |
| 3 | Privacy work spread across phases | Log masking (P0), STOP opt-out and Telegram consent (P1), delete-my-data + retention (P3). Privacy can't wait until the end. |
| 4 | AI **tools** and the **handoff switch** in Phase 2; the **inbox UI** in Phase 3 | The AI needs tools and a way to say "I need a human" before any screen exists. |
| 5 | Customer **order data is never put into the AI search index** | Otherwise a clever question could pull one customer's order into another customer's answer. |
| 6 | Cost tracking uses **Meta's own billing data from webhooks** plus a dated price table | Prices change (they just did, on 1 Oct 2026); this stays correct without code changes. |
| 7 | **Fake WhatsApp and fake Telegram APIs** (`mock-channels`) + a chat simulator | Automated tests must not depend on the internet, and CI can't chat on real Telegram. |
| 8 | Meta Business Verification is **off the critical path** | We build and test on Telegram; Meta's approvals only matter before a real WhatsApp launch. |
| 9 | Bot is **strictly business-scoped**, on both apps | Meta has banned general-purpose AI assistants on the WhatsApp Business API since 15 Jan 2026; customer support for a business is allowed. Telegram has no such ban, but a focused bot is cheaper and safer. |
| 10 | Billing stays in **Phase 5** | The brief's stack list says "Billing (phase 2)" but the phase list says Phase 5. I kept Phase 5: billing is pointless before the product works. |
| 11 | **Telegram as a second channel**, through a channel-adapter layer (D-031) | Your addition. One shared core means the hard parts (dedupe, AI, handoff, analytics) are written and tested once. |
| 12 | **All live testing on Telegram** (D-034) | Your addition. Telegram bots are free and instant, with no business verification. WhatsApp-only rules are covered by the fake Meta API and recorded payloads, plus a one-day live check before the first real WhatsApp business. |
| 13 | **Explicit AI consent on Telegram** (D-037) | Telegram's developer terms require explicit, revocable consent before user data goes to an AI. It costs one tap, at the moment Telegram already shows a Start button. |
| 14 | **Open source under MIT** (D-046) | Your addition. It's a personal project for your resume: the simplest, best-known license lets anyone read, run and reuse it. |
| 15 | **A chat widget for businesses' own websites and apps**, a third channel through the same core, in Phase 3 (D-047) | Your addition. It reuses the live-update layer the inbox needs. It runs in an isolated iframe, and a logged-in customer is vouched for by the business's own server, so order lookups need no phone. |
| 16 | **Plugins instead of forks**, plus a built-in "your own API" order connector, in Phase 2 (D-048) | Your forking idea works, but forks drift and miss security fixes. A plugin folder and a documented HTTP connector let a business add tools and order sources without touching the core. |
| 17 | **Abuse limits for anonymous website visitors** (Phase 3) | Anyone on the internet can open the widget. Per-visitor and per-business limits, AI budgets and a bot check stop strangers from burning a business's AI budget. |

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
  Platforms like Replyo are not explicitly addressed, so we keep every bot scoped to its
  business, and we alert if Meta ever tags our messages with the `general_purpose_ai` category.
- **Meta now sells its own AI "Business Agent"** (charged per token since Aug 2026). That
  is a competitor. Replyo's edge has to be: Hinglish quality, order lookups, a human inbox,
  analytics, cost control and DPDP tooling.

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
- [ ] **Shopify Partners** account → free development store with ~10 test orders. Put **your
      Telegram account's phone number** on some of them, so "Share my phone number" can match.
- [ ] **GitHub** repo — private while we build, public whenever you like (nothing in it is
      secret; my suggestion is after Phase 3, when it works end to end). Before it goes public:
      an MIT `LICENSE` file and a short note on how to report security bugs (D-046). Free
      **Sentry** project.
- [ ] **AWS** account: MFA on root, an admin user via IAM Identity Center, a $30 budget alarm,
      region `ap-south-1` (Mumbai). Needed by Phase 6 — together with a third bot, the
      **staging bot**, because one bot can't be polled by your laptop and get webhooks on AWS at
      the same time.
- [ ] A **domain name** with privacy-policy and terms pages (Telegram requires a privacy policy
      for bots; Phase 5 generates one per business).
- [ ] **Razorpay** test-mode account (Phase 5).

**Only before a real WhatsApp launch (not needed for this build):**

- [ ] Meta developer account + Business portfolio → an app with the WhatsApp product → test
      number (max 5 recipients; temporary tokens expire in 24 h).
- [ ] Meta Business Verification (needs legal business documents; without it, businesses use
      the bring-your-own path — D-029).
- [ ] A payment method on the WhatsApp Business account.

## 8. The phases

| Phase | Goal in one line | Size (rough focused days) |
|---|---|---|
| **0 Foundations** | A safe workshop: repo, Docker, config, masked logs, DB isolation, CI | 2–3 |
| **1 Chat ↔ AI** | Customer messages the business's Telegram bot → reliable AI reply (WhatsApp proven with fakes) | 7–9 |
| **2 Knowledge + tools** | AI answers from the business's data and looks up orders | 9–11 |
| **3 Dashboard + handoff** | Team logs in, live inbox for both apps, takes over chats; delete-my-data | 10–12 |
| **4 Analytics + cost** | Owner sees quality, gaps and ₹ cost, per app | 4–5 |
| **5 Onboarding + billing** | A new business signs up, connects its Telegram bot (or WhatsApp) and pays | 7–9 |
| **6 Production** | AWS, auto-deploys, monitoring, backups, load test, README | 5–7 |

Sizes are rough guesses for planning; we re-estimate after Phase 1. Telegram adds a few days to
Phases 1–2. Phase 5 gets shorter, because Embedded Signup moves to later and there is no more
waiting on Meta approvals. Edge cases for each phase are the rows tagged with that phase in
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
  play a WhatsApp or a Telegram customer.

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

### Phase 2 — Knowledge base, RAG and tools

**In simple words:** We teach the AI about each business. The owner adds a website, PDFs,
FAQs and a product list. Replyo cuts them into small pieces, turns each piece into a "meaning
fingerprint" (an embedding) and stores it. When a customer asks something, we find the most
relevant pieces and the AI answers only from them. The AI also gets tools — buttons it can
press — to check an order, the shop's hours, search products, create a ticket, or ask for a
human.

**We build**
- Sources API (protected by an admin key until the Phase 3 UI): website URL (SSRF-safe
  crawler), PDF, FAQ, product CSV, order CSV.
- `ingest` worker: extract text → cut into chunks → skip duplicates → embed → swap old
  content for new in one step; clear error messages; per-business limits.
- Hybrid search (meaning + keywords) scoped to the business; FAQ boost; confidence score.
- AI turn v2: *understand* step (language, intent, English search query) → search →
  *answer* step with tools.
- Tools: `get_order_status` (Shopify, order CSV or the business's own API; the order's phone
  must match the customer's verified phone), `list_my_recent_orders`, `search_products`, `get_store_hours`,
  `create_support_ticket`, `handoff_to_human` (flips the chat to human mode; the inbox screen
  comes in Phase 3).
- **Telegram phone verification:** when an order tool needs a phone, a one-tap "Share my phone
  number" button; only the sender's own contact card counts (D-036).
- **Order connectors (D-048):** Shopify, order CSV, and a documented **"your own API"**
  connector for brands with their own systems. The business exposes one endpoint ("give me
  order 123"); Replyo signs each request, waits at most 5 seconds, checks the answer's shape,
  and does the identity check itself.
- **Plugins (D-048):** tools and order connectors share one small, versioned interface. A
  business that runs Replyo itself adds its own in a `plugins/` folder instead of editing the
  core; the core still enforces identity checks for every tool.
- Safety: prompt-injection defences, sensitive-number redaction (card / OTP / Aadhaar /
  PAN), link allowlist, extra rules for clinics.
- Knowledge-gap log: questions the AI couldn't answer.
- AI usage and cost recorded per call; per-business daily AI budget.
- Eval harness: ~150 golden questions for a demo D2C store and a demo clinic (English, Hindi,
  Hinglish, injection attempts, off-topic) with a pass-rate report; answers checked in both
  apps' formatting.
- Stretch: voice-note transcription.

**Tests:** SSRF suite · nasty-file parsers · chunker · search never returns another
business's chunks · order tool refuses phone mismatch · a forwarded contact card never unlocks
orders · lookup rate limit · budget guard · "your own API" connector: signatures, timeouts, malformed
answers, and a wrong order never shown even if the business's API returns it.

**Done when**
- [ ] Eval pass rate ≥ 90%, and 100% on injection, "never invent prices" and
      "someone else's order" cases.
- [ ] On Telegram: "where's my order?" → one tap to share the phone → the right order status.
- [ ] Unanswerable questions → "not sure" + offer of a human, and they appear in the gap log.
- [ ] Bad files fail with clear, human-readable reasons.
- [ ] A sample store with its own API (a small fake in `mock-channels`) answers "where's my
      order?" end to end, and a sample plugin adds a tool without touching the core.

**Interview takeaway:** RAG, embeddings, hybrid search, tool calling, prompt injection, SSRF,
proving identity on a channel that doesn't give you a phone number, plugin interfaces.
**Decisions:** D-012 – D-015, D-028, D-036, D-048.

### Phase 3 — Dashboard, inbox and human handoff

**In simple words:** The business gets a website. The team logs in, sees every chat from both
apps update live, and takes over when the AI hands off. Agents reply from the browser; the AI
stays quiet in that chat until it is handed back. Owners manage knowledge, hours and team.
Customers can say "delete my data" and it really happens. And businesses get a **chat widget for
their own website or app**: one line of code adds a chat bubble that talks to the same AI.

**We build**
- Auth (Better Auth library): login, secure sessions, roles (owner / admin / agent),
  invites, password reset, email verification, rate limits, CSRF protection, audit log.
- REST API with role checks on every route; live updates over WebSocket (Socket.IO).
- Inbox:
  - lists and filters (including by app);
  - chat view with an app badge;
  - a composer that follows each app's rules — WhatsApp: free text is blocked once the 24-hour
    window has closed; Telegram: no window, but nothing can be sent to a customer who blocked
    the bot;
  - claim / assign / resolve, hand back to AI, internal notes;
  - delivery ticks (WhatsApp), retry for failed sends, browser notifications, AI summary on
    handoff.
- Handoff triggers: customer asks; AI unsure; same question repeated; angry customer; tool
  failure; budget used up. Messages aware of business hours; email alert if a handoff sits
  unclaimed for 15 minutes.
- Knowledge-base screens, a "Test your bot" playground, settings (profile, hours, holidays,
  AI on/off, tone, privacy link, retention), and a Channels page (status of each bot and
  number, drift warnings).
- Customer photos/documents in the inbox (stored in S3, displayed safely; Telegram files up to
  20 MB).
- Privacy: "delete my data" (WhatsApp keywords, Telegram `/delete_my_data`, or the dashboard),
  retention purge job, export of one customer's data.
- **Chat widget for the business's own website or app (D-047):**
  - one `<script>` line, or a React component, adds a chat bubble; mobile apps show it in a
    WebView first (native SDKs later);
  - the chat runs in an iframe from Replyo's domain, so the host page and the widget can't read
    each other's data, and it only loads on the business's allowed domains;
  - anonymous visitors get answers from the knowledge base; a logged-in customer comes with a
    token the business's own server signs, which unlocks order lookups without a phone;
  - an AI and privacy notice before the first message; STOP and "delete my data" work as on
    the apps;
  - per-visitor, per-IP and per-business limits, with a bot check that switches on under
    attack;
  - replies arrive over the same WebSocket layer as the inbox; history stays in the browser,
    or follows a logged-in customer across devices;
  - the Channels page shows the snippet, theme settings and an install check.

**Tests:**
- auth flows · role matrix · cross-tenant API and WebSocket tests;
- handoff race (agent takes over while the AI is typing → the AI message is never sent) · claim race;
- XSS strings show as plain text;
- erasure leaves no customer data in DB, S3 or Redis, and covers the same person's WhatsApp
  contact when their verified phone matches;
- Playwright end-to-end: log in → reply → resolve;
- widget: forged identity tokens, unapproved domains, XSS in messages, rate limits, two tabs,
  and Playwright on a demo store page.

**Done when**
- [ ] An agent can run a full day of support from the inbox.
- [ ] On a demo store page: ask the widget a question, log in, check an order, hand off to an
      agent, and get the agent's reply — all in the browser.
- [ ] All tests above green.

**Interview takeaway:** sessions vs tokens, RBAC, WebSockets at scale, race conditions, DPDP
rights, embedding a widget safely in someone else's page (iframes, `frame-ancestors`, signed
identity).
**Decisions:** D-017 – D-020, D-047.

### Phase 4 — Analytics and cost tracking

**In simple words:** The owner sees how good the AI is and what it costs: the share of chats
the AI solved alone, how fast customers get answers, what people ask most, what the AI
couldn't answer (with one click to add the answer), and rupees spent per day on WhatsApp and
AI — split by app.

**We build**
- Support sessions: one customer issue; closes after 24 h of quiet or when an agent resolves it.
- Metrics: AI resolution rate, handoff rate, first-response time (median and p90, AI vs
  human), volume, top topics, grouped unanswered questions with "Add to FAQ", optional 👍/👎;
  every metric split by app; Telegram's AI-consent rate.
- Cost: WhatsApp cost from Meta's pricing data × dated rate card (₹), counting the free tier;
  Telegram messages are free; AI cost from token usage; cost per day, per app, per
  conversation and per AI-resolved conversation; budget alerts.
- Nightly rollups by the business's timezone plus a live "today"; CSV export protected
  against spreadsheet formula injection.

**Tests:** metric fixtures calculated by hand · IST day boundaries · a price change in mid-month ·
free-tier counting · per-app splits · CSV injection.

**Done when**
- [ ] Every number on the dashboard matches the hand-calculated fixtures.

**Interview takeaway:** defining metrics precisely, percentiles vs averages, pre-aggregation.
**Decisions:** D-021, D-022.

### Phase 5 — Self-serve onboarding and billing

**In simple words:** A new business can sign up, connect its website widget, Telegram bot or
WhatsApp number, add its information, test the bot and pay (Razorpay's test mode) — without
us.

**We build**
- Sign-up, email verification, 2FA for owners and admins, business creation with presets
  (D2C, clinic, coaching, retail).
- Onboarding checklist: connect a channel (widget, Telegram or WhatsApp) → add knowledge → set
  hours → test the bot → go live.
- **Telegram connection:** a guided BotFather walkthrough → paste the token → checks (format,
  `getMe`, not already connected to another business, webhook and commands set) → live in about
  a minute (D-032).
- A generated privacy-notice page per business — Telegram requires one, and the first-contact
  notice links to it.
- **WhatsApp connection:** bring-your-own Meta app (per-business webhook URL and secret),
  tested against the fake Meta API; Embedded Signup comes later (D-029). Checks: payment method
  present; number not already used by another business.
- Shopify connection (custom-app token first, OAuth later).
- Razorpay subscriptions: plans, trial, hosted checkout, signed and idempotent webhooks,
  plan limits, grace period, GST details. The browser's "payment success" is never trusted.
- Business data export and account deletion (30-day grace); a minimal, audited super-admin console.

**Tests:** sign-up → live Telegram bot end-to-end in staging · Razorpay test-mode lifecycle
(activate, charge, fail, halt, cancel, duplicate webhooks) · plan-limit enforcement · deletion
completeness.

**Done when**
- [ ] A stranger goes from sign-up to a live Telegram bot in under 10 minutes without help.

**Interview takeaway:** self-serve onboarding with third-party credentials, payment webhooks,
idempotency with money.
**Decisions:** D-029, D-032.

### Phase 6 — Production on AWS

**In simple words:** Move from the laptop to a real, monitored, backed-up, auto-deploying setup
in Mumbai, prove it holds load, and document everything.

**We build**
- Terraform: network (VPC), load balancer + WAF, ECS Fargate (api, worker), RDS PostgreSQL
  (encrypted, backups), ElastiCache Redis, S3 + CloudFront, Secrets Manager, KMS.
- Delivery pipeline: GitHub Actions → build images → scan → push to ECR → run migrations →
  deploy with automatic rollback. AWS access through OIDC (no stored AWS keys). Staging
  first, production after approval.
- A **staging bot** on the real webhook path (load balancer + WAF) — never your dev bot.
- Monitoring: Sentry, CloudWatch logs and metrics, alarms (queue lag, failed sends, LLM
  errors, signature and secret-header failures, Telegram drift check, DB/Redis health),
  admin-only queue dashboard.
- Backups plus a real restore drill; runbooks (Meta token expired, Telegram token leaked, LLM
  outage, queue backlog, data breach).
- Load test with k6; security pass (OWASP checklist, ZAP scan, dependency and image scans).
- README: one-command local setup, architecture diagram, env table, testing, deploying.
- **Public release:** the repo made public (if it isn't already) with the MIT license, a short
  security note and a changelog; the README links the live demo (D-046).
- Stretch: a nightly automated chat with the staging bot on real Telegram (to investigate:
  Telegram's test environment, or the bot-to-bot messaging added in Bot API 10.0).

**Done when**
- [ ] A push to `main` deploys automatically and rolls back on failure.
- [ ] Alarms proven to fire; restore drill completed and timed.
- [ ] Load test meets the targets in section 11.
- [ ] The staging bot answers through the real webhook path.
- [ ] README setup works on a clean machine.

**Interview takeaway:** infrastructure as code, zero-downtime deploys, observability, DR.
**Decisions:** D-025.

### After Phase 6 — WhatsApp live check (before the first real WhatsApp business)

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
| Channels | WhatsApp Cloud API + Telegram Bot API + our own website chat widget, behind one adapter interface; our own small Telegram client | D-031, D-035, D-047 |
| Chat widget | A small loader script plus a Preact (tiny React-compatible) UI inside an iframe | Fast on Indian mobile networks; isolated from the host page (D-047) |
| Real-time | Socket.IO + Redis adapter | Rooms, reconnects, multi-server (D-020) |
| Auth | Better Auth | Sessions, organisations, invites, 2FA; data in our DB (D-019) |
| AI | OpenAI by default, behind a provider interface; DeepSeek optional | D-011 |
| Embeddings | `text-embedding-3-small` (1536 dimensions) | D-014 |
| Dashboard | React + TypeScript + Vite, TanStack Query, React Router, Tailwind + shadcn/ui, Recharts | Fast, accessible components |
| Files | S3 (MinIO locally) | |
| Email | Amazon SES (Mailpit locally) | |
| Logs and errors | pino with masking and token redaction, Sentry with scrubbing | D-023 |
| Tests | Vitest, Supertest, real Postgres/Redis in Docker, fake channel APIs, Playwright, k6, AI eval set; live tests on Telegram | D-026, D-034 |
| Infra | Docker (one bundled file per service on distroless images — D-040), Terraform, ECS Fargate, RDS, ElastiCache, S3, CloudFront, ALB, WAF, Secrets Manager, KMS in `ap-south-1` | D-025 |
| CI/CD | GitHub Actions with OIDC to AWS | |
| Billing | Razorpay Subscriptions | Phase 5 |
| Monorepo | pnpm workspaces | D-002 |
| License | MIT | D-046 |

## 10. Repository layout

```text
replyo/
├─ apps/
│  ├─ api/            Express: webhooks, REST API, WebSocket, auth
│  ├─ worker/         BullMQ workers: events, ai, outbound, ingest, media, notify, maintenance (+ the dev-only Telegram poller)
│  ├─ dashboard/      React + Vite single-page app
│  ├─ widget/         Website and app chat widget: loader script + iframe UI
│  └─ mock-channels/  Fake WhatsApp Cloud API + fake Telegram Bot API + a fake store API + chat simulator (dev and tests only)
├─ packages/
│  ├─ core/           Business logic: AI turn, tools, RAG, handoff, policies (no Express/BullMQ inside)
│  ├─ db/             Schema, SQL migrations (incl. RLS), withTenant(), repositories
│  ├─ channels/       Adapter interface + whatsapp/ and telegram/: webhook auth, parsing, sending, formatting, errors
│  ├─ llm/            Provider interface, OpenAI / DeepSeek / mock adapters, price table
│  ├─ shared/         zod schemas, types, event names, constants
│  ├─ config/         Environment loading and validation
│  └─ observability/  Logger with masking and token redaction, Sentry, metrics
├─ plugins/           Extra tools and order connectors, without editing the core (D-048)
├─ evals/             Golden question sets and runner
├─ infra/terraform/   AWS (Phase 6)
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
| Chat widget | loader under 10 KB; the chat opens in under 1 s on 4G |

## 12. Risks and what we do about them

| Risk | Impact | Plan |
|---|---|---|
| WhatsApp is never tested live in this build | Surprises when the first WhatsApp business goes live | The shared core is tested live through Telegram; WhatsApp contract tests from Meta's documented payloads; a one-day live check before launch (D-034) |
| Meta approvals are slow (verification, Tech Provider, App Review) | WhatsApp launch delayed | Off our path: we build and test on Telegram, and WhatsApp starts with bring-your-own (D-029) |
| AI gives wrong answers | Lost trust, wrong prices | Answer only from retrieved data; "not sure" + human; eval set as a gate |
| Weak Hinglish retrieval | Poor answers | Rewrite the question into English before searching; Hinglish eval cases |
| Cost blow-up (WhatsApp + AI) | Losses | Burst merging, no reply to "ok", daily budgets, cost dashboard, alerts |
| WhatsApp policy or price changes | Breakage or surprise bills | Business-scoped bot; pricing read from webhooks; dated rate card |
| Telegram's terms on AI and data change | A business's bot could be banned | Explicit consent, a privacy page per business, minimal data; terms re-checked every phase |
| Telegram changes fast (Bot API 9.0 in April 2025 → 10.5 in November 2026) | New fields or behaviours break parsing | Request only the updates we use, ignore unknown fields, pin behaviour with contract fixtures, read the changelog each phase |
| A business's Telegram bot token leaks (pasted somewhere, a screenshot) | Someone reads or sends as that business | Encrypted storage, token redaction, a 15-minute drift check, a "revoke in @BotFather" runbook |
| WhatsApp is where most Indian customers talk to businesses | Telegram alone may not sell | WhatsApp stays the main market; Telegram is the test channel and a second channel |
| Data leak across businesses | Fatal for trust, legal exposure | RLS + composite keys + isolation tests in CI |
| Personal-data breach | DPDP penalties up to ₹250 crore | Encryption, masking, least privilege, runbook, 72-hour process |
| Meta's own Business Agent competes | Fewer customers | Differentiate: Indian languages, orders, inbox, analytics, cost control, DPDP |
| LLM, Meta or Telegram outage | Delayed replies | Retries, circuit breaker, fallback message, handoff |
| Public code helps attackers find bugs | Exploits against the live demo | Nothing relies on secrecy; the same CI security checks; GitHub's private vulnerability reporting switched on |
| Strangers abuse the public demo's widget | Your OpenAI bill, spam in the inbox | Per-visitor, per-IP and per-business limits, a daily AI budget, OpenAI's own monthly spend cap, a bot check, allowed domains only (D-047) |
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
   the first real WhatsApp business.** Or should all WhatsApp work wait until after Phase 6?
7. **AI consent on WhatsApp** → **notice only, as today; one-tap consent as a per-business
   option.** On Telegram, consent is required by its terms.
8. **Registered business?** Only needed for Meta Business Verification before a WhatsApp
   launch — not for this build.
9. **Pilot:** is there a real business that could try Replyo after Phase 3 — ideally one whose
   customers use Telegram?
10. **Domain name** for staging/production and the privacy pages (Telegram bots need a
    privacy-policy link).
11. **Open source?** → decided 24 Nov 2026: **yes, under the MIT license**; it's a personal
    project for your resume, with a live demo in Phase 6 (D-046).
12. **When does the chat widget come?** → decided 24 Nov 2026: **Phase 3, with the inbox**
    (D-047).
13. **When does the repo go public?** → **after Phase 3**, when it's useful end to end. Earlier
    is fine too: nothing in it is secret.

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
| Tenant | One business using Replyo. |
| Row-Level Security (RLS) | A PostgreSQL feature that hides rows not matching a rule (here: "tenant_id = current business"), enforced by the database itself. |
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
