# Replyo — Design Decisions

> Every important design choice: the problem, the options, what we picked, why, and what it
> costs us. These are short ADRs (Architecture Decision Records). Entries are never deleted: if
> we change our mind, the old entry is marked **Superseded by D-0xx** and a new one explains why.
>
> **Status:** **Accepted** on 24 Nov 2026, when you approved the plan and Phase 0 started.
> Entries are updated with what we learn while building. D-039 – D-042 were made while
> building Phase 0, D-043 – D-049 while building Phase 1, and D-050 – D-053 when Replyo became a
> chatbot builder (plan v1.3, 24 Nov 2026). Plan v1.3 also renumbered the later phases (D-053):
> the phase shown on each entry is the current one.
>
> **For interviews:** each entry ends with a one-line *"Say it like this"*.

| ID | Decision | Phase |
|---|---|---|
| [D-001](#d-001--add-a-phase-0-and-run-tests--ci-from-day-one) | Phase 0, and tests + CI from day one | 0 |
| [D-002](#d-002--one-repo-two-processes-api-and-worker) | One repo, two processes (api, worker) | 0 |
| [D-003](#d-003--webhook-verify--save--queue--200-the-inbox-pattern) | Webhook: verify → save → queue → 200 | 1 |
| [D-004](#d-004--postgresql-is-the-source-of-truth-redis-is-disposable) | Postgres is the truth; Redis is disposable | 1 |
| [D-005](#d-005--idempotency-everywhere) | Idempotency everywhere | 1 |
| [D-006](#d-006--sends-are-at-least-once-a-rare-duplicate-beats-silence) | Sends are at-least-once | 1 |
| [D-007](#d-007--one-ai-turn-per-conversation-trailing-debounce--database-lease) | Debounce + lease per conversation | 1 |
| [D-008](#d-008--separate-queues-for-different-kinds-of-work) | Separate queues per kind of work | 1 |
| [D-009](#d-009--tenant-isolation-shared-tables--tenant_id--row-level-security) | Tenant isolation with RLS | 0 |
| [D-010](#d-010--drizzle-orm-with-plain-sql-migrations) | Drizzle ORM + SQL migrations | 0 |
| [D-011](#d-011--llm-behind-an-interface-openai-by-default) | LLM behind an interface; OpenAI default | 1 |
| [D-012](#d-012--two-step-ai-turn-understand-then-answer) | Two-step AI turn | 2 |
| [D-013](#d-013--hybrid-search-in-postgres--a-structured-catalog-private-data-never-embedded) | Hybrid search; private data never embedded | 2 |
| [D-014](#d-014--embeddings-text-embedding-3-small-with-an-hnsw-index) | Embedding model + HNSW | 2 |
| [D-015](#d-015--tools-act-with-server-side-identity-orders-require-a-phone-match) | Tools with server-side identity | 5 |
| [D-016](#d-016--compliance-keywords-are-handled-by-code-not-by-the-ai) | Compliance keywords in code | 1 |
| [D-017](#d-017--handoff--a-per-conversation-ai-pause-checked-right-before-sending) | Handoff pause, checked before send | 1/5 |
| [D-018](#d-018--erasure-hard-delete--keyed-hash-suppression-and-erasure-log) | Erasure: hard delete + keyed hash | 4 |
| [D-019](#d-019--auth-the-better-auth-library) | Auth library | 4 |
| [D-020](#d-020--real-time-socketio-with-redis-events-are-hints-rest-is-the-truth) | Real-time with Socket.IO (dashboard) | 4 |
| [D-021](#d-021--cost-tracking-from-metas-own-billing-data-money-as-integers) | Cost tracking from Meta's data | 6 |
| [D-022](#d-022--analytics-with-precise-written-definitions) | Precise analytics definitions | 6 |
| [D-023](#d-023--logs-structured-masked-and-free-of-message-content) | Masked, content-free logs | 0 |
| [D-024](#d-024--configuration-and-secrets) | Configuration and secrets | 0 |
| [D-025](#d-025--aws-ecs-fargate--rds--elasticache--s3-in-mumbai-with-terraform) | AWS stack + Terraform | 7 |
| [D-026](#d-026--testing-strategy-real-databases-fake-vendors) | Testing strategy | 0 |
| [D-027](#d-027--ids-uuidv7) | UUIDv7 IDs | 0 |
| [D-028](#d-028--voice-notes-and-media-in-the-mvp) | Voice notes and media | 1/2 |
| [D-029](#d-029--connecting-whatsapp-bring-your-own-first-embedded-signup-later) | WhatsApp onboarding: bring-your-own first | 1/4 |
| [D-030](#d-030--keep-every-bot-strictly-business-scoped) | Business-scoped bots (narrowed by D-050) | 1 |
| [D-031](#d-031--one-core-many-channels-adapters-for-whatsapp-and-telegram) | One core, channel adapters | 1 |
| [D-032](#d-032--telegram-one-bot-per-business-connected-with-its-botfather-token) | Telegram: one Telegram bot per Replyo bot | 1/4 |
| [D-033](#d-033--telegram-webhooks-secret-header--random-url-key-the-token-never-in-a-url) | Telegram webhook security | 1 |
| [D-034](#d-034--live-testing-on-telegram-whatsapp-proven-with-fakes-and-recorded-payloads) | Live testing on Telegram only | 0 |
| [D-035](#d-035--telegram-client-our-own-small-typed-client) | Our own small Telegram client | 1 |
| [D-036](#d-036--identity-on-telegram-user-id-for-the-chat-verified-phone-only-via-share-my-phone-number) | Telegram identity and verified phone | 5 |
| [D-037](#d-037--explicit-ai-consent-on-telegram-humans-can-help-without-it) | Explicit AI consent on Telegram | 1 |
| [D-038](#d-038--no-streaming-of-ai-replies-even-where-telegram-supports-it) | No streaming of AI replies | 1 |
| [D-039](#d-039--maintenance-access-through-explicit-policies-not-bypassrls) | Maintenance via explicit policies; role check at startup | 0 |
| [D-040](#d-040--each-service-ships-as-one-bundled-file-on-a-distroless-image) | One bundled file per service, distroless images | 0 |
| [D-041](#d-041--database-setup-in-three-steps-bootstrap-migrate-seed) | Bootstrap / migrate / seed, least privilege each | 0 |
| [D-042](#d-042--supply-chain-guards-from-day-one) | Supply-chain guards | 0 |
| [D-043](#d-043--the-raw-inbox-is-tenant-scoped-behind-row-level-security) | Raw inbox behind RLS too | 1 |
| [D-044](#d-044--envelope-encryption-with-each-token-bound-to-its-own-row) | Envelope encryption bound to the row | 1 |
| [D-045](#d-045--the-local-poller-keeps-no-offset-of-its-own) | The poller keeps no offset of its own | 1 |
| [D-046](#d-046--open-source-under-the-mit-license) | Open source, MIT license | All |
| [D-047](#d-047--a-chat-widget-for-businesses-own-websites-and-apps-the-third-channel) | Website chat bubble: the third channel | 3 |
| [D-048](#d-048--plugins-instead-of-forks-and-a-built-in-your-own-api-order-connector) | Plugins, not forks; "your own API" connector | 5 |
| [D-049](#d-049--the-ai-answers-in-a-fixed-structure-and-code-decides-what-happens) | The AI answers in a fixed structure; code decides | 1 |
| [D-050](#d-050--replyo-is-a-chatbot-builder-bot-types-are-presets-over-one-engine) | Chatbot builder: bot types are presets over one engine | All |
| [D-051](#d-051--accounts-have-many-bots-and-each-bots-settings-drive-the-ai) | Accounts with many bots; each bot drives the AI | 2 |
| [D-052](#d-052--a-developer-kit-in-layers-like-rainbowkit-on-wagmi) | Developer kit in layers, like RainbowKit | 3 |
| [D-053](#d-053--phase-order-after-phase-1-knowledge-developer-kit-builder-skills) | Phase order after Phase 1 | 2–7 |
| [D-054](#d-054--uploaded-files-live-in-postgres-until-phase-7-then-s3) | Uploaded files live in Postgres until Phase 7, then S3 | 2 |
| [D-055](#d-055--a-command-line-instead-of-an-admin-api-until-the-dashboard) | A command line instead of an admin API until the dashboard | 2 |
| [D-056](#d-056--every-change-to-a-source-gets-its-own-read-and-an-older-read-gives-way) | Every change to a source gets its own read, and an older read… | 2 |
| [D-057](#d-057--the-daily-ai-budget-counts-conversations-not-reading-content) | The daily AI budget counts conversations, not reading content | 2 |
| [D-058](#d-058--phases-3-and-5-are-built-in-parallel-with-written-contracts) | Phases 3 and 5 built in parallel, with written contracts | 3–5 |
| [D-059](#d-059--phase-4-joins-as-a-third-track) | Phase 4 joins as a third track | 4 |
| [D-060](#d-060--a-web-message-arrives-like-a-webhook) | A web message arrives like a webhook | 3 |
| [D-061](#d-061--publishable-and-secret-keys-found-by-their-hash) | Publishable and secret keys, found by their hash | 3 |
| [D-062](#d-062--logged-in-users-a-standard-jwt-signed-by-the-owners-server) | Logged-in users: a standard JWT signed by the owner's server | 3 |
| [D-063](#d-063--web-sessions-short-lived-hashed-and-tied-to-where-they-started) | Web sessions: short-lived, hashed, tied to where they started | 3 |
| [D-064](#d-064--live-events-server-sent-events-over-a-redis-stream-of-ids) | Live events: SSE over a Redis stream of IDs | 3 |
| [D-065](#d-065--abuse-limits-in-redis-and-a-bot-check-that-switches-on-by-itself) | Abuse limits, and a bot check that switches on by itself | 3 |
| [D-066](#d-066--the-client-is-a-small-store-the-react-kit-renders-it) | The client is a small store; the React kit renders it | 3 |
| [D-067](#d-067--the-kits-styles-scoped-classes-css-variables-and-a-style-element) | The kit's styles: scoped classes, CSS variables, a style element | 3 |
| [D-068](#d-068--the-bubble-and-the-link-pages-the-kit-in-preact-served-with-a-policy-per-bot) | The bubble and link pages: the kit in Preact, a policy per bot | 3 |
| [D-069](#d-069--shipping-the-kit-semver-trusted-publishing-and-a-size-budget) | Shipping the kit: semver, trusted publishing, a size budget | 3 |
| [D-070](#d-070--sign-in-with-better-auth-roles-and-invitations-in-our-own-tables) | Sign-in with Better Auth; roles and invitations in our own tables | 4 |
| [D-071](#d-071--better-auth-as-a-library-not-a-router) | Better Auth as a library, not a router | 4 |
| [D-072](#d-072--the-dashboard-and-its-api-share-one-origin) | The dashboard and its API share one origin | 4 |
| [D-073](#d-073--live-updates-come-from-the-job-queues-own-events) | Live updates come from the job queues' own events | 4 |
| [D-074](#d-074--deleting-a-bot-keeps-its-conversations-until-retention-ends) | Deleting a bot keeps its conversations until retention ends | 4 |
| [D-075](#d-075--every-delete-my-data-becomes-one-request-and-one-job-deletes) | Every "delete my data" becomes one request, and one job deletes | 4 |
| [D-076](#d-076--the-retention-purge-runs-inside-each-accounts-own-scope) | The retention purge runs inside each account's own scope | 4 |
| [D-077](#d-077--every-bot-gets-its-own-privacy-notice-written-from-what-it-does) | Every bot gets its own privacy notice, written from what it does | 4 |
| [D-080](#d-080--tool-calling-the-model-proposes-code-runs-it--a-loop-on-top-of-the-reply-form) | Tool calling: the model proposes, code runs it — a loop on top of… | 5 |
| [D-081](#d-081--the-plugin-interface-v1-its-own-tiny-package-the-same-one-built-in-tools-use) | The plugin interface v1: its own tiny package, the same one… | 5 |
| [D-082](#d-082--proving-who-you-are-is-codes-job-fixed-messages-and-telegrams-own-button) | Proving who you are is code's job: fixed messages and Telegram's… | 5 |
| [D-083](#d-083--imported-orders-keep-the-customer-only-as-keyed-hashes) | Imported orders keep the customer only as keyed hashes | 5 |
| [D-084](#d-084--products-are-a-catalog-searched-by-a-tool-not-pieces-of-content) | Products are a catalog searched by a tool, not pieces of content | 5 |
| [D-085](#d-085--your-own-api-signed-requests-nothing-trusted-from-the-answer) | "Your own API": signed requests, nothing trusted from the answer | 5 |
| [D-086](#d-086--handoff-triggers-are-decided-by-code-from-what-happened) | Handoff triggers are decided by code, from what happened | 5 |
| [D-087](#d-087--leads-asked-once-under-a-consent-line-written-by-code-with-details-the-ai-never-touches) | Leads: asked once, under a consent line written by code, with… | 5 |
| [D-088](#d-088--owner-emails-go-through-an-outbox-sent-by-a-minute-job-over-smtp) | Owner emails go through an outbox, sent by a minute job over SMTP | 5 |
| [D-100](#d-100--the-builders-test-chat-is-the-kit-on-a-session-the-dashboard-starts) | The builder's test chat is the kit, on a session the dashboard starts | 4 |
| [D-101](#d-101--the-dashboard-reaches-the-chat-api-on-its-own-origin) | The dashboard reaches the chat API on its own origin | 4 |
| [D-102](#d-102--the-install-check-reads-the-page-through-the-ssrf-safe-fetcher) | The install check reads the page, through the SSRF-safe fetcher | 4 |
| [D-103](#d-103--the-team-inbox-works-on-handoffs-claim-reply-hand-back-resolve) | The team inbox works on handoffs: claim, reply, hand back, resolve | 5 |
| [D-104](#d-104--who-may-be-written-to-is-decided-in-code-before-anything-is-queued) | Who may be written to is decided in code, before anything is queued | 5 |
| [D-105](#d-105--customers-photos-and-files-stay-with-the-app-until-someone-opens-them) | Customers' photos and files stay with the app until opened | 5 |
| [D-106](#d-106--open-sign-up-confirm-the-email-first-never-say-who-has-an-account) | Open sign-up: confirm the email first, never say who has an account | 6 |
| [D-107](#d-107--two-step-sign-in-is-optional-and-nudged-dangerous-actions-ask-again) | Two-step sign-in is optional and nudged; dangerous actions ask again | 6 |
| [D-108](#d-108--an-account-ends-in-two-steps-closed-at-once-deleted-after-30-days) | An account ends in two steps: closed at once, deleted after 30 days | 6 |
| [D-109](#d-109--operators-work-from-the-command-line-and-every-use-is-written-down) | Operators work from the command line, and every use is written down | 6 |
| [D-110](#d-110--billing-follows-razorpays-api-never-the-browser-test-mode-only) | Billing follows Razorpay's API, never the browser; test mode only | 6 |
| [D-111](#d-111--three-plans-limit-what-is-added-and-the-ai-a-lapsed-account-keeps-everything) | Three plans limit what is added and the AI; a lapsed account keeps everything | 6 |
| [D-112](#d-112--insights-count-conversation-days-rolled-up-nightly-with-a-live-today) | Insights count conversation-days, rolled up nightly with a live today | 6 |
| [D-113](#d-113--costs-take-metas-word-per-message-and-never-guess-a-price) | Costs take Meta's word per message, and never guess a price | 6 |
| [D-114](#d-114--the-dashboards-look-a-small-design-system-in-plain-css) | The dashboard's look: a small design system in plain CSS | Review |
| [D-115](#d-115--a-structured-review-each-finding-proven-each-fix-tested) | A structured review: each finding proven, each fix tested | Review |
| [D-116](#d-116--sign-up-without-a-confirmation-email-behind-a-switch) | Sign-up without a confirmation email, behind a switch | Review |
| [D-117](#d-117--an-in-app-assistant-that-plans-with-the-ai-and-acts-in-the-browser) | An in-app assistant that plans with the AI and acts in the browser | Extra |
| [D-118](#d-118--with-tools-on-offer-the-answer-is-a-tool-too) | With tools on offer, the answer is a tool too | Extra |
| [D-119](#d-119--a-drafts-handle-stays-free-until-people-can-have-its-link) | A draft's handle stays free until people can have its link | Extra |
| [D-120](#d-120--in-an-emergency-the-112-line-is-codes-not-the-ais) | In an emergency, the 112 line is code's, not the AI's | Extra |
| [D-121](#d-121--from-labels-a-customer-recognises) | "From:" labels a customer recognises | Extra |
| [D-122](#d-122--websites-are-read-again-every-week-paying-only-for-changed-text) | Websites are read again every week, paying only for changed text | Extra |
| [D-123](#d-123--saved-replies-one-list-per-account-edited-by-owners-and-admins) | Saved replies: one list per account, edited by owners and admins | Extra |
| [D-124](#d-124--an-ai-draft-is-measured-never-kept) | An AI draft is measured, never kept | Extra |
| [D-125](#d-125--one-booking-model-for-every-business) | One booking model for every business | Bookings |
| [D-126](#d-126--no-double-booking-the-database-refuses-overlaps) | No double booking: the database refuses overlaps | Bookings |
| [D-127](#d-127--a-hold-is-a-booking-that-expires) | A hold is a booking that expires | Bookings |
| [D-128](#d-128--slot-labels-live-in-postgres-per-chat) | Slot labels live in Postgres, per chat | Bookings |
| [D-129](#d-129--the-booking-summary-and-confirmation-are-codes-words) | The booking summary and confirmation are code's words | Bookings |
| [D-130](#d-130--a-request-nobody-answers-is-declined-in-time) | A request nobody answers is declined in time | Bookings |
| [D-131](#d-131--the-advance-goes-to-the-businesss-own-razorpay) | The advance goes to the business's own Razorpay | Bookings |
| [D-132](#d-132--a-payment-link-in-the-chat-its-expiry-is-the-hold) | A payment link in the chat; its expiry is the hold | Bookings |
| [D-133](#d-133--a-webhook-is-only-a-doorbell-replyo-asks-razorpay-itself) | A webhook is only a doorbell: Replyo asks Razorpay itself | Bookings |
| [D-134](#d-134--late-money-gets-the-slot-if-its-free-or-goes-straight-back) | Late money gets the slot if it's free, or goes straight back | Bookings |
| [D-135](#d-135--refunds-follow-one-rule-the-team-always-refunds) | Refunds follow one rule; the team always refunds | Bookings |
| [D-136](#d-136--with-approval-on-people-pay-after-the-yes) | With approval on, people pay after the yes | Bookings |
| [D-137](#d-137--each-reminder-is-a-timestamp-on-the-booking) | Each reminder is a timestamp on the booking | Bookings |
| [D-138](#d-138--free-text-inside-whatsapps-24-hours-a-template-outside) | Free text inside WhatsApp's 24 hours, a template outside | Bookings |
| [D-139](#d-139--how-full-means-booked-minutes-over-bookable-minutes) | "How full" means booked minutes over bookable minutes | Bookings |

---

### D-001 · Add a Phase 0 and run tests + CI from day one
**Phase 0 · Accepted**

- **Problem:** The brief puts CI and tests in Phase 6. Bugs found late are expensive, and
  tenant-isolation bugs are dangerous.
- **Options:** (a) tests at the end; (b) tests written with each phase and CI from the first commit.
- **Decision:** (b), plus a short Phase 0 for foundations (repo, Docker, config, logging,
  database safety, CI).
- **Why:** Webhook, queue and isolation behaviour is subtle; tests written alongside the code
  catch mistakes when they're cheapest, and CI keeps every later change honest.
- **Trade-off:** Phase 1 starts about 3 days later.
- **Say it like this:** "Tests and CI were part of the foundation, not a final phase — the
  isolation tests ran on every commit."

### D-002 · One repo, two processes: `api` and `worker`
**Phase 0 · Accepted**

- **Problem:** Webhooks must answer in milliseconds; AI replies take seconds; website crawls take minutes.
- **Options:** (a) one server doing everything; (b) microservices per feature; (c) one monorepo
  with separate `api` and `worker` processes sharing packages.
- **Decision:** (c), using pnpm workspaces.
- **Why:** Slow work can never block webhooks; each process scales on its own signal (requests
  vs queue depth); shared code (database, schemas) lives in one place; far less overhead than
  microservices for a small team.
- **Trade-off:** Two deployables; shared packages need discipline (business logic in
  `packages/core` imports neither Express nor BullMQ).
- **Say it like this:** "We split by latency profile, not by feature: a fast API and background
  workers from one codebase."

### D-003 · Webhook: verify → save → queue → 200 (the inbox pattern)
**Phase 1 · Accepted**

- **Problem:** Meta and Telegram both want a fast `200`. Slow work inside the request causes
  timeouts and retries; answering `200` and then crashing loses the message.
- **Options:** (a) do everything inside the request; (b) queue only, then `200` — fast, but if
  Redis is down or loses data the message is gone; (c) save the raw event in Postgres, queue a
  job, return `200`, and run a reconciler that re-queues anything stuck.
- **Decision:** (c), for both channels. In local development, Telegram long polling writes into
  the same table through the same code, so there is only one path to test (D-034).
- **Why:** We only say "received" once the event is durable. Redis becomes a speed-up, not a
  single point of failure.
- **Trade-off:** One extra table and a sweeper job. Raw events contain personal data, so they're
  kept only 14 days and included in erasure.
- **As built (Phase 1):** the reconciler that makes this safe runs every minute as a scheduled
  job. It finds stuck work through one narrow lookup that returns IDs only. One BullMQ subtlety:
  adding a job whose ID belongs to a finished job is silently ignored, so the reconciler removes
  the finished copy first. A test saves a message without queuing it — as when Redis is down —
  and the reconciler still gets it answered.
- **Say it like this:** "We acknowledge only after the event is durable, and treat the queue as
  an accelerator, not the source of truth."

### D-004 · PostgreSQL is the source of truth; Redis is disposable
**Phase 1 · Accepted**

- **Problem:** Redis can lose its most recent writes on a failover, and queues can be flushed by mistake.
- **Options:** (a) treat Redis as the record of pending work; (b) record all state in Postgres
  and use Redis only for "do this now" signals.
- **Decision:** (b). Every job can be rebuilt from Postgres: unprocessed events, queued
  messages, unanswered inbound messages.
- **Why:** Losing Redis costs minutes of delay, never customer messages.
- **Trade-off:** State columns on rows, and a reconciler to maintain.
- **Say it like this:** "If Redis vanished, we'd lose speed, not data."

### D-005 · Idempotency everywhere
**Phase 1 · Accepted**

- **Problem:** Meta and Telegram retry webhooks, BullMQ retries jobs, workers crash halfway. Any
  of these could process the same thing twice.
- **Options:** (a) chase exactly-once delivery (impossible across networks); (b) accept
  at-least-once delivery and make every handler idempotent.
- **Decision:** (b): unique keys on raw events (body hash for WhatsApp; bot + `update_id` for
  Telegram) and messages (`channel_id, provider_message_id`), deterministic job IDs, and a state
  check before every side effect.
- **Why:** Exactly-once *effects* come from at-least-once *delivery* plus idempotent steps — the
  standard pattern for reliable systems.
- **Trade-off:** Every handler must be written, and tested, to be re-runnable.
- **As built (Phase 1):** a dedupe key must be scoped to the business's channel. WhatsApp's
  first key was the body's fingerprint alone, so two businesses receiving identical bodies would
  collide, and the second would get a 500 and be retried for a week. A rerun of the tests caught
  it. Keys are now `tg:<channel>:<update_id>` and `wa:<channel>:<SHA-256 of the body>`.
- **Say it like this:** "We assume every event arrives twice and make the second time a no-op."

### D-006 · Sends are at-least-once: a rare duplicate beats silence
**Phase 1 · Accepted**

- **Problem:** Neither WhatsApp's nor Telegram's send API has an idempotency key. If our call
  times out, the message may or may not have gone out.
- **Options:** (a) never retry ambiguous failures (at-most-once: a customer may get no reply);
  (b) retry them (at-least-once: a rare duplicate).
- **Decision:** (b), with a 10 s timeout, retries only for retryable errors, and a cap of 8 attempts.
- **Why:** In support, a duplicated reply is a small annoyance; a missing reply is a lost customer.
- **Trade-off:** Rare duplicates (target under 0.1%), each costing a message fee on WhatsApp —
  measured and monitored.
- **Say it like this:** "Without an idempotency key on the provider you have to choose; we chose
  at-least-once and measured the duplicate rate."

### D-007 · One AI turn per conversation: trailing debounce + database lease
**Phase 1 · Accepted**

- **Problem:** Customers send bursts ("hi" / "price?" / "blue one" / "XL"). Answering each
  separately is confusing and — since Oct 2026 — costs money per message. Two workers answering
  the same chat at once would contradict each other.
- **Options:** (a) answer each message immediately; (b) BullMQ Pro "groups" (a paid feature);
  (c) a Redis lock; (d) trailing debounce + a lease stored on the conversation row.
- **Decision:** (d). Each message schedules a job 2.5 s later; a job exits unless its message is
  still the newest; the survivor takes a 60 s lease on the conversation, answers all unanswered
  messages together, and re-checks just before sending.
- **Why:** One coherent reply per burst, fewer billable messages, never two writers per chat. The
  lease frees itself if a worker dies, and it's visible and debuggable in the database.
- **Trade-off:** +2.5 s latency; a few extra database writes.
- **As built (milestone 2):** two kinds of order matter. Events are processed in parallel, so
  a burst can arrive out of order. *Arrival* order decides which job answers (the latest
  arrival's job runs last). *Written* order, from Telegram's message numbers, is what the model
  reads, so "the blue one" comes before "size XL".
- **Say it like this:** "Trailing-edge debounce plus a lease: one reply per burst, never two
  writers per chat."

### D-008 · Separate queues for different kinds of work
**Phase 1 · Accepted**

- **Problem:** A 5-minute website crawl must never delay a customer's reply.
- **Options:** (a) one queue with priorities; (b) one queue per kind of work.
- **Decision:** (b): `events`, `ai`, `outbound`, `ingest`, `media`, `notify`, `maintenance`.
- **Why:** Each gets its own concurrency, retry policy and alarms; slow work can't hog the
  workers customers are waiting on.
- **Trade-off:** More configuration to manage.
- **Say it like this:** "We isolated workloads with different latency needs instead of trusting priorities."

### D-009 · Tenant isolation: shared tables + `tenant_id` + Row-Level Security
**Phase 0 · Accepted**

- **Options:** (a) a database per tenant — strongest isolation, but heavy operations and cost for
  hundreds of small businesses; (b) a schema per tenant — migrations × N and catalog bloat;
  (c) shared tables filtered by code only — one forgotten `WHERE` leaks data; (d) shared tables +
  `tenant_id` + forced Postgres RLS + composite foreign keys.
- **Decision:** (d).
- **Why:** Cheap and simple for many small tenants, and the database enforces isolation even if
  the code forgets. Context is set per transaction (`SET LOCAL`), so pooled connections can't
  leak it; missing context returns zero rows (fails closed).
- **Trade-off:** Every query runs inside a transaction with context; maintenance jobs need a
  separate, audited role; a small query overhead.
- **Say it like this:** "Defence in depth: application scoping plus database-enforced RLS, with a
  CI test that fails if any table is missing it."

### D-010 · Drizzle ORM with plain SQL migrations
**Phase 0 · Accepted**

- **Options:** Prisma (great developer experience, but pgvector and per-transaction RLS settings
  are awkward); Kysely (excellent typed query builder, no schema or migration tooling); raw `pg`
  (full control, lots of boilerplate); Drizzle (typed, SQL-like, pgvector column support,
  migrations as SQL files).
- **Decision:** Drizzle, with RLS policies, roles and functions written as hand-reviewed SQL migrations.
- **Why:** Type safety without hiding SQL — important when the security model, vector search and
  performance tuning all live in SQL.
- **Trade-off:** A younger ecosystem than Prisma.
- **Built in Phase 0:** migrations are applied by a small runner of our own (D-041), and a test
  fails if the typed Drizzle schema and the SQL ever disagree.
- **Say it like this:** "We picked an ORM that stays close to SQL because our security model lives in SQL."

### D-011 · LLM behind an interface; OpenAI by default
**Phase 1 · Accepted**

- **Options:** OpenAI; DeepSeek (cheaper, OpenAI-compatible API); others.
- **Decision:** A small `LlmProvider` interface (chat with tools, structured output, embeddings)
  with OpenAI as the default adapter, DeepSeek as an option, and a mock for tests. Model names
  come from environment variables.
- **Why OpenAI by default:** mature tool calling and structured outputs; embeddings and
  transcription from the same vendor; API data isn't used for training by default. DeepSeek
  stores data in China — a data-transfer and trust question for Indian businesses' customer
  data — and has no embeddings API.
- **Trade-off:** Higher token prices than DeepSeek; vendor dependency (softened by the interface).
- **Say it like this:** "Provider-agnostic by design; the default was chosen for tool-calling
  reliability and data-handling terms, not just price."

### D-012 · Two-step AI turn: understand, then answer
**Phase 2 · Accepted**

- **Problem:** Customers write Hinglish ("return kaise karu?"), follow-ups ("aur blue mein?") and
  greetings. Searching the knowledge base with the raw text works poorly.
- **Options:** (a) one LLM call with retrieval on the raw text; (b) a `search_knowledge` tool
  the model calls itself (agentic RAG) — flexible, but it can skip searching and adds
  unpredictable round trips; (c) an *understand* step (small model → JSON: language, intent,
  wants_human, standalone English search query, topic) → search → an *answer* step with tools.
- **Decision:** (c).
- **Why:** Better retrieval for Hinglish and follow-ups; predictable and testable; the intent and
  topic labels power "top questions" analytics for free.
- **Trade-off:** One extra small LLM call (about 0.5–1 s, low cost).
- **Say it like this:** "We rewrite each question into a standalone English query before
  retrieval, so Hinglish and follow-ups retrieve well — and the eval set measures it."

### D-013 · Hybrid search in Postgres + a structured catalog; private data never embedded
**Phase 2 · Accepted**

- **Options:** vector-only; keyword-only; hybrid (vector + full-text, merged with Reciprocal Rank
  Fusion); a separate vector database (e.g. Pinecone).
- **Decision:** Hybrid search inside Postgres (pgvector + full-text + trigram) with an FAQ boost;
  products also stored as structured rows queried by a tool; customer order data never embedded.
- **Why:** Meaning search handles paraphrases; keyword search catches SKUs, brand names and exact
  terms; prices come from exact rows, not fuzzy text. One database means one backup and one
  security model — RLS protects vectors too.
- **Trade-off:** Postgres vector search suits millions of chunks, not billions — plenty here.
- **Say it like this:** "Hybrid retrieval with RRF, prices from structured data, and nothing
  customer-private in the index."

### D-014 · Embeddings: `text-embedding-3-small` with an HNSW index
**Phase 2 · Accepted**

- **Options:** a larger embedding model (better quality, more cost and storage); a self-hosted
  multilingual model such as bge-m3 (strong Hindi, but GPU operations); `text-embedding-3-small`
  (1536 dimensions).
- **Decision:** `text-embedding-3-small`; HNSW index with cosine distance; pgvector ≥ 0.8
  iterative scans; the model name stored on every chunk.
- **Why:** Cheap, good multilingual quality, and query rewriting (D-012) covers Hinglish. 1536
  dimensions fit pgvector's HNSW limit. Iterative scans stop the tenant filter from returning too
  few results. Storing the model name makes a future model change a safe, gradual re-embed.
- **Trade-off:** Indexing and every query depend on an external API.
- **Say it like this:** "We record the embedding model on every row, so switching models is a
  migration, not a mystery."

### D-015 · Tools act with server-side identity; orders require a phone match
**Phase 5 · Accepted** · *Moved from Phase 2 by D-053.*

- **Problem:** The model chooses tool arguments, and customers can manipulate the model.
- **Decision:** The model supplies only *what* (an order number, a search query). *Who*
  (business, customer phone) is injected by the server — the WhatsApp sender's number, or the
  phone a Telegram customer shared through Telegram's own button (D-036). `get_order_status`
  returns data only if the order's phone matches that verified phone — otherwise the
  same "couldn't find it" reply as a missing order — with 5 lookups per hour and minimal fields.
- **Why:** Prompt injection can't widen access beyond the person actually chatting.
- **Trade-off:** Customers who ordered with a different number need a human (or email
  verification, later).
- **Say it like this:** "The LLM can choose what to look up, never whose data it can see."

### D-016 · Compliance keywords are handled by code, not by the AI
**Phase 1 · Accepted**

- **Decision:** STOP / START / DELETE MY DATA (English, Hindi and Hinglish variants) are matched
  as whole messages (case and punctuation ignored) in the `events` worker, before any AI. If the
  AI senses opt-out or deletion intent inside a sentence, it explains how to do it instead of acting.
  On Telegram the same intents also arrive as commands (`/stop`, `/start`, `/delete_my_data`) and
  as block/unblock events — all handled by the same code.
- **Why:** Legal obligations must be 100% reliable, instant and auditable — not probabilistic.
- **Trade-off:** Keyword lists need maintenance; whole-message matching avoids false positives
  ("my tracking stopped" is not an opt-out).
- **Say it like this:** "Deterministic code for compliance, AI for conversation."

### D-017 · Handoff = a per-conversation AI pause, checked right before sending
**Phase 1 (switch, built) / 5 (inbox) · Accepted** · *The inbox moved from Phase 3 by D-053.*

- **Decision:** Conversations have a `mode` (`ai` / `human`). Handoff flips it; the AI checks the
  mode under its lease immediately before saving a reply; agents claim chats with an atomic
  update; the AI resumes only when an agent hands back or resolves (configurable).
- **Why:** Prevents the classic bug where the bot talks over a human who just took over.
- **Trade-off:** If no agent responds, the customer waits — which is why business-hours messages
  and unclaimed-chat alerts exist.
- **Say it like this:** "The pause is checked at the last possible moment, so a human takeover
  always wins the race."

### D-018 · Erasure: hard delete + keyed-hash suppression and erasure log
**Phase 4 · Accepted** · *Moved from Phase 3 by D-053.*

- **Options:** soft delete (a flag — the data is still there); anonymise in place; hard delete
  and keep only a keyed hash of the phone number.
- **Decision:** Hard delete everywhere (database, S3, Redis, raw events); keep
  `HMAC(pepper, phone)` in `erasure_requests` and `opt_outs`.
- **Why:** Erasure must really erase, but we still have to honour opt-outs and prove we processed
  requests. A keyed hash with a secret pepper can't be reversed by trying every 10-digit number.
  Backups expire in 14 days, and the erasure log is re-applied after any restore.
- **Trade-off:** Erased history is gone for good (analytics keep counts only).
- **Say it like this:** "We delete for real and keep only a keyed hash to honour opt-outs and
  prove compliance."

### D-019 · Auth: the Better Auth library
**Phase 4 · Accepted** · *Moved from Phase 3 by D-053.*

- **Options:** hand-rolled sessions and password hashing (full control, highest risk); a managed
  service such as Cognito, Clerk or Auth0 (fast, but lock-in, per-user cost, user data outside
  our database); Better Auth (open-source TypeScript library; data in our Postgres;
  organisations, roles, invitations, 2FA and rate limiting built in).
- **Decision:** Better Auth. We re-check its maturity at the start of Phase 3; the fallback is
  hand-rolled server-side sessions with argon2id.
- **Why:** Auth is easy to get subtly wrong. A maintained library gives secure sessions and 2FA
  while keeping user data in Mumbai, in our own database.
- **Trade-off:** Dependency on a relatively young project.
- **Say it like this:** "Don't roll your own auth unless you must; we kept user data in our own
  database and got organisations and 2FA out of the box."

### D-020 · Real-time: Socket.IO with Redis; events are hints, REST is the truth
**Phase 4 · Accepted** · *Moved from Phase 3 by D-053. The public chat API uses Server-Sent Events instead (D-052).*

- **Options:** polling; Server-Sent Events; raw WebSockets; Socket.IO (rooms, reconnection,
  Redis adapter, an emitter usable from workers).
- **Decision:** Socket.IO with WebSocket-only transport, Redis adapter and emitter; clients
  refetch through REST after every reconnect.
- **Why:** Rooms map neatly to businesses and users; several api instances share events through
  Redis; workers can emit without being socket servers. A missed event can't leave a wrong
  screen, because the API is the source of truth.
- **Trade-off:** Socket.IO's own protocol rather than plain WebSocket.
- **Say it like this:** "Events tell the UI when to look; the API tells it what's true."

### D-021 · Cost tracking from Meta's own billing data; money as integers
**Phase 6 · Accepted** · *Moved from Phase 4 by D-053.*

- **Problem:** Since 1 Oct 2026, service replies are billable (after 1,000 free per number per
  month); the price depends on the category and the customer's country; Meta changes rates.
- **Decision:** For each delivered message, read `pricing` from the status webhook (`billable`,
  `category`, `type`, `subtype`) and multiply by a dated rate-card row (market, category, ₹,
  `effective_from`). Store the rate used on each billing record. Money as integers (paise;
  micro-dollars for AI). Telegram messages are free, so a Telegram chat's cost is AI only.
- **Why:** Meta decides what's billable — we don't guess. History stays correct when prices
  change. Integers avoid rounding errors.
- **Trade-off:** It's an estimate — Meta's invoice is final, and the UI says so.
- **Say it like this:** "We let the provider tell us what was billable and price it with a
  versioned rate card."

### D-022 · Analytics with precise, written definitions
**Phase 6 · Accepted** · *Moved from Phase 4 by D-053.*

- **Decision:** A support session = one customer issue (closes on resolve or after 24 h of
  quiet). AI-resolved = at least one AI answer, no handoff, no request for a human. Response
  times as median and p90. Days in the business's timezone. Full table in ARCHITECTURE §13.
- **Why:** "AI resolution rate" means nothing without a definition; medians resist outliers;
  Indian businesses think in IST days.
- **Trade-off:** Our numbers may differ from other tools' definitions — so the definitions are
  shown in the UI.
- **Say it like this:** "A metric is only as good as its definition — ours are written down and
  tested against hand-calculated fixtures."

### D-023 · Logs: structured, masked, and free of message content
**Phase 0 · Accepted**

- **Decision:** JSON logs (pino) with IDs but never message text; phone numbers and emails
  masked; tokens redacted; Sentry scrubs personal data; queue jobs carry IDs only.
- **Why:** Logs get copied everywhere (CloudWatch, Sentry, laptops). The safest personal data is
  the data you never log, and the DPDP safeguards point the same way.
- **Trade-off:** Debugging means looking things up by ID in the database (correlation IDs make
  that easy).
- **Learned while building Phase 0:**
  - **pino child loggers.** pino applies its bindings formatter only to the root logger; every
    `child()` resets it. So values passed to child loggers went out unmasked. A test caught it,
    and we now mask child bindings ourselves.
  - **Sentry 11 defaults.** Out of the box it collects request bodies, headers, cookies, query
    strings, database query parameters, queue job arguments, local variables and AI prompts.
    Every one is switched off explicitly.
- **Say it like this:** "Our logs carry IDs, never conversations."

### D-024 · Configuration and secrets
**Phase 0 · Accepted**

- **Decision:** All config from environment variables, validated with zod at startup (fail
  fast); `.env.example` committed, `.env` git-ignored; gitleaks in CI; AWS Secrets Manager in
  production; business tokens envelope-encrypted with KMS and versioned keys.
- **Why:** Same code in every environment; mistakes caught at boot, not at 2 a.m.; a leaked
  database dump doesn't leak usable tokens.
- **Trade-off:** A little more setup, and keys to look after.
- **Say it like this:** "Secrets never touch git, and third-party tokens are encrypted with keys
  the application can't export."

### D-025 · AWS: ECS Fargate + RDS + ElastiCache + S3 in Mumbai, with Terraform
**Phase 7 · Deferred (not planned)** · *Moved from Phase 6 by D-053. On 25 Nov 2026 the owner
decided not to deploy to AWS: this stays as the design for running at scale; a later demo may use
Railway or Vercel.*

- **Options:** one EC2 machine with Docker Compose (cheapest; single point of failure; manual
  patching); ECS Fargate (no servers to patch, rolling deploys, autoscaling); EKS / Kubernetes
  (powerful, overkill here). For infrastructure as code: Terraform (most widely used,
  cloud-neutral) vs AWS CDK (TypeScript everywhere).
- **Decision:** ECS Fargate + RDS + ElastiCache + S3 + CloudFront in `ap-south-1`, with Terraform.
- **Why:** Managed containers and databases let a solo developer run production without patching
  servers; data stays in India; Terraform is the IaC tool most often asked for in job descriptions.
- **Trade-off:** Roughly $100–180/month for a prod-like setup (the NAT gateway and load balancer
  are fixed costs) vs about $25–40 for one EC2 machine; staging can be torn down between demos.
- **Say it like this:** "Managed compute and databases in Mumbai, all in Terraform, so the
  environment is reproducible and nobody patches servers."

### D-026 · Testing strategy: real databases, fake vendors
**Phase 0 · Accepted**

- **Decision:** Unit tests (Vitest); integration tests against real Postgres and Redis in Docker;
  fake WhatsApp and Telegram APIs (`mock-channels`) and a mock LLM; Playwright end-to-end tests;
  k6 load tests; an AI eval set. Required suites: webhook (both channels), queue, tenant
  isolation, the channel-adapter contract suite, plus the RLS schema test. Live testing happens
  on Telegram (D-034).
- **Why:** Mocking the database would hide exactly the bugs we care about (RLS, unique
  constraints, locks). Faking external vendors keeps tests fast, free and deterministic.
- **Trade-off:** Integration tests are slower than pure unit tests (seconds, not milliseconds).
- **Say it like this:** "We test isolation against a real database, because that's where isolation lives."

### D-027 · IDs: UUIDv7
**Phase 0 · Accepted**

- **Options:** auto-increment integers (guessable, reveal volume); UUIDv4 (random, poor index
  locality); UUIDv7 (random *and* time-ordered).
- **Decision:** UUIDv7 everywhere.
- **Why:** Unguessable in URLs, yet index-friendly because new IDs sort by time.
- **Trade-off:** 16 bytes instead of 8; an ID reveals roughly when its row was created.
- **Built in Phase 0:** the app generates the IDs (`packages/shared`). PostgreSQL 17 has no
  `uuidv7()` (PostgreSQL 18 does), so a small SQL function provides the column default for rows
  written by plain SQL. Tests check the version bits and the embedded timestamp.
- **Changed at the Phases 3–5 merge (25 Nov 2026):** IDs made in the same millisecond now keep
  their order within a process. The 12 `rand_a` bits are a counter that starts at a random value
  each millisecond and counts up (RFC 9562 §6.2, method 1). The dashboard lists a chat's
  messages by ID, and a reply and its follow-up written in one transaction could swap places;
  `created_at` can't break the tie, since PostgreSQL's `now()` is the same for a whole
  transaction. An explicit timestamp is still kept exactly.
- **Say it like this:** "Unguessable but index-friendly IDs."

### D-028 · Voice notes and media in the MVP
**Phase 1/2 · Accepted**

- **Decision:** Phase 1 acknowledges media politely and stores it; Phase 3 shows it in the inbox;
  voice-note transcription (Hindi and English) is a Phase 2 stretch goal. The same applies on
  Telegram, where bots can download files up to 20 MB (bigger ones show as "file too big").
- **Why:** Voice notes are very common in India, but transcription adds cost and latency. Text
  quality comes first, and we measure how many voice notes actually arrive before investing.
- **Trade-off:** Early users who send voice notes get a "please type your question" reply.
- **Say it like this:** "We shipped text first and let real usage data decide when voice was worth it."

### D-029 · Connecting WhatsApp: bring-your-own first, Embedded Signup later
**Phase 1 (CLI, built) / 4 (builder screen) · Accepted** · *Changed 24 Nov 2026: Embedded Signup was the main path; reversed after
the Telegram-only testing decision (D-034).*

- **Options:** (a) Meta Embedded Signup with Replyo as a Tech Provider — best experience, but
  needs Business Verification and App Review; (b) each business creates its own Meta app and
  pastes its credentials — no approval needed, but clunky, and every business has its own webhook
  secret; (c) go through a WhatsApp solution partner (BSP) — extra fees and dependency.
- **Decision:** (b) — a builder screen in Phase 4 (since D-053; it was Phase 5) — with a per-business webhook URL (`/webhooks/whatsapp/t/<key>`)
  carrying its own verify token and app secret, tested against the fake Meta API. (a) later, once
  Replyo is approved as a Tech Provider and a live WhatsApp check is possible.
- **Why:** We test only on Telegram, and Embedded Signup can't be built or tested without Meta's
  approvals and a live account. Bring-your-own needs no approval and is fully testable with fakes.
- **Trade-off:** Clunkier onboarding for the first WhatsApp businesses; a second path to build later.
- **As built (Phase 1, milestone 3):** the bring-your-own path is built, ahead of the builder's
  screens (Phase 4). Connecting checks the credentials with Meta, encrypts the token and app secret
  (D-044), and keeps only a hash of the verify token. The webhook checks the signature with that
  number's own secret. A business knows its own app secret and could sign anything, so only items
  for the authenticated number are processed (T-40). `migrate connect-whatsapp` connects a real
  number for the live check.
- **Say it like this:** "We built the onboarding path we could test end to end first, and left
  the approval-gated one for when the approvals exist."

### D-030 · Keep every bot strictly business-scoped
**Phase 1 · Accepted · Narrowed by D-050**

- **Problem:** Since 15 Jan 2026, Meta bans general-purpose AI assistants on the WhatsApp
  Business API; AI used for a business's own customer support is allowed. Platforms like Replyo
  aren't explicitly addressed.
- **Decision:** Platform rules keep answers to the business's products, orders, policies and
  support; off-topic requests are politely declined; we alert if Meta tags any of our messages
  with the `general_purpose_ai` category.
- **Why:** Protects every business's WhatsApp number from enforcement, lowers cost, and shrinks
  the prompt-injection surface. The same scope applies on Telegram, which has no such ban: one
  product, one behaviour, lower cost.
- **Trade-off:** The bot feels narrower than a general chatbot — by design.
- **Narrowed by D-050 (24 Nov 2026):** the scope rule now follows the bot type and the
  channel. On WhatsApp it always holds. Q&A, customer-care and lead bots stay on their owner's
  content everywhere; only start-from-scratch bots may be general, and never on WhatsApp.
- **Say it like this:** "Policy compliance became a product decision: a focused bot is safer,
  cheaper and allowed."

### D-031 · One core, many channels: adapters for WhatsApp and Telegram
**Phase 1 · Accepted**

- **Problem:** Replyo must work on WhatsApp and Telegram (added 24 Nov 2026). The two apps differ
  in almost every detail: how webhooks are proven genuine, customer IDs, reply windows, receipts,
  formatting, limits and cost. Two copies of the pipeline would drift apart.
- **Options:** (a) a separate pipeline per app; (b) a third-party messaging aggregator (one API
  for many apps — extra fees, another processor holding personal data, its own outages); (c) one
  core pipeline plus a thin adapter per app, with a capability profile per channel.
- **Decision:** (c). An adapter only translates: it authenticates the webhook, turns raw payloads
  into our normalised events, sends, classifies errors, renders formatting and fetches media.
  Everything hard — dedupe, debounce, lease, AI, tools, handoff, analytics — lives in
  `packages/core` and never knows which app the customer used. Both adapters are built in
  Phase 1, and every adapter must pass the same contract test suite.
- **Why:** Building two real adapters at once keeps the interface honest — an interface designed
  around one implementation always leaks it. A third channel later (e.g. Instagram) is one
  adapter, not a rewrite.
- **Trade-off:** The "lowest common denominator" risk. Capability flags (reply window, receipts,
  message cost, who can start a chat, where a verified phone comes from) let each channel keep
  its own features.
- **Say it like this:** "Channels are plugins: an adapter translates each app into our events,
  and the core never knows which app the customer used."

### D-032 · Telegram: one bot per business, connected with its BotFather token
**Phase 1 (CLI) / 4 (builder screen) · Accepted**

- **Options:** (a) one shared Replyo bot for every business, routed by deep links — customers
  could hop between businesses inside one chat, the branding is Replyo's rather than the shop's,
  and one leaked token exposes every business; (b) one bot per business: the owner creates it in
  @BotFather (two minutes) and pastes its token into Replyo; (c) a Telegram Business connection:
  the business connects a bot to its own Telegram account, so customers chat with the shop's real
  profile. Since May 2026 this no longer needs Telegram Premium, but the bot may only reply in
  chats with a customer message in the last 24 hours, and it adds a permissions model.
- **Decision:** (b) now. (c) later as a second Telegram connection type — the same adapter with a
  few more event types (`business_connection`, `business_message`).
- **Why:** (b) needs no approval from anyone, goes live in a minute, is fully testable, and
  isolates businesses by credential: one leaked token exposes one bot. A bot ID can belong to
  only one business (a unique constraint).
- **Trade-off:** Customers chat with "@ShopNameBot" rather than the shop's own account, and the
  owner does a short BotFather step (the connect screen walks them through it).
- **With D-051 (24 Nov 2026):** read "business" as "Replyo bot": each Replyo bot connects its
  own Telegram bot, so an account with three bots can have three Telegram bots.
- **Say it like this:** "Each business brings its own bot, so isolation starts at the credential:
  one token, one tenant."

### D-033 · Telegram webhooks: secret header + random URL key; the token never in a URL
**Phase 1 · Accepted**

- **Problem:** Telegram doesn't sign webhook bodies the way Meta does (HMAC). Many tutorials put
  the bot token in the webhook URL, where it leaks into access logs, proxies and error reports.
- **Options:** (a) the token in the URL path; (b) accept only Telegram's published IP ranges;
  (c) a random `secret_token` per bot, which Telegram sends back in the
  `X-Telegram-Bot-Api-Secret-Token` header on every request, plus a random, unguessable key in
  the URL.
- **Decision:** (c), with (b) as an extra WAF rule in alert-only mode (Telegram says the ranges
  can change). Only a hash of the secret is stored; an unknown URL key and a wrong secret get the
  same `401`; after a rotation the old secret is accepted for 10 minutes. A drift check calls
  `getWebhookInfo` every 15 minutes: if the webhook URL isn't ours, someone else may hold the
  token, and the owner is told to revoke it in @BotFather.
- **Why:** Every request is authenticated without the token ever appearing in a URL, and the
  drift check catches the one attack the secret can't stop: a stolen token used to redirect the
  bot's updates elsewhere.
- **Trade-off:** A shared secret is weaker than a body signature — it relies on TLS for
  integrity. Acceptable because Telegram only delivers webhooks over HTTPS; per-bot secrets and
  the drift check limit the blast radius.
- **Say it like this:** "Meta signs its webhooks and Telegram doesn't, so we used a per-bot
  secret header, kept the token out of every URL, and watch for webhook hijacking."

### D-034 · Live testing on Telegram; WhatsApp proven with fakes and recorded payloads
**Phase 0 (applies to every phase) · Accepted**

- **Problem:** You chose to test only on Telegram. Live WhatsApp testing needs Meta setup: a test
  number limited to 5 recipients, 24-hour tokens, and Business Verification for anything more.
- **Options:** (a) live-test both; (b) live-test Telegram, and cover WhatsApp with a fake Meta API
  and Meta's documented payloads; (c) drop WhatsApp until later.
- **Decision:** (b):
  - Local development uses Telegram long polling, so a real phone can chat with a laptop with no
    public URL and no tunnel.
  - Staging uses a real webhook through the load balancer.
  - CI uses `mock-channels`, a fake Telegram Bot API and fake Graph API, because CI can't use
    real Telegram.
  - WhatsApp-only rules (24-hour window, templates, pricing, error codes) are plain logic,
    tested with recorded payloads.
  - Before the first real WhatsApp business, a one-day "WhatsApp live check" against Meta's
    test number is a release gate.
- **Why:** The core pipeline is shared (D-031), so Telegram testing exercises it end to end with
  a real app, for free and instantly. Only the WhatsApp adapter's edges stay unproven live — and
  they are listed.
- **Trade-off:** WhatsApp-specific surprises (payload quirks, undocumented errors) could appear at
  go-live. The live check and contract fixtures shrink that risk; they don't remove it.
- **Say it like this:** "We tested live on the cheap, instant channel, proved the other with
  contract tests, and wrote down exactly what still needed a live check."

### D-035 · Telegram client: our own small, typed client
**Phase 1 · Accepted**

- **Options:** grammY or Telegraf (full bot frameworks with their own update loop and
  middleware); node-telegram-bot-api (older, callback style); our own thin client over `fetch`
  with zod schemas for the update fields we read.
- **Decision:** Our own client for the dozen methods we use (`getMe`, `setWebhook`,
  `getWebhookInfo`, `deleteWebhook`, `getUpdates`, `sendMessage`, `sendChatAction`,
  `answerCallbackQuery`, `getFile`, `leaveChat`, `setMyCommands`, `setMyDescription`).
- **Why:** Frameworks want to own the update loop — exactly what our inbox pattern (D-003) and
  queues replace. And we need full control over three security-critical details: the token sits
  inside every request URL, so nothing may ever log a URL; error classification (`retry_after`,
  blocked users, revoked tokens); and per-bot rate limits.
- **Trade-off:** We maintain a few hundred lines and follow the Bot API changelog ourselves
  (Telegram ships often: version 10.5 came out on 22 Nov 2026). zod validation and contract
  fixtures catch shape changes.
- **Say it like this:** "We skipped the bot frameworks because our architecture already owns the
  update loop; a thin client let us control token handling and retries."

### D-036 · Identity on Telegram: user ID for the chat, verified phone only via "Share my phone number"
**Phase 5 · Accepted** · *Moved from Phase 2 by D-053.*

- **Problem:** Order lookups require the order's phone to match the customer (D-015). WhatsApp
  gives us the sender's phone number; Telegram gives only a numeric user ID.
- **Options:** (a) ask the customer to type their phone — anyone can type anyone's number, which
  opens other people's orders; (b) send an SMS code — costs money and adds an SMS provider;
  (c) Telegram's "Share my phone number" button (`request_contact`), which sends the number tied
  to the Telegram account, accepted only if the shared contact's `user_id` equals the sender.
- **Decision:** (c). The keyboard appears only when an order tool needs a phone and none is
  verified. The phone is stored on the contact like a WhatsApp number (plus a keyed hash) and
  marked "verified via Telegram"; it's asked for again after 90 days. Forwarded contact cards and
  typed numbers never count.
- **Why:** Telegram verified that number when the account was created — free, one tap, no SMS.
  The `user_id` check blocks the obvious trick of sending someone else's contact card.
- **Trade-off:** Customers who won't share their number can't look up orders by themselves;
  they're offered a human.
- **Say it like this:** "On Telegram identity is a user ID; we only trust a phone number the
  platform vouches for, and only when the contact card belongs to the sender."

### D-037 · Explicit AI consent on Telegram; humans can help without it
**Phase 1 · Accepted**

- **Problem:** Telegram's Bot Developer Terms (read on 24 Nov 2026):
  - require a privacy policy;
  - require keeping only what's needed and deleting it on request;
  - forbid using user data for AI products without explicit, revocable consent;
  - forbid bots connected to business accounts from passing chats to third-party APIs without
    the user's permission.

  Replyo sends message text to an LLM provider.
- **Options:** (a) rely on Telegram's standard bot privacy policy — it doesn't cover our
  processing; (b) a notice only; (c) a notice plus a one-tap "Agree & continue" before any
  message reaches the LLM.
- **Decision:** (c) on Telegram. The reply to `/start` says:
  - who the business is;
  - that an AI answers and a person can take over;
  - how long chats are kept;
  - the privacy link;
  - `/stop` and `/delete_my_data`.

  How the consent works:
  - Consent is recorded with the time and the notice version.
  - Until the customer agrees, their messages are saved and agents can answer them, but nothing
    goes to the AI.
  - `/stop` withdraws consent.

  On WhatsApp the notice stays as it is today; one-tap consent there is a per-business option.
- **Why:** Platform terms are part of the security model: breaking them can get every business's
  bot banned. Consent also fits DPDP's notice-and-consent model. The cost is one tap, at the
  moment Telegram already shows a Start button.
- **Trade-off:** Some first-time customers won't tap Agree. Their chats still reach a human, so
  nobody goes unanswered.
- **Say it like this:** "We treated the platform's terms as requirements: no message reaches the
  AI until the customer explicitly agrees, and a human can still help if they don't."
- *This is our reading of Telegram's terms — confirm with a lawyer before launch.*

### D-038 · No streaming of AI replies, even where Telegram supports it
**Phase 1 · Accepted**

- **Problem:** Since March 2026 every Telegram bot can stream a reply while it's being generated
  (`sendMessageDraft`). Streaming feels fast.
- **Options:** (a) stream the model's output as it arrives; (b) generate the whole reply, run the
  checks, then send it — showing "typing…" meanwhile.
- **Decision:** (b).
- **Why:** Our safety steps need the complete answer:
  - redaction;
  - the link allowlist;
  - the "not sure → offer a human" fallback;
  - the check-before-send that lets a human takeover win the race (D-017).

  Streaming would show customers text we might have to take back. It would also make the two
  channels behave differently.
- **Trade-off:** The reply appears all at once after a few seconds of "typing…", not word by word.
- **Say it like this:** "We gave up streaming because every check we run needs the whole answer:
  safety before speed."

### D-039 · Maintenance access through explicit policies, not BYPASSRLS
**Phase 0 · Accepted** · *Made while building Phase 0.*

- **Problem:**
  - The plan gave the maintenance role (`replyo_ops`) the `BYPASSRLS` attribute. On AWS RDS
    only a true superuser can grant it, and the RDS master user isn't one.
  - BYPASSRLS is also invisible in the schema: nothing in the tables shows who can see
    everything.
  - Separately, RLS silently stops protecting anyone if the app connects as the wrong role (a
    superuser, the table owner). One typo in `DATABASE_URL` is enough.
- **Options:** (a) BYPASSRLS for ops; (b) a second policy on every table —
  `maintenance_access … TO replyo_ops, replyo_migrator USING (true)`. For the app: (c) trust the
  configuration; (d) check the role at startup.
- **Decision:** (b) and (d).
  - Every tenant table has two policies: `tenant_isolation` for the app role, and
    `maintenance_access` for the ops and migrator roles.
  - The api and worker run `assertAppRoleSafe()` at startup. They refuse to start if their
    role is a superuser, has BYPASSRLS, owns the tables, or has maintenance access.
  - The app role can't delete a business at all.
- **Why:** It works the same locally and on RDS. Who sees what is written in the schema and
  enforced by the CI schema test. A misconfigured deploy fails loudly at boot instead of quietly
  leaking data.
- **Trade-off:** One extra policy per table (the schema test makes sure it's there); a few
  milliseconds at startup.
- **Say it like this:** "Maintenance access is an explicit policy, not a superpower — and the app
  refuses to boot with a role that could bypass tenant isolation."

### D-040 · Each service ships as one bundled file on a distroless image
**Phase 0 · Accepted** · *Made while building Phase 0.*

- **Problem:** In a pnpm monorepo, shipping a service usually means copying `node_modules` —
  hundreds of packages, install scripts, a package manager — into the image. That's a large
  attack surface and a slow start.
- **Options:** (a) compile each package with tsc and deploy `node_modules` (`pnpm deploy`);
  (b) run TypeScript directly with tsx in production; (c) bundle each service into one file with
  esbuild and run it on a minimal image.
- **Decision:** (c).
  - `scripts/build-app.mjs` bundles a service into `dist/index.js`, with a source map, and
    copies the SQL migrations next to it, so `dist/` is the whole service.
  - The image is `distroless/nodejs24` running as non-root: no shell, no package manager, no
    `node_modules`.
  - Internal packages export TypeScript source directly, so development needs no build step.
- **Why:** Less to attack; what was tested is exactly what runs; fast starts; one Dockerfile
  for every service.
- **Trade-off:** You can't open a shell inside a running container; logs and source maps take
  its place. A library that loads files at runtime could need special handling (none so far).
- **Say it like this:** "Each service is one bundled file on a distroless image — no
  node_modules, no shell, nothing extra to attack."

### D-041 · Database setup in three steps: bootstrap, migrate, seed
**Phase 0 · Accepted** · *Made while building Phase 0.*

- **Problem:** Each part of database setup needs different rights:
  - creating roles, the database and extensions needs admin rights;
  - applying migrations needs the table owner;
  - demo data must never reach production.

  One command with admin credentials on every deploy would be convenient — and dangerous.
- **Options:** (a) one setup script with admin rights; (b) drizzle-kit's migrator; (c) three
  separate commands, each with the least privilege it needs, plus a small migration runner of
  our own.
- **Decision:** (c), in `apps/migrate`:
  - `bootstrap` (admin, run rarely): roles, with passwords taken from the connection URLs; the
    database; extensions. Safe to rerun.
  - `migrate` (migrator role, every deploy):
    - SQL files in order, each in its own transaction;
    - a PostgreSQL advisory lock, so two deploys can't migrate at once;
    - a checksum per file, so editing an applied migration is an error;
    - it refuses to run old code against a newer database.
  - `seed` (app role, through RLS): demo businesses, only when `APP_ENV` is local or test.
- **Why:** Routine deploys never hold admin credentials, migrations are predictable and
  auditable, and the seed obeys the same rules as the app.
- **Trade-off:** About 150 lines of our own code instead of a library's.
- **Say it like this:** "Admin rights once for bootstrap, the owner role for migrations on every
  deploy, seeds only locally — least privilege at each step."

### D-042 · Supply-chain guards from day one
**Phase 0 · Accepted** · *Made while building Phase 0.*

- **Problem:** npm packages get hijacked. In 2025 attackers published malicious versions of
  popular packages, some of them spreading on their own, and they were caught within hours or
  days. A project that always installs the newest version takes that risk on every install.
- **Options:** trust the registry; audit after the fact; or several cheap layers.
- **Decision:** several cheap layers.
  - **One-day release age.** pnpm's `minimumReleaseAge: 1440` means a version must be at least a
    day old before we install it. During Phase 0 it blocked @sentry/node 11.17.0, which had been
    published the night before.
  - **Install scripts blocked** unless allowlisted (only esbuild's).
  - **CI and updates.** GitHub Actions pinned to commit SHAs; Dependabot with a 3-day cooldown.
  - **Secret scanning.** gitleaks scans the full history on every pull request, with an extra
    rule: the default Telegram rule only fires when "telegram" is on the same line. We planted a
    token, and it slipped through until we added the rule.
  - **Audit.** `pnpm audit` fails CI on high-severity issues.
- **Why:** Each layer is nearly free and blocks a different attack.
- **Trade-off:** New releases, security fixes included, arrive a day later. An urgent fix can be
  let through with `minimumReleaseAgeExclude`.
- **Say it like this:** "We don't install anything younger than a day, block install scripts, pin
  CI actions to SHAs — and we tested our secret scanner by planting a secret."

### D-043 · The raw inbox is tenant-scoped, behind Row-Level Security
**Phase 1 · Accepted** · *Made while building milestone 1. The plan had `webhook_events` as a
global table (ARCHITECTURE §9).*

- **Problem:** `webhook_events` keeps every update exactly as Telegram (later Meta) sent it:
  names, message text, sometimes phone numbers. The plan made it global, because a webhook
  arrives before we know which business it's for. But a global table of raw customer messages
  is the one place tenant isolation couldn't protect.
- **Options:** (a) a global table that only the api and worker touch; (b) a global table with
  encrypted payloads; (c) find the business first, then store the event under it, behind RLS
  like every other customer table.
- **Decision:** (c).
  - Telegram: the random key in the webhook URL identifies the bot, so the business is known
    before the body is even read. A narrow `SECURITY DEFINER` function,
    `resolve_telegram_webhook(key)`, does only that lookup. The local poller already knows
    its bot.
  - The dedupe key stays unique across all businesses: `tg:<channel_id>:<update_id>`.
  - WhatsApp (milestone 3) will do the same with the phone-number ID in each entry.
- **Why:** one rule with no exceptions: customer data always sits behind RLS. A buggy query
  can't leak another business's raw messages.
- **Trade-off:** one extra indexed lookup per webhook, through a privileged function we must
  keep narrow. An update for a disconnected bot can't be stored (there is no business to keep
  it for): it gets a `200` and is dropped.
- **Say it like this:** "Even the raw inbox is tenant-scoped: we work out the business from the
  URL key before saving, so there's no global table of customer messages."

### D-044 · Envelope encryption, with each token bound to its own row
**Phase 1 · Accepted** · *Made while building milestone 1; extends D-024.*

- **Problem:** A bot token is full control of a business's bot: whoever holds it can read and
  send its messages. The worker needs tokens, so we must store them, but a database dump or a
  backup mustn't reveal them. And someone able to write to the database shouldn't be able to
  give one business's bot another business's token.
- **Options:** (a) encrypt inside PostgreSQL with pgcrypto (the key travels with every query
  and can end up in logs); (b) one application key, AES-GCM over each token; (c) envelope
  encryption: a fresh data key per token, wrapped by a versioned master key, with each token
  bound to its row.
- **Decision:** (c), in `packages/crypto`, using only Node's built-in crypto:
  - AES-256-GCM. Every token gets its own random data key; the master key only ever encrypts
    data keys.
  - The stored value starts with a format version and the master-key version, so keys can be
    rotated while older tokens still open.
  - Each token is bound to its row: `telegram_bots.token:<channel_id>` is authenticated along
    with it. A ciphertext copied into another row fails to decrypt.
  - Locally the master keys come from `ENCRYPTION_KEYS`. In production AWS KMS holds them
    (Phase 7), and the stored format stays the same.
  - Every failure gives the same error ("cannot decrypt secret"): no hints for an attacker.
- **Why:** a leaked dump holds nothing usable; a rotation doesn't need a big-bang
  re-encryption; moving to KMS later is a small change.
- **Trade-off:** about 90 extra bytes per token, and under 150 lines of our own crypto code,
  kept small and covered by tests for tampering, a wrong row, a wrong key and rotation.
- **Say it like this:** "Tokens are envelope-encrypted, and each ciphertext is bound to its own
  row, so even someone who can write to the database can't move one business's token to
  another."

### D-045 · The local poller keeps no offset of its own
**Phase 1 · Accepted** · *Made while building milestone 1, after the first live demo lost a
message.*

- **Problem:** When polling Telegram, you confirm the updates you have by asking for the ones
  after them (the "offset"). We saved that offset in the database, so a restarted worker could
  carry on. Then the demo's fake Telegram restarted and numbered its updates from the start
  again, and the worker skipped the new messages as "already seen". Real Telegram can do
  something similar: after a week without updates, it picks the next update ID at random, and
  it can be lower than the last one. A dev bot left alone for a week is normal.
- **Options:** (a) keep saving the offset and add special cases; (b) keep no offset of our own,
  because Telegram already remembers what we confirmed.
- **Decision:** (b).
  - The offset lives only in memory, and only to confirm the batch we just saved.
  - After an empty poll, a restart or a lost lease, the poller asks without one, and Telegram
    sends the oldest unconfirmed updates, whatever their IDs.
  - Updates are still saved before they are confirmed, so a crash means a repeat (deduplicated),
    never a loss.
  - The `poll_offset` column is dropped (migration 0003). The fake Telegram now never reuses
    IDs after a restart, like the real one.
- **Why:** a copy of state that the provider owns can only drift from it. Dropping the copy
  removes this whole class of bug.
- **Trade-off:** after a restart, a few updates can arrive twice; dedupe absorbs them.
- **Say it like this:** "We stopped keeping a copy of state Telegram already owns: the poller
  confirms only what it has saved, and otherwise lets Telegram say where it left off."

### D-046 · Open source under the MIT license
**All phases · Accepted** · *24 Nov 2026 (Addendum 2 in BRIEF.md). Revised the same day: Replyo
is a personal project for your resume, so the business-protection license (AGPL) and the plan
for a paid hosted service were dropped.*

- **Problem:** The code will be public, so recruiters, interviewers and other developers can
  read it, run it and learn from it. It needs a license that says what they may do with it.
- **Options:** (a) MIT; (b) Apache-2.0 (MIT plus a patent grant); (c) AGPL-3.0 (anyone hosting a
  modified copy must publish it — a protection that only matters to a business); (d) no license
  at all, which legally means nobody may reuse it.
- **Decision:** (a) MIT, for everything, widget included.
  - The repo goes public whenever you like (since plan v1.3: by the end of Phase 3, when the
    kit is published on npm), with the `LICENSE` file and a short note on how to report
    security bugs.
  - "Hosted" means a live demo you can link from your resume (Phase 7), not a business.
    Billing stays, in Phase 6, as a feature to show, in Razorpay's test mode.
- **Why:** it's the simplest, best-known open-source license; nobody has to read legal text to
  try Replyo.
- **Trade-off:** anyone may reuse the code, even commercially. For a portfolio project, that's a
  plus.
- **Say it like this:** "It's MIT-licensed and public: clone it, run one command, and you have
  the whole system."

### D-047 · A chat widget for businesses' own websites and apps: the third channel
**Phase 3 · Accepted** · *Your addition, 24 Nov 2026; timing chosen by you. Revised by D-052: developers get a native React kit, and the iframe is for the no-code script tag.*

- **Problem:** Many brands want support inside their own website or app, not only on WhatsApp
  or Telegram. But a website is open to anyone, including bots and impostors. Anything running
  in a browser can be edited by its user. And a widget lives inside someone else's page.
- **Options:**
  - (a) a script that draws the chat directly into the host page;
  - (b) a tiny loader script that opens the chat in an iframe served from Replyo's domain;
  - (c) only an API, and every business builds its own chat screen.
- **Decision:** (b), with (c) as a later addition for brands that want their own design.
  - **Loading:** one `<script>` line under 10 KB adds the chat button. Mobile apps show it in
    a WebView first, native SDKs later. *(Revised by D-052: React apps use the native
    `@replyo/react` kit instead of a React wrapper around this iframe.)*
  - **Allowed domains:** the iframe page sends `Content-Security-Policy: frame-ancestors`
    with the business's allowed domains, so browsers refuse to show the widget anywhere else.
  - **Identity:**
    - Anonymous by default: a random visitor ID kept in the iframe's own storage.
    - A logged-in customer comes with a short-lived token that the business's own server
      signs, using a secret only it and Replyo know.
    - Only a valid signature unlocks order tools. Anything else is treated as anonymous, and
      no phone number is needed (D-015's rule, applied to the web).
  - **Same core:** a `web` channel adapter, like WhatsApp's and Telegram's. Replies arrive
    live, over Server-Sent Events (D-052). An AI and privacy notice appears before the first
    message, and STOP and "delete my data" work as on the apps.
  - **Abuse limits:** per-visitor, per-IP and per-business limits, plus the daily AI budget.
    A bot check (such as Cloudflare Turnstile) switches on under attack.
- **Why:** the iframe protects both sides: the host page's scripts can't read the chat, and
  our code can't break their page. A signature from the business's server is the only
  identity on the web we can trust.
- **Trade-off:**
  - An iframe can't be restyled freely, so we offer theme settings instead.
  - Browsers partition third-party storage, so an anonymous visitor's history stays in one
    browser on one site.
  - Anonymous visitors cost AI money, hence the limits.
- **Say it like this:** "The widget is an iframe from our domain that browsers only show on the
  business's own sites, and a customer counts as logged in only if the business's server signed
  for them."

### D-048 · Plugins instead of forks, and a built-in "your own API" order connector
**Phase 5 · Accepted** · *24 Nov 2026, from your idea that brands can fork and add their own APIs. Moved from Phase 2 by D-053.*

- **Problem:** Brands with their own systems (an Amazon-like or WROGN-style app) need their own
  tools and order sources. Forking the code works, but a fork drifts: it stops receiving
  security fixes and new features unless someone merges them by hand.
- **Options:**
  - (a) fork and edit;
  - (b) a plugin interface and a `plugins/` folder;
  - (c) a no-code HTTP connector that calls the business's API;
  - (d) both (b) and (c).
- **Decision:** (d).
  - **One interface for tools and order connectors:** a name, a description for the AI, an
    input schema, and a handler. The handler receives the business and the verified
    customer from the server, never from the AI (D-015). The interface carries a version
    number.
  - **Built-in order connectors:**
    - Shopify;
    - order CSV;
    - **"your own API"**: the business exposes one endpoint ("give me order 123"). Replyo
      signs every request with a per-business secret, waits at most 5 seconds, checks the
      answer's shape, and does the identity match itself, so a bug on their side can't show
      someone else's order.
  - **Anyone running Replyo** drops their own plugins into `plugins/`.
  - Forking stays possible, since it's open source, but it shouldn't be needed.
- **Why:** upgrades stay a `git pull` away, and the core enforces the identity rule for every
  tool, ours or yours.
- **Trade-off:** a plugin interface is a promise. Changing it breaks people's plugins, so it's
  versioned and changed rarely.
- **Say it like this:** "You extend Replyo with plugins, not forks, and the core enforces the
  identity checks for every tool, including yours."

### D-049 · The AI answers in a fixed structure, and code decides what happens
**Phase 1 · Accepted** · *Made while building milestone 2.*

- **Problem:** A model that answers in free text leaves everything else to guesswork. Did it
  mean to hand over to a person? Is "ok" worth a reply? Was the answer cut off? Every guess is a
  bug, and some cost money (on WhatsApp every reply is billed).
- **Options:** (a) free text, plus keyword checks on the output; (b) function calling for the
  decisions; (c) strict structured output: a JSON schema the model must fill in.
- **Decision:** (c). Every answer is `{ reply, no_reply, needs_human }`, enforced by the
  provider's strict mode and checked again with zod:
  - `no_reply` → nothing is sent ("ok 👍" isn't worth a billable message);
  - `needs_human` → the chat switches to a person, with our own fixed handover text;
  - anything else that's malformed or empty → the polite fallback, never a half-answer.
  The model writes words; code decides whether, what and how to send. Phase 2's tools come on
  top of this (D-012, D-015).
- **Why:** the decision points are explicit, testable without a model (the mock fills in the
  same structure), and can't be talked out of by a customer.
- **Trade-off:** a few extra output tokens per reply, and a schema to keep in step with the
  prompt.
- **Say it like this:** "The model fills in a form — reply, no reply, or hand over — and code
  acts on it; nothing is inferred from free text."

### D-050 · Replyo is a chatbot builder: bot types are presets over one engine
**All phases · Accepted** · *Your direction, 24 Nov 2026 (Addendum 3 in BRIEF.md). Narrows
D-030.*

- **Problem:** Replyo was planned as AI customer support. But people want chatbots for many
  jobs: FAQs, course help, docs, events, collecting enquiries — and customer care for
  businesses with a team. Building each as its own product would multiply the work, and the hard
  parts (channels, reliability, safety) would be written several times.
- **Options:**
  - (a) stay a customer-support product;
  - (b) a separate product for each use case;
  - (c) one engine, with bot types as presets that switch skills on or off;
  - (d) a drag-and-drop flow builder, like Botpress or Voiceflow.
- **Decision:** (c).
  - **Four types:**
    - *Q&A bot* (the default): answers from your content;
    - *customer care*: adds handing chats to a person, a team inbox, tickets and order status;
    - *lead capture*: adds collecting names and phone numbers, with consent;
    - *start from scratch*: your own instructions, with every skill off until you switch it on.
  - **Skills are the building blocks:** answering from content, handoff, tickets, order
    lookups, lead capture — later, appointment booking. A type only decides which start on;
    owners can change them later.
  - **Rules that hold for every type:**
    - Q&A, customer-care and lead bots answer only from their owner's content, or say they
      don't know. Only start-from-scratch bots may use general knowledge.
    - WhatsApp only takes bots about the owner's own business, never start-from-scratch bots:
      Meta has banned general-purpose AI chatbots there since 15 Jan 2026. This narrows D-030.
    - On Telegram, every user taps Agree before any AI processing, whatever the type (D-037).
- **Why:** with one engine, everything hard is built and tested once, and a type is just data,
  so adding one later is cheap. A flow builder (d) is a whole product of its own, and types plus
  switches cover most needs.
- **Trade-off:** the engine checks skills in a few places (the prompt, commands, tools,
  channels). And a type can't do anything the engine doesn't support, where a flow builder could.
- **Say it like this:** "Bot types are presets over composable skills, not separate products, so
  channels, reliability and safety are built once."

### D-051 · Accounts have many bots, and each bot's settings drive the AI
**Phase 2 · Accepted** · *24 Nov 2026, with D-050.*

- **Problem:** In Phase 1, one business is one bot: the AI reads the business's name, type and
  description, and every channel belongs to the business. A chatbot builder needs many bots per
  account, each with its own content, instructions and channels.
- **Options:**
  - (a) one account per bot: simple, but owners juggle logins, and a team can't share bots;
  - (b) an account with many bots, with isolation still per account;
  - (c) isolation per bot (Row-Level Security keyed on the bot).
- **Decision:** (b).
  - **Accounts** are today's tenants: the Row-Level Security boundary stays exactly where it is
    (D-009).
  - A **`bots`** table, one row per bot inside an account: type, instructions, tone, language,
    greeting, the fallback contact, "answer only from my content", skills, health-topics
    rules, appearance, and a secret for signing logged-in users (D-052).
  - **Every channel belongs to one bot**, and a bot can have many channels. Content, AI
    settings and costs belong to the bot.
  - **The AI's prompt is built from the bot**, not from the account's business type. The clinic
    rules become a health-topics switch any bot can turn on.
  - **Migration:** each Phase 1 business becomes an account with one bot, and every existing
    channel points at it, so nothing built so far breaks.
- **Why:** bots in one account share a team and a bill, which is how people work. And one
  isolation boundary is simpler to prove than two.
- **Trade-off:** a bug could mix up two bots *of the same account* (never two accounts), so tests
  check that a bot only ever searches its own content.
- **As built (Phase 2, milestone 1):**
  - The migrated bot takes its account's own ID, so the upgrade needs no lookup table and the
    seed can find it; a test runs the migration on a database holding Phase 1 data.
  - Type presets live next to the schema (`TEMPLATE_PRESETS`); changing a bot's type re-applies
    its preset, while its handle, channels and history stay.
  - A bot without handoff never shows "Talk to a person" or `/human`, in the notice, the help or
    Telegram's command menu, and the AI's "needs a person" becomes the owner's contact.
- **Say it like this:** "Accounts are the security boundary and bots are the product unit: RLS
  keeps accounts apart, and tests keep one account's bots apart."

### D-052 · A developer kit in layers, like RainbowKit on wagmi
**Phase 3 · Accepted** · *Your direction, 24 Nov 2026 (Addendum 3 in BRIEF.md). Revises D-047.*

- **Problem:** Developers want a bot inside their own app. An API alone makes them build the
  whole chat UI: messages, typing, history, reconnecting, accessibility. A fixed iframe can't be
  made to look like their app. RainbowKit shows a better way for wallets: a complete UI that
  works the moment you drop it in, with every layer underneath still open.
- **Options:**
  - (a) the API only;
  - (b) only the iframe bubble, with a React wrapper around it (D-047's plan);
  - (c) layers: a chat API, a framework-free client library, and a React kit with themes and a
    headless hook — keeping the iframe bubble for sites without code.
- **Decision:** (c).
  - **Chat API v1:**
    - publishable keys (`pk_`) for browsers: they can only chat with one bot, and only from its
      allowed domains;
    - secret keys (`sk_`) for servers: stored only as hashes, shown once, and refused when sent
      from a browser;
    - identity tokens, signed by the developer's own server, for logged-in users (D-047's
      rule);
    - each message carries a client ID, so a retry never duplicates it;
    - live events over Server-Sent Events, which resume after a dropped connection with
      `Last-Event-ID`.
  - **`@replyo/client`:** framework-free TypeScript over the API, the way wagmi and viem sit
    under RainbowKit. Vue, Svelte, plain JavaScript and React Native can use it.
  - **`@replyo/react`:**
    - `ReplyoProvider`, `<ChatBubble />` and `<ChatPanel />`;
    - `useReplyoChat()` for your own design, like RainbowKit's `ConnectButton.Custom`;
    - `lightTheme()` and `darkTheme()`;
    - styles scoped with `--replyo-*` variables and prefixed class names; English and Hindi.
  - **We use our own kit everywhere:** the script-tag bubble, the shareable link page and the
    dashboard's test chat are all built from `@replyo/react`.
  - **The kit renders inside the developer's app**, not in an iframe: it's their site and their
    users. **The iframe stays for the no-code script tag**, where a site may run anyone's
    scripts (D-047).
  - Published to npm with semver, a changelog and provenance; MIT (D-046).
- **Why:** developers get a working chat in minutes and lose nothing when they want control. One
  UI is built and tested once. And SSE is plain HTTP that any client can use.
- **Trade-off:** a public SDK is a promise — breaking it breaks other people's apps — so changes
  go through semver and deprecation warnings. React comes first; other frameworks use the client
  library (or the bubble) for now.
- **Say it like this:** "Like RainbowKit on wagmi: a framework-free client, a React kit on top,
  and a headless hook — and our own bubble, link page and dashboard are built from the same kit."

### D-053 · Phase order after Phase 1: knowledge, developer kit, builder, skills
**Phases 2–7 · Accepted** · *24 Nov 2026, with D-050 – D-052.*

- **Problem:** The order after Phase 1 — knowledge and tools, then the dashboard and inbox, then
  analytics, onboarding and billing — was made for a support product. For a chatbot builder, the
  inbox and order tools matter to one bot type only, while the web and a way to build bots
  matter to all of them.
- **Options:** (a) keep the order and add the new work at the end; (b) reorder, so that each
  phase leaves something usable for every bot type.
- **Decision:** (b):
  - Phase 2: bots and knowledge;
  - Phase 3: developer kit and web;
  - Phase 4: builder dashboard;
  - Phase 5: skills — customer care and lead capture;
  - Phase 6: sign-up, billing and analytics;
  - Phase 7: production on AWS.

  The kit comes **before** the dashboard: the dashboard's test chat is built from it, and bots
  made from the command line can use the kit meanwhile.
- **Why:** after every phase there's a working product to show: Q&A bots on Telegram (2), then
  on any website and inside apps (3), made without code (4), with a team behind them (5),
  self-serve with costs (6), and live (7).
- **Trade-off:** one phase more than before (seven after Phase 0). The team inbox, which the brief
  put in its Phase 3, arrives in Phase 5.
- **Say it like this:** "We reordered so every phase ships something usable, and built the SDK
  before the dashboard, so the dashboard is built on it."


### D-054 · Uploaded files live in Postgres until Phase 7, then S3
**Phase 2 · Accepted** · *24 Nov 2026, milestone 2.*

- **Problem:** A file must be kept after it's read, so it can be read again later (a better
  parser, a new embedding model). The plan said S3, with a local S3 in Docker — but MinIO's
  community images are no longer published (see Phase 0), and any other local S3 is one more
  service to run.
- **Options:** (a) another local S3 stand-in; (b) a `blobs` table in Postgres for now, S3 in
  Phase 7; (c) keep nothing: read each file once and throw it away.
- **Decision:** (b). A blob belongs to one account, is stored once per account however often
  it's uploaded (SHA-256, EC-E13), is at most 20 MB, and sits under RLS like every table. A
  source points at its blob; removing the last source that uses it deletes it.
- **Why:** nothing new to run; files get the same isolation and backups as the rest of the data;
  only two places touch file bytes (saving a file source, reading it in the ingest worker), so
  moving to S3 changes those two.
- **Trade-off:** files make the database and its backups bigger. Fine for a demo's handful of
  files, not for many accounts — hence S3 in Phase 7.
- **Say it like this:** "Files sit in Postgres for now, deduplicated and under the same row-level
  security; moving them to S3 is a storage swap in two places, not a redesign."

### D-055 · A command line instead of an admin API until the dashboard
**Phase 2 · Accepted** · *24 Nov 2026, milestone 2.*

- **Problem:** Until the dashboard (Phase 4), bots must be created, set up and taught their
  content some other way. The plan said "an admin API and CLI".
- **Options:** (a) an admin HTTP API guarded by one master key, plus a CLI that calls it; (b) a
  CLI that runs the same core functions itself, in a one-off container that already has the
  database settings.
- **Decision:** (b): `pnpm replyo <command>` runs `docker compose run migrate <command>`
  (`apps/migrate/src/manage.ts`); files go in on stdin. The real APIs arrive with their users
  and real sign-in: the chat API in Phase 3, the builder's API in Phase 4.
- **Why:** an admin API would be a powerful endpoint across every account, behind one shared
  key — something to design, secure, test and later delete. The CLI adds nothing to attack:
  whoever can run containers on the machine already owns the database.
- **Trade-off:** it works only where the stack runs (your laptop); nothing remote can add content
  before Phase 4.
- **Say it like this:** "I skipped a throwaway admin API with a master key: the CLI calls the
  same core functions locally, and the real APIs come with real authentication."

### D-056 · Every change to a source gets its own read, and an older read gives way
**Phase 2 · Accepted** · *24 Nov 2026, milestone 2.*

- **Problem:** Reading a source takes seconds to minutes. If the owner adds a Q&A pair while it's
  being read, the read finishes with the old pairs and marks the source "ready": the new pair is
  silently lost. Job IDs make it worse — a second job for the same source is dropped while the
  first one still exists.
- **Options:** (a) lock the source for the whole read (the owner's edits wait); (b) a revision
  number: every change raises it and queues a job named after it, and a read only writes if the
  revision is still the one it started from; (c) always read twice "just in case" (double cost).
- **Decision:** (b). `kb_sources.revision`; job ID `ingest_<source>_<revision>`; every write at
  the end of a read checks the revision. A read that lost the race ends as `superseded`, and
  what it spent on embeddings is still recorded (`llm_runs.outcome = 'discarded'`).
- **Why:** owners never wait, no change is lost, and a slow old read can never overwrite a newer
  one.
- **Trade-off:** a superseded read's embeddings are wasted — a fraction of a cent per source.
- **Say it like this:** "Ingestion uses optimistic concurrency: a revision per source, one job
  per revision, and compare-before-write, so a slow old read can't clobber a newer one."

### D-057 · The daily AI budget counts conversations, not reading content
**Phase 2 · Accepted** · *24 Nov 2026, milestone 3.*

- **Problem:** Each bot has a daily AI budget (US$2 by default), so a runaway chat or a flood of
  messages can't run up a bill. But reading content costs money too (embeddings): an owner who
  uploads a big PDF could use up the day's budget and silence their own bot.
- **Options:** (a) one budget for everything; (b) the budget counts what conversations cost —
  understanding, searching and answering — and reading content is limited separately, by the
  content limits (100 sources, 10,000 pieces per bot).
- **Decision:** (b). The day ends at midnight in the account's time zone. Over budget, the bot
  sends a polite message instead of calling the AI — on bots without a person, with the owner's
  contact and no promise that anyone will reply — and the worker logs it (IDs only).
- **Why:** owners control what they upload, and the content limits already cap it; what owners
  can't control is how much people chat.
- **Trade-off:** embeddings are outside the daily guard. At $0.02 per million tokens, even the
  content limit is a few cents.
- **Say it like this:** "The budget guards what strangers can trigger — conversations — while
  what the owner uploads is capped by content limits."

### D-058 · Phases 3 and 5 are built in parallel, with written contracts
**Phases 3–5 · Accepted** · *24 Nov 2026, your choice of two tracks.*

- **Problem:** Phases 3, 4 and 5 one after another take long, but they aren't independent:
  Phase 4's dashboard is built on Phase 3's kit and keys, and Phase 5's inbox lives in Phase 4's
  dashboard.
- **Options:** (a) one phase at a time; (b) all three at once; (c) two tracks now — Phase 3,
  and Phase 5's engine without its screens — with Phase 4 starting once Phase 3's API settles.
- **Decision:** (c), on two branches in their own worktrees, under the rules in
  [TRACKS.md](TRACKS.md): who owns which files, a block of numbers per track, four shared
  contracts (who a customer is, one AI path for every channel, reply messages, the answer
  pipeline's entry point), and a fixed merge order. Prepared first: migration 0010 (a verified
  email on contacts), `verifiedIdentityOf`, and a separate test database per worktree.
- **Why:** the two tracks touch different parts of the code and meet in one place — who a
  customer is — which is settled before either starts.
- **Trade-off:** merging takes work (track B's migrations are renumbered), and there are two
  phases to follow at once instead of one.
- **Say it like this:** "We split the work along the dependency graph, agreed the one interface
  the tracks share before starting, and merged in a fixed order."

### D-059 · Phase 4 joins as a third track
**Phase 4 · Accepted** · *24 Nov 2026, your request to build Phase 4 too.*

- **Problem:** D-058 started Phase 4 only after Phase 3's API settled, because the dashboard is
  built on Phase 3's kit and keys. You asked for Phase 4 to be built at the same time.
- **Options:** (a) wait for track A; (b) start Phase 4 now, without the parts built on track A.
- **Decision:** (b): track C builds sign-in, roles, the dashboard API and live updates, the bot
  builder, conversations, the gap list, costs, connecting Telegram and WhatsApp, and privacy.
  The test chat and the web publish options follow after track A merges. [TRACKS.md](TRACKS.md)
  gives track C its own files, numbers and port range, and adds a fifth contract: every table
  holding a person's data can be erased, whichever track made it.
- **Why:** most of Phase 4 doesn't touch track A's work; the two meet in `apps/api` only where
  routers are mounted.
- **Trade-off:** three branches to merge, two of them renumbered, and three phases to follow at
  once.
- **Say it like this:** "The dashboard was built alongside the SDK it depends on, with the
  dependent screens left for after the merge."

### D-060 · A web message arrives like a webhook
**Phase 3 · Accepted** · *24 Nov 2026, Phase 3 milestone 1 (track A, D-058).*

- **Problem:** The chat API receives messages from browsers, apps and servers. It could write
  them straight into the conversation and call the AI itself — but then the web would get its
  own copy of everything the pipeline already does well: dedupe, STOP and START, handoff, the
  burst debounce, the reconciler, the AI turn's checks.
- **Options:** (a) the API saves the message and calls the AI; (b) the API saves the message to
  `messages` and queues the AI turn; (c) the API saves the message to the raw inbox
  (`webhook_events`), exactly like a webhook, and queues it; the worker does the rest.
- **Decision:** (c). The API checks the session, then saves a small event (`v: 1`, the sender
  from the session, the text, the client's message ID) with the dedupe key
  `web:<channel>:<SHA-256 of sender and client ID>`, and queues `process-event`. The worker
  parses it with the `web` adapter and runs the same code as Telegram's and WhatsApp's. Each
  bot gets one `web` channel, created by its first chat; pausing it switches the web chat off.
- **Why:** one path for every channel (contract 2 in TRACKS.md): the web gets every rule for
  free, and Redis can lose a job without losing a message (the reconciler re-queues it). The
  api stays fast and never calls the AI.
- **Trade-off:** a visitor's own message appears a moment later (after the worker saves it),
  so the kit shows it as "sending" until its live event arrives.
- **Say it like this:** "Web messages go through the same inbox as webhooks — save, queue,
  process — so the web inherited dedupe, compliance and the reconciler instead of copying them."

### D-061 · Publishable and secret keys, found by their hash
**Phase 3 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** Browsers need a key to start a chat, and anything in a web page is public.
  Servers need a key that can do more, and that must never leak. A key also has to be found
  quickly, before we know whose account it is.
- **Options:** (a) one kind of key, checked against the Origin header; (b) publishable keys
  for browsers plus secret keys for servers, each looked up by a hash.
- **Decision:** (b), like Stripe:
  - every key is `pk_` or `sk_` plus 24 random bytes; a request finds it through a narrow
    database function by the key's SHA-256 (`resolve_api_key`);
  - a secret key is stored only as that hash, so it's shown once; a publishable key is public
    anyway, so it's kept too (the dashboard shows its snippet again);
  - a publishable key only starts chats with its bot. From a browser, the `Origin` must be one
    of the bot's allowed origins (or Replyo's own pages); apps and servers send no Origin, and
    the limits and budget hold them back;
  - a request with a secret key **and** an `Origin` header comes from a browser: refused, and
    the key is flagged as leaked;
  - revoking a key ends the sessions it started.
- **Why:** the key in a page can't do harm beyond chatting, and the key that can is never in
  a page. Hash lookups need no secret comparison, and nothing in the database works as a key.
- **Trade-off:** the Origin check only binds browsers; a script can claim any Origin. That's why
  the real protection is the limits and the daily budget (T-34).
- **Say it like this:** "Publishable keys are public and can only chat, from allowed origins;
  secret keys are hashed, shown once, and refused if they ever arrive from a browser."

### D-062 · Logged-in users: a standard JWT signed by the owner's server
**Phase 3 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** A logged-in shopper should be "user 42" to the bot — with their order history
  across devices, and (Phase 5) their orders. But a browser can claim anything.
- **Options:** (a) trust a user ID from the page; (b) our own signed format; (c) a standard
  JWT (HS256), signed by the owner's server with a secret per bot.
- **Decision:** (c). The owner's server signs `{ sub, email?, phone?, name?, exp }` with the
  bot's identity secret; any JWT library does it. We accept only HS256 (never `none`, never
  the token's own choice), compare the signature in constant time, and refuse tokens that
  expire more than an hour ahead.
  - Identity secrets have their own table: envelope-encrypted, bound to their row (D-044),
    shown once. Rotating keeps the previous one valid for 10 minutes (`--now`: not at all).
  - A valid token makes the contact `user:<sub>`, and saves its phone and email as verified
    (contract 1). Each token is a full statement of who the user is **now**: a phone the
    newest token no longer carries stops being verified.
  - A bad or expired token never breaks the chat: the person chats anonymously, and the
    session response says why, so the kit can ask the app for a fresh token.
- **Why:** developers already know JWTs; the secret never leaves their server; and order
  tools can trust `verifiedIdentityOf` because only a signature writes it.
- **Trade-off:** a symmetric secret means we could sign tokens too; fine, since we are the
  ones who check them. A public-key scheme (owners keep the private key) can come later.
- **Say it like this:** "The page carries a short-lived JWT the business's server signed;
  we pin the algorithm, cap the lifetime, and only a valid signature makes someone a user."

### D-063 · Web sessions: short-lived, hashed, tied to where they started
**Phase 3 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** After the key and the identity are checked once, every message and every live
  connection needs to say "this is that chat" cheaply.
- **Options:** (a) send the key and identity token with every request; (b) a signed,
  stateless session token; (c) a random session token stored as a hash, in a table.
- **Decision:** (c). `POST /v1/sessions` returns `ses_` plus 32 random bytes, valid 12 hours;
  only its SHA-256 is stored (`web_sessions`), found through `resolve_web_session`. A session
  remembers the Origin it started from: a request with another Origin is refused. It ends when
  it expires, or when its key is revoked. Anonymous visitors keep a random visitor ID (at
  least 22 URL-safe characters) in their browser; with it, they resume their chat.
- **Why:** revocable at once (a stateless token isn't), nothing in the database works as a
  session, and a token stolen from one site's page is useless on another site's page.
- **Trade-off:** one database lookup per request; an index on the hash makes it cheap. A
  visitor ID is a bearer secret for an anonymous chat, so it's long and random.
- **Say it like this:** "Sessions are random tokens we store hashed, tied to the origin that
  created them and to the key that started them, so revoking either ends them."

### D-064 · Live events: Server-Sent Events over a Redis stream of IDs
**Phase 3 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** Replies, "typing…" and the visitor's own messages (from another tab) must reach
  open chats at once, and a dropped connection must resume exactly — nothing missed, nothing
  twice. And "nothing personal sits in Redis" (ARCHITECTURE §3).
- **Options:** (a) WebSockets; (b) SSE fed by Redis pub/sub only (lost if no one listens);
  (c) SSE fed by a Redis Stream per conversation, with pub/sub only to wake listeners.
- **Decision:** (c). The worker appends `{type, message ID}` or `{typing}` to the
  conversation's stream (XADD, last 500 events, kept a day) and pokes a pub/sub channel. Each
  api process has one subscriber; an open connection reads the stream from its own position,
  loads each message from PostgreSQL (through RLS), and writes it with the stream ID as the
  SSE `id`. A reconnect sends `Last-Event-ID` and continues right after it. If the stream no
  longer reaches back that far (trimmed, or Redis lost it), the server says `reset`, and the
  client reloads the history — PostgreSQL is the truth (D-020). Delivering a web reply means
  publishing its event, then marking it sent; if publishing fails, the send job retries.
- **Why:** SSE is plain HTTP (fetch can read it, proxies pass it); stream IDs give exact
  resume for free; IDs only keep text out of Redis.
- **Trade-off:** a database read per event per open connection; fine for chat volumes. The
  history response carries the stream position, so a client never falls between the two.
- **Say it like this:** "A Redis Stream per chat holds only IDs; SSE event IDs are stream IDs,
  so Last-Event-ID resumes exactly, and if Redis forgot, the client reloads from Postgres."

### D-065 · Abuse limits in Redis, and a bot check that switches on by itself
**Phase 3 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** A public chat costs AI money for every message, and anyone can script it.
- **Options:** (a) the daily budget alone; (b) a CAPTCHA on every chat; (c) layered limits
  per visitor, IP, key and bot, plus a bot check only while a bot is under attack.
- **Decision:** (c). Fixed windows in Redis: new chats per IP and per bot; messages per
  visitor (a minute and a day), per IP, per key and per bot; live connections per session and
  per IP; server calls per key. IPs are stored only as keyed hashes. If Redis is down, limits
  let requests through: the budget still caps the cost. When a bot gets more new chats a
  minute than usual, Cloudflare Turnstile is required for new chats for 30 minutes (existing
  chats carry on); its public test keys work locally, and production refuses them.
- **Why:** real visitors never see a challenge on a normal day, and an attack costs the
  attacker a challenge per chat.
- **Trade-off:** the thresholds are guesses until there's real traffic; they're one setting.
- **Say it like this:** "Limits at four levels, IPs only as keyed hashes, and a Turnstile
  check that only appears when a bot is actually under attack."

### D-066 · The client is a small store; the React kit renders it
**Phase 3 · Accepted** · *24 Nov 2026, Phase 3 milestone 2.*

- **Problem:** `@replyo/client` must work without a framework (Vue, Svelte, plain JavaScript,
  React Native), and `@replyo/react` must not do the chat logic twice. React apps also render on
  servers (Next.js), where nothing chat-related may run.
- **Options:** (a) React hooks hold the logic, other frameworks get nothing; (b) an
  event-emitter client, and each framework rebuilds the state; (c) the client is a small store —
  `getState()` plus `subscribe()` — holding the whole chat state, and React reads it with
  `useSyncExternalStore`.
- **Decision:** (c).
  - The store holds `status`, `connection`, `messages`, `isTyping`, `bot`, `identity`,
    `hasMore`, `error` and `botCheck`; nothing starts until `start()`, so creating a client on
    a server is harmless, and `ReplyoProvider` starts it in an effect (browser only).
  - Sending: each message gets a random client ID and shows at once; the client retries with
    the same ID (network errors, 5xx, 429 with `Retry-After`, an expired session) and gives up
    visibly only when the server refuses it. Offline, messages wait and go out on `online`.
  - Live events are read with `fetch` (the session goes in a header, which `EventSource` can't
    do), resumed with `Last-Event-ID`; where a response can't be streamed (some React Native
    setups) it checks the history every few seconds.
  - Who is chatting: an anonymous session is kept in `localStorage` and resumed; a logged-in
    user's session never is — it starts from their token. A refreshed token for the same user
    (same `sub`, read but not trusted) keeps the chat; another user, or a logout, starts a new
    one and clears the screen (EC-P12).
  - Each provider owns its client: two bots on one page never share state (EC-R07).
- **Why:** one tested chat engine for every UI, and the React layer stays thin — the same
  layering as wagmi under RainbowKit.
- **Trade-off:** a store re-renders every subscriber on each change; a chat changes a few
  times a second at most.
- **Say it like this:** "The client is a framework-free store with getState and subscribe; React
  reads it through useSyncExternalStore, and so can anything else."

### D-067 · The kit's styles: scoped classes, CSS variables, a style element
**Phase 3 · Accepted** · *24 Nov 2026, milestone 2.*

- **Problem:** The kit renders inside other people's apps. Their CSS (a reset, `* {}`, Tailwind's
  preflight) must not break the chat, our CSS must not touch their page, and installing must
  need no CSS setup.
- **Options:** (a) a stylesheet developers import; (b) Shadow DOM; (c) CSS-in-JS with a runtime;
  (d) one static stylesheet, scoped by `replyo-` classes, injected as a `<style>` element, with
  themes as `--replyo-*` variables.
- **Decision:** (d). Every rule starts at `.replyo-root` and resets what host CSS commonly
  changes, so element selectors from the host lose to our class selectors. React 19 hoists the
  `<style href precedence>` into `<head>` once, also when rendered on a server. Themes
  (`lightTheme`, `darkTheme`, `autoTheme`) are variables on the kit's own elements; values are
  stripped of `;`, braces and angle brackets, so a theme can't inject CSS. A `nonce` prop serves
  sites with a strict CSP.
- **Why:** zero setup (like RainbowKit), no runtime cost, server rendering without a flash, and
  theming through variables the developer can also set from their own CSS.
- **Trade-off:** a host rule with an ID selector can still win; Shadow DOM would stop that, but
  it breaks server rendering, fonts and the app's own styling hooks. The script-tag bubble uses
  an iframe, where nothing leaks either way (D-047).
- **Say it like this:** "Scoped classes plus CSS variables in a hoisted style tag: no CSS
  import, no runtime, safe under the host's resets, and themeable from outside."

### D-068 · The bubble and the link pages: the kit in Preact, served with a policy per bot
**Phase 3 · Accepted** · *24 Nov 2026, Phase 3 milestone 3. Builds on D-047.*

- **Problem:** The script-tag bubble must load fast on anyone's website, show only on the bot's
  own sites, and never mix with the host page. The link page must work on a phone with no
  website at all. Both should be the same chat as the React kit, not a third copy.
- **Options:** (a) a separate small chat written for the bubble; (b) the React kit with React,
  inside an iframe; (c) the React kit compiled with Preact (about a tenth of React's size),
  served by the api with a security policy per bot.
- **Decision:** (c), in `apps/web-chat`:
  - `bubble.js`, the loader (3.7 KB), first asks `GET /v1/bubble/config` whether this site's
    Origin is on the key's list; if not, it draws nothing. Otherwise it draws a launcher in a
    shadow root (the page's CSS can't reach it) and opens `GET /v1/frame` in an iframe on the
    first click. The page and the iframe talk with `postMessage`, each checking the other's
    origin, in four message shapes (identify, visible, close, reply).
  - The api serves the iframe page with `Content-Security-Policy: frame-ancestors <the bot's
    allowed origins>`, so browsers refuse to show it anywhere else — even when someone puts the
    iframe in by hand. The link page (`/c/<handle>`) gets `frame-ancestors 'none'` and a QR code
    (`/c/<handle>/qr.svg`).
  - Every page has a strict policy: scripts only from Replyo (and Cloudflare Turnstile), styles
    only from Replyo or with that response's nonce, which the kit puts on its `<style>`.
  - The pages are written as plain React and compiled with Preact through aliases, so the same
    components, tests and fixes serve the kit, the bubble and the link page.
  - The api serves these files itself for now (one origin, no CORS for the pages); in Phase 7
    the static files move to a CDN and the api keeps the per-bot pages.
- **Why:** the iframe keeps the host page and the chat apart (T-37), the per-bot header is
  enforced by every browser, and one UI is built and tested once.
- **Trade-off:** an iframe's storage is partitioned per site, so an anonymous visitor's chat
  lives in one browser on one site (D-047). Preact's compatibility layer is one more thing that
  could differ from React; the end-to-end tests run the compiled pages.
- **Say it like this:** "The bubble is a 4 KB loader plus an iframe whose frame-ancestors header
  lists the bot's sites, and the chat inside is our React kit compiled with Preact."

### D-069 · Shipping the kit: semver, trusted publishing and a size budget
**Phase 3 · Accepted** · *24 Nov 2026, milestone 3.*

- **Problem:** A public SDK is a promise (D-052): it must be versioned, built from known code,
  impossible to publish from a stolen laptop token, and small.
- **Options:** (a) publish by hand with an npm token; (b) publish from CI with a stored token;
  (c) publish from CI with npm trusted publishing (OIDC) and provenance.
- **Decision:** (c).
  - Both packages share one version (semver, `CHANGELOG.md` each); a `kit-v<version>` tag runs
    `.github/workflows/release.yml`, which tests the kit, builds it, checks its size and runs
    `scripts/publish-kit.mjs`: pnpm packs each package (turning `workspace:^` into the real
    version), npm publishes the tarball. GitHub proves who is publishing with a short-lived
    token, so no npm token is stored anywhere, and npm adds provenance.
  - CI checks on every pull request that both packages build and pack (`npm publish
    --dry-run`), and that they stay within budget: the loader under 10 KB (4 KB gzipped), the
    bubble's chat and the link page under 25 KB gzipped, `@replyo/client` under 8 KB and
    `@replyo/react` under 12 KB, minified and gzipped.
  - Playwright runs the real thing on every pull request: one process (`test/e2e-stack.ts`)
    starts a fresh database, the api, the worker with the mock AI, two plain pages that embed
    the bubble (one allowed, one not) and the Next.js example shop.
- **Why:** a release can only come from a reviewed, tagged commit that passed its tests, and
  anyone can check where a version came from.
- **Trade-off:** npm only lets a package that exists configure trusted publishing, so the very
  first version is published once by hand (with 2FA); every later one comes from CI.
- **Say it like this:** "The SDK ships from CI with npm trusted publishing and provenance —
  no stored tokens — and CI enforces a bundle-size budget and runs Playwright on every PR."

---

## Phase 4 — the builder dashboard (track C: D-070 – D-079)

### D-070 · Sign-in with Better Auth; roles and invitations in our own tables
**Phase 4 · Accepted** · *24 Nov 2026, milestone 1. Settles D-019's re-check.*

- **Problem:** Owners, admins and agents need to sign in, and each can belong to several
  accounts with a different role in each. D-019 picked Better Auth and asked us to re-check it
  when the dashboard started.
- **Options:**
  - (a) Better Auth for everything, including its organisation plugin (accounts, members,
    invitations, roles);
  - (b) Better Auth for *who you are* (users, passwords, sessions, reset tokens), and our own
    tables for *what you may do* (memberships, invitations, the audit log);
  - (c) hand-rolled sessions with scrypt or argon2id, the fallback D-019 named.
- **Decision:** (b).
  - The re-check passed: Better Auth 1.7 is mature, keeps its data in our Postgres, hashes with
    scrypt, stores reset tokens only as hashes (`storeIdentifier: 'hashed'`), and has no
    telemetry unless switched on.
  - Its four tables are global (`auth_users`, `auth_sessions`, `auth_accounts`,
    `auth_verifications`), in our own SQL migration with snake_case names; Better Auth is told
    the mapping. IDs are UUIDv7 (D-027).
  - `memberships`, `invitations` and `audit_logs` are tenant tables behind Row-Level Security,
    like everything an account owns. The organisation plugin was ruled out because its member
    table would sit outside RLS.
  - Two narrow lookups cross accounts, like the webhook lookups: `user_accounts(user)` for the
    account switcher, and `resolve_invitation(hash of the link's secret)`.
  - The session row carries the account it works in (`active_tenant_id`, EC-I11). It is only a
    pointer: every request reads the role again, inside that account's RLS scope, so removing
    someone or changing their role works on their very next request.
  - Accounts are created by invitation (Phase 6 brings open sign-up). A command-line `invite`
    makes the first owner. An invitation is bound to its email address: a new person sets a
    password for exactly that address, and someone with a login must be signed in as it
    (EC-I10).
- **Why:** sign-in is easy to get subtly wrong, so a maintained library does it; but who may see
  which account is the heart of tenant isolation (D-009), so it stays where RLS and our tests
  already guard everything else.
- **Trade-off:** two places to look — the library's tables and ours — and an extra query per
  request to read the role. Session tokens sit in the database as Better Auth stores them (the
  cookie carries a signed copy).
- **Say it like this:** "Authentication came from a library; authorization stayed in our own
  tables behind row-level security, so the same isolation guarantees cover who can see what."

### D-071 · Better Auth as a library, not a router
**Phase 4 · Accepted** · *24 Nov 2026, milestone 1.*

- **Problem:** Better Auth usually mounts its own HTTP handler with about 30 endpoints (sign-up,
  social sign-in, account linking, email change, session updates…). We need six of them, and
  every route must pass the same checks: Origin, CSRF token, rate limits, generic errors.
- **Options:** (a) mount its handler and disable what we don't use; (b) mount nothing and call
  its functions (`auth.api.*`) from routes of our own.
- **Decision:** (b). Our routes — sign-in, sign-out, forgot and reset password, change password,
  invitations — call Better Auth server-side and pass its cookies on. The library sits behind a
  small interface in `packages/auth`, so the rest of the code never sees its types.
  - **CSRF (T-11):** cookies are `HttpOnly` and `SameSite=Lax`; every state-changing request
    must come from the dashboard's origin (and not be `Sec-Fetch-Site: cross-site`), and a
    signed-in one must also carry a token tied to its session (`HMAC(AUTH_SECRET, session ID)`)
    in a header a cross-site form can't set.
  - **Rate limits (EC-I08):** in Redis, keyed by hashes (never a raw email or IP): per IP, per
    user, and per email address for sign-in, where the fifth failure in an hour locks the address
    for 1 minute, then 2, 4 … up to an hour. Each attempt is counted *before* its password is
    checked (an atomic counter), so a burst sent in parallel gets no extra guesses; guessing the
    current password on "change password" counts the same way. Reset emails: three an hour per
    address. Behind a proxy, `TRUSTED_PROXY_HOPS` says which `X-Forwarded-For` entry is the
    client's.
  - **Sessions:** 24 hours idle, refreshed hourly; 14 days at most, however active.
  - **Leaks:** the session token Better Auth returns for bearer clients never leaves the server;
    request bodies are parsed only after the checks pass, and never logged.
- **Why:** the smallest surface: nothing reachable that we haven't read, and one place where
  every request is checked.
- **Trade-off:** we write thin routes the library would have given us, and follow its function
  API across upgrades.
- **Say it like this:** "We used the auth library's functions, not its router, so our API
  surface stayed six routes that all pass the same CSRF, origin and rate-limit checks."

### D-072 · The dashboard and its API share one origin
**Phase 4 · Accepted** · *24 Nov 2026, milestone 2.*

- **Problem:** The dashboard is static files (a CDN in production) and the API is a separate
  service. If the browser calls the API on another origin, the sign-in cookie crosses origins:
  CORS with credentials, `SameSite` subtleties, and a CSRF story that depends on both.
- **Options:** (a) the API on its own origin with CORS and credentials; (b) one origin: the
  dashboard's server passes `/api` and `/socket.io` on to the api.
- **Decision:** (b). Locally Vite's dev server proxies them; in Docker, nginx does
  (`apps/dashboard/nginx.conf`, resolving the api per request so it can start first); in
  production the CDN routes those paths to the api (Phase 7). Telegram and WhatsApp webhooks
  still go to the api's own address (`APP_BASE_URL`).
- **Why:** the cookie stays first-party and `HttpOnly`; no CORS rules to get wrong; the CSP can
  say `connect-src 'self'`; the Origin check has one origin to compare with.
- **Trade-off:** the dashboard's server must know where the api is, and long-lived WebSockets
  pass through one more hop.
- **Say it like this:** "The dashboard and its API share an origin through a reverse proxy, so
  the session cookie never has to cross sites."

### D-073 · Live updates come from the job queues' own events
**Phase 4 · Accepted** · *24 Nov 2026, milestone 1. Changes how D-020's events reach Socket.IO.*

- **Problem:** The browser should hear when a source is read or a message arrives, and those
  happen in the worker. D-020 planned a Socket.IO emitter inside the worker. But the worker's
  job handlers belong to all three tracks, and adding socket code there touches everyone's files.
- **Options:** (a) emit from inside each job handler; (b) let the api listen to BullMQ's own
  event stream (`QueueEvents`: a job became active, completed or failed) and turn those into
  hints.
- **Decision:** (b). Each api instance reads the stream and tells only its own sockets
  (`io.local`), so nobody gets a hint twice. Changes the api makes itself (content added, a bot
  updated) go through Socket.IO's Redis adapter to every instance. Events carry IDs only; the
  browser refetches through REST, which stays the truth (D-020).
  - The WebSocket handshake carries the session cookie, must come from the dashboard's origin
    (EC-I07), and the server picks the rooms: the session's account, the user, the session
    (EC-I06). Signing out, switching account and removal from the team close the socket at once
    (EC-G10); an open socket re-checks its session every 5 minutes.
- **Why:** the worker needs no socket code at all, and every queue — today's and the other
  tracks' — can be relayed without touching its handler.
- **Trade-off:** one Redis read per relayed job (to find its account), and only events that
  pass through a queue can be relayed from the worker.
- **Say it like this:** "The job queue already announces every job's progress, so the API turns
  those announcements into socket hints and the workers never learn about WebSockets."

### D-074 · Deleting a bot keeps its conversations until retention ends
**Phase 4 · Accepted** · *24 Nov 2026, milestone 1. EC-Q06.*

- **Problem:** People may be chatting with a bot when its owner deletes it. Their conversations
  are the business's records (and the customers'), with their own retention period.
- **Options:** (a) delete everything at once; (b) a `deleted_at` mark: the bot is paused and
  hidden, its channels disconnected and its content removed, while its conversations stay until
  retention ends.
- **Decision:** (b). Deleting is for owners only, since it cuts off live chats. Its Telegram
  webhook is removed (best effort, after the database says "disconnected"), its tokens wiped,
  its content, gap list and words (description, instructions, greeting, contact) deleted. The
  nightly purge (milestone 3) removes its channels once its last conversation is gone.
  - **Handles are never reused.** A handle is in every link a bot has sent: its privacy page
    and, later, its shareable link. If another account could take a deleted or renamed bot's
    handle, old links would show that account's notice and contact. So the deleted bot's row
    stays for good, hidden, keeping its handle; and once people may have a bot's link, its
    handle can't change (found in the review of 25 Nov; when exactly, D-119).
- **Why:** deleting a bot shouldn't silently delete customers' history ahead of the retention
  the business promised them.
- **Trade-off:** a deleted bot's row lingers, hidden, until its last conversation expires.
- **Say it like this:** "Deleting a bot stops it at once, but its conversations follow the same
  retention rules as everything else."

### D-075 · Every "delete my data" becomes one request, and one job deletes
**Phase 4 · Accepted** · *25 Nov 2026, milestone 3. Builds on D-018.*

- **Problem:** A person can ask in three places — Telegram's `/delete_my_data`, a WhatsApp
  message, or the business on their behalf in the dashboard — and the deleting must reach every
  table that holds their data, including tables the other tracks are adding right now.
- **Options:** (a) delete on the spot, inside the chat's own processing; (b) save a request,
  then let one job do the deleting for every way of asking.
- **Decision:** (b).
  - **Asking:** code, not the AI, handles it (D-016). On Telegram: "Delete everything" /
    "Cancel" buttons sharing one random nonce that works once, for 30 minutes, and only for the
    person it was sent to (EC-N34). On WhatsApp, with no buttons: reply DELETE EVERYTHING within
    30 minutes. Each says it can't be undone; "yes" gets one last message — "this is our last
    message about it" — sent even after an opt-out, since it answers their own request.
  - **Recording:** `erasure_requests` keeps only keyed hashes (HMAC with the pepper) of the
    person's app ID and verified phone, plus counts afterwards (D-018).
  - **Deleting:** the job deletes the contact, and `ON DELETE CASCADE` takes their
    conversations, messages and buttons — and every other track's table that links to a contact
    or conversation (contract 5; a test fails if a foreign key there neither cascades nor
    clears). Their raw webhook events go too: those where they are the sender or the chat, never
    just any event containing their number, and only once processed (an unprocessed WhatsApp
    batch may hold others' messages; the 14-day purge takes it). Another
    contact of the account with the same *verified* phone or email is the same person and goes
    too, and the last message says so (EC-O03). The opt-out list keeps its hash, so a returning
    person who had said STOP stays opted out (EC-J05).
  - **Running:** requests are saved first; a sweep every 30 seconds turns due ones into jobs
    (so a lost job can't lose a request, D-003), and the dashboard's are queued at once. A job
    waits while the last message is still on its way, then deletes, then writes "erased" to the
    audit log.
- **Why:** one path to get right and test, whoever asks; the database's own cascade rules mean
  a table added by another track is covered without changing this code.
- **Trade-off:** deletion happens seconds to a minute after the request rather than instantly;
  the promise to people is "within minutes, at most 72 hours".
- **Say it like this:** "Every erasure request becomes one row and one idempotent job; cascading
  foreign keys make sure tables added later are erased too, and only keyed hashes remain."

### D-076 · The retention purge runs inside each account's own scope
**Phase 4 · Accepted** · *25 Nov 2026, milestone 3.*

- **Problem:** Every night, data past its retention period must go, for every account. The plan
  gave this job the maintenance role (`replyo_ops`), which sees every account.
- **Options:** (a) one big delete as the maintenance role; (b) a narrow database function lists
  the accounts (IDs only), and the purge runs as the app role inside each account's RLS scope.
- **Decision:** (b), like the reconciler's lookups. Per account, in batches of 500: conversations
  quiet for longer than the account's retention (3, 6, 12 or 24 months; 6 at most for bots with
  health topics), contacts with no conversation left, raw webhook events after 14 days, used or
  expired buttons after a day, AI cost records after 12 months, old gap-list questions, and a
  deleted bot's channels once its last conversation has gone (its row stays, D-074). Contacts
  follow their bot's rule, so health topics cap them at 6 months too. Then expired sessions and
  one-time tokens. It runs at 03:30 India time.
- **Why:** the purge can't touch another account even by mistake, and the worker needs no
  second, more powerful database connection.
- **Trade-off:** one transaction per batch per account, slower than one sweeping statement.
- **Say it like this:** "Even housekeeping runs inside each tenant's row-level security scope;
  only the list of tenants comes through a narrow function."

### D-077 · Every bot gets its own privacy notice, written from what it does
**Phase 4 · Accepted** · *25 Nov 2026, milestone 3. EC-J14.*

- **Problem:** Telegram requires a privacy policy for every bot, and DPDP requires a notice.
  Until now every bot linked to one global `PRIVACY_POLICY_URL`.
- **Options:** (a) one generic page; (b) the owner writes their own; (c) a page per bot,
  generated from its real settings, at `PRIVACY_POLICY_URL/<handle>`.
- **Decision:** (c). The dashboard serves it at `/privacy/<handle>`, public and without sign-in,
  from a public API route that finds the bot through the same narrow handle lookup as the
  shareable link. It says who the business is, that AI answers (and whether a person can take
  over), what is collected and why, that messages pass through an AI provider that may be
  abroad and doesn't train on them, how long chats are kept, and how to stop or delete
  everything. The first-contact notice, `/privacy` and the Telegram bot's description all link
  to it; the builder shows the link to paste into @BotFather.
- **Why:** a notice that matches what the bot really does, with no legal homework for the owner.
- **Trade-off:** the text is ours, not a lawyer's (SECURITY.md §7 says so); owners can't yet
  write their own.
- **Say it like this:** "Each bot's privacy notice is generated from its actual configuration,
  so it can't drift from what the bot does."

### D-080 · Tool calling: the model proposes, code runs it — a loop on top of the reply form
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 1. Builds on D-015 and D-049.*

- **Problem:** Customer-care bots must look things up (orders, hours, products) and act (raise a
  ticket, hand over). The answer step only filled in a fixed reply form (D-049). How does the
  model use tools without becoming the one who decides?
- **Options:** (a) let the model write a "command" in its reply text and parse it; (b) the
  provider's function calling, looped: the model asks, we run, it answers; (c) decide every
  tool call in code before the model (keyword rules), and only let the model write words.
- **Decision:** (b), kept on a short leash, in `core/ai/answer.ts`:
  - the model either fills in the reply form or asks for tools; Replyo runs them and hands the
    results back as JSON. At most **3 rounds** with tools; the 4th call must answer
    (`tool_choice: none`). The whole answer step has **20 s**; each tool **5 s**;
  - arguments are checked with **zod** (non-strict tool schemas, so optional arguments work and
    other OpenAI-compatible providers accept them). An invalid call goes back to the model
    with the reason **once**; a second one ends in the polite fallback (EC-D10);
  - **side effects are decisions, not actions**: `handoff_to_human` only records that a person
    is needed; the turn switches the chat over at the last moment, under its lease, so a human
    takeover still wins the race (D-017). A tool that must act at once (a ticket) is
    idempotent, so a discarded draft and a retried turn give the same ticket;
  - every call is recorded in `tool_calls` (tool, outcome, time taken) — **never the
    arguments or the result**. Rate limits count from that record (order lookups: 5 an hour);
  - tools come with **skills** (D-050): handoff → `handoff_to_human`, tickets →
    `create_support_ticket`, orders → the order and product tools; `get_store_hours` goes to any
    bot whose owner set opening hours. A bot without tools works exactly as in Phase 2, and
    `composeAnswer` keeps its signature (tools arrive through its dependencies).
- **Why:** function calling is what the models are trained for, and the loop is easy to bound.
  Keeping decisions (handoff, identity prompts) in code keeps them testable and unarguable;
  bounding rounds, time and retries keeps cost and latency predictable.
- **Trade-off:** each tool round is one more model call (cost and a second or two). Non-strict
  schemas mean the occasional malformed call — which the second-chance rule absorbs.
- **Say it like this:** "The model proposes tool calls; code validates them, runs them with
  server-side identity, bounds the loop, and turns side effects into decisions it applies at the
  last moment."

### D-081 · The plugin interface v1: its own tiny package, the same one built-in tools use
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 1. Implements D-048.*

- **Problem:** D-048 promised plugins instead of forks. A plugin interface is a promise to
  other people's code: what is in it, how small can it be, and how do we stop a plugin from
  reaching what it shouldn't?
- **Options:** (a) plugins import the core and get everything it has (the database, the
  queues); (b) a separate, tiny package with only the interface, and a narrow context object;
  (c) plugins as separate services called over HTTP.
- **Decision:** (b):
  - **`@replyo/plugin-api`** holds the whole interface: `definePlugin`, `defineTool`, the
    context type and `PLUGIN_API_VERSION = 1`. A plugin is a name and some tools; a tool is a
    name, a description for the AI, a **zod** input schema, the skills that switch it on, and
    `run(input, context)`;
  - plugins live in **`plugins/`**, listed in `plugins/index.ts` (one import and one line per
    plugin). The worker and the command line load that list at start; a plugin written for
    another version, a taken or badly formed name, or an input that isn't an object **stops the
    worker at start**, not in a customer's chat;
  - a plugin's `run` gets a **frozen context with only** the account ID, the bot, the chat's
    channel and language and an abort signal for the 5 s limit — no database, no effects,
    nothing the AI chose about *who*. The **verified customer** (D-015) is added only for tools
    that declare `needsCustomer`: a tool gets no personal data it didn't ask for;
  - Replyo's own tools implement the same interface, plus two powers plugins don't get: the
    database and a say in what the turn does next;
  - the sample plugin, `plugins/delivery-pincode`, answers "do you deliver to 560001?" and
    touches no core file.
- **Why:** a small interface is a promise we can keep; the frozen context makes "the core
  enforces identity for every tool" true by construction; loading at start fails fast.
- **Trade-off:** plugins run in the worker's process: a plugin can still do anything Node can
  (it's code the operator chose to install). Adding one means editing the list and redeploying,
  not uploading it at runtime.
- **Say it like this:** "Plugins get a versioned, minimal interface and a frozen context with
  only the verified customer — the same interface our own tools use, minus the database."

### D-082 · Proving who you are is code's job: fixed messages and Telegram's own button
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 2. Implements D-036 and TRACKS contract 1.*

- **Problem:** Before an order lookup, the customer must prove who they are. If the AI writes
  that request, it may ask them to *type* their phone number — which proves nothing — or word
  it differently every time, in a moment that matters for privacy.
- **Options:** (a) let the AI phrase it, guided by the prompt; (b) the order tool reports
  "identity needed", and code sends a fixed, translated message: on Telegram with the
  "Share my phone number" button, on the web "please log in, or continue on WhatsApp".
- **Decision:** (b):
  - order tools match only `verifiedIdentityOf(contact)`; with nothing verified they return
    `identity_needed` and set `effects.identityNeeded`, and the turn replaces the AI's words
    with the fixed text (`texts.sharePhoneAsk`, `texts.loginForOrders`);
  - on Telegram a contact card counts only when its `user_id` is the sender's own; a forwarded
    or someone else's card gets "that isn't your own number" and the button again; a typed
    number never counts; the phone is kept with a keyed hash and asked for again after
    **90 days**; the button goes away with the next reply;
  - after the tap, the AI turn runs on the card, so the person's original question ("where's my
    order?") is answered at once: one tap, then the order.
- **Why:** identity is a security boundary, so it belongs to code, like D-049's decisions; the
  same words every time are also easier to trust.
- **Trade-off:** the fixed text can't adapt to a mixed question ("hours, and my order?"); the
  person asks the other half again.
- **Say it like this:** "The AI never asks for proof of identity in its own words: a tool says
  'identity needed', and code sends a fixed message with the platform's verified-phone button."

### D-083 · Imported orders keep the customer only as keyed hashes
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 2. Builds on D-013 and D-018.*

- **Problem:** An order CSV holds every customer's phone number and email. Replyo needs them
  only to answer one question: does this order belong to the person chatting?
- **Options:** (a) store them as they are; (b) store them encrypted; (c) store only a keyed
  hash (HMAC-SHA256 with `IDENTITY_HASH_PEPPER`), and hash the verified customer's phone the
  same way at lookup.
- **Decision:** (c). `imported_orders` has `phone_hash` and `email_hash`, never the values; the
  CSV source looks orders up by hash; nothing in the tools ever shows a phone, an email or an
  address. Orders stay in their own table and are never embedded (D-013, EC-E17).
- **Why:** equality is all we need, and a hash answers it. A leaked dump of the table, without
  the pepper, doesn't reveal who ordered what.
- **Trade-off:** the pepper can't be rotated without re-importing the CSV, and the owner can't
  read the phone numbers back from Replyo — they have their own copy.
- **Say it like this:** "We store a keyed hash of each order's phone and email: enough to match
  the verified customer, useless in a leaked dump."

### D-084 · Products are a catalog searched by a tool, not pieces of content
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 2. Changes ARCHITECTURE §7's plan.*

- **Problem:** The plan put each product in two places: a row in `products` *and* a searchable
  piece of content. Products belong to the account, pieces to one bot; and two copies of a price
  can disagree after an upload.
- **Options:** (a) rows plus a piece per product, as planned; (b) rows only, searched by the
  `search_products` tool with keywords and near spellings (pg_trgm), prices in paise.
- **Decision:** (b). A products CSV replaces the account's catalog in one transaction
  (duplicate SKUs reported, "₹1,299.00" read as 129,900 paise). `search_products` is offered to
  bots with the orders skill once a catalog exists, and the prompt says prices and stock come
  only from it.
- **Why:** one source of truth for prices (D-013); shared by every customer-care bot of the
  account; nothing to re-embed when stock changes.
- **Trade-off:** a bot without the tool (a Q&A bot) can't quote the catalog — that is content it
  would need as a file of its own.
- **Say it like this:** "Prices live in rows and are read by a tool, never retrieved as text, so
  the bot can't quote yesterday's price."

### D-085 · "Your own API": signed requests, nothing trusted from the answer
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 2. Implements D-048's connector.*

- **Problem:** A business with its own system wants Replyo to read its orders. Replyo must call
  a URL the business chose — an SSRF door — and trust an answer it can't check.
- **Decision:** a small, documented protocol:
  - two endpoints: `GET <base>/orders/<number>` (`{"order": …}` or 404) and
    `GET <base>/orders?phone=…&email=…&customer_id=…&since=…` (`{"orders": [...]}`);
  - every request carries `x-replyo-timestamp` and `x-replyo-signature: v1=<hex>`, an
    HMAC-SHA256 with a per-account secret over `v1:<timestamp>:<METHOD>:<path?query>:<sha256 of
    the body>`; the business refuses timestamps more than 5 minutes off. The secret is made by
    Replyo, shown once, stored envelope-encrypted and bound to its row (D-044);
  - HTTPS only, through the SSRF-safe fetcher, no redirects followed, 5 s, 256 KB, and the answer
    checked with zod;
  - **whatever comes back, the core checks it**: the number must be the one asked for, and the
    order must belong to the verified customer — for every source, Shopify included (whose
    search returns *everything* when it doesn't know a filter).
- **Why:** signing lets the business know it's Replyo; the checks mean a bug or a lie in their
  API can't show one customer another's order (T-38). The sample store in mock-channels is the
  reference implementation of the receiving side.
- **Trade-off:** businesses must implement the signature check (a dozen lines); calls are live,
  so their API's uptime is the tool's uptime. And "belongs to the customer" means any phone or
  email on the order — the buyer's, or the delivery address's: someone a gift is shipped to can
  see that order's status, as a courier's tracking page would show them.
- **Say it like this:** "We sign every call to a business's API, call it like an untrusted
  website, and re-check every answer ourselves — the number and the customer."

### D-086 · Handoff triggers are decided by code, from what happened
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 3. Builds on D-017 and D-049.*

- **Problem:** A customer-care bot must hand a chat to a person at the right moments: when
  they ask, when the AI can't help, when they're upset, when something is broken. Left to the
  model alone, that is a judgement call made differently every time.
- **Options:** (a) the model's `needs_human` only; (b) code-decided triggers from signals,
  with the model's judgement as one of them.
- **Decision:** (b), for bots with the handoff skill only (others share the owner's contact):
  - **the person asks** — `/human`, the button, or the understand step's `wants_human`;
  - **the AI decides** — `handoff_to_human` (its reason kept, masked) or `needs_human`;
  - **angry** — the understand step's new `angry` flag hands over before any answer is written;
  - **unsure twice in a row** — the reply carries `not_sure`, and the next unsure one hands over
    (the first one offers a person, as before);
  - **the same question three times** — compared by shared words; the third goes to a person
    without another AI call;
  - **a tool keeps failing** — two errors or timeouts in the chat within 30 minutes;
  - **the budget is used up** — a person instead of an apology, with no AI call.

  Every handoff is recorded (`handoffs`: reason, note, summary, claimed, alerted, ended; one
  open per chat). The handover message knows the business hours: "connecting you" while open,
  "a person will reply here tomorrow at 10:00" while closed. A short AI summary is written for
  the agent within a minute (counted against the daily budget; skipped when it's used up).
- **Why:** the triggers are cheap facts (a flag, a count, a comparison) rather than another
  model call, so they're testable and can't be argued away by a customer.
- **Trade-off:** word overlap misses a question rephrased three ways; the unsure rule waits for
  a second miss. Both are tuned on real chats later.
- **Say it like this:** "The model is one signal among several; code turns signals —
  anger, repeats, failures, budget — into a handoff, with a message that knows business hours."

### D-087 · Leads: asked once, under a consent line written by code, with details the AI never touches
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 3. Implements T-45 and SECURITY.md §7.6.*

- **Problem:** A lead-capture bot collects names and phone numbers — personal data under DPDP.
  The person must know what happens to it, agree, and not be pestered; and a model passing
  phone numbers around can mistype or invent one.
- **Options:** (a) the AI asks and passes the details to a tool; (b) the AI only signals
  intent ("ask", "save", "declined"); code adds a fixed consent line and reads the details from
  the person's own messages.
- **Decision:** (b):
  - `capture_lead("ask")` makes the turn append the **consent line** — fixed, translated,
    versioned (`LEAD_CONSENT_VERSION`): the details go only to that business, to contact them
    about this; reply "no" if you'd rather not. On Telegram the share-phone button comes with
    it. The ask is recorded **in the same transaction as the message that carries the line**
    (one row per chat, so a second ask is refused): a turn that ends any other way — a
    handoff, an error — records no ask;
  - `capture_lead("save")` works only once that message was sent, and after the person has
    written since; a name is kept only if they wrote it themselves;
    Replyo reads the last valid phone and email from their own messages (or the number
    WhatsApp or Telegram verified), checks them, and saves the lead with the consent version and
    time. Nothing personal is stored before that; a "no" is final;
  - leads are deleted with the customer's other data (erasure), exported as a CSV that can't
    run formulas, and the owner is emailed.
- **Why:** consent is provable (the exact text version, the time), asking once is a database
  fact, and the AI can't invent a number it never handles.
- **Trade-off:** the consent line is the same for every business (adjustable per version, not
  per bot), and a person who gives their number before the line is shown is asked to confirm.
- **Say it like this:** "The model decides when to ask; code shows a versioned consent line,
  takes the details from the customer's own words, and saves only after they answer."

### D-088 · Owner emails go through an outbox, sent by a minute job over SMTP
**Phase 5 · Accepted** · *24 Nov 2026, track B milestone 3. Same pattern as D-003 and §4.4.*

- **Problem:** The owner must hear about a new lead and a handoff nobody answered for 15
  minutes. Sending mail inside a chat's transaction would make the chat wait on a mail server,
  and a crash could lose the email or send it twice.
- **Options:** (a) send at once from the AI turn; (b) save a `notifications` row in the same
  transaction, and let a job send it; (c) a third-party notifications service.
- **Decision:** (b): one row per subject (a lead, a handoff), written in the transaction that
  creates it. A `skills-housekeeping` job runs every minute in the worker: it finds work across
  accounts through one narrow database function (`skills_work`, IDs only, like the reconciler),
  then handles each piece inside its own account — summaries, the 15-minute check (counting
  opening hours only), and sending. Emails are written at send time from their subject (no
  copy of personal data in the outbox), go out over SMTP with nodemailer (Mailpit locally),
  are retried 5 times with a growing pause, and never carry a header with a line break. A
  sender takes a 2-minute lease on each email first, so overlapping runs never send it twice. Alerts go to a per-bot
  `alert_email` until Phase 4 brings users.
- **Why:** chats never wait for email; nothing is lost, and nothing is sent twice in normal
  operation; one job, one pattern for every owner alert to come.
- **Trade-off:** up to a minute's delay; a crash between sending and recording can send one
  email twice (at-least-once, D-006).
- **Say it like this:** "Owner emails use the outbox pattern — written in the same transaction
  as the lead, sent by a minute job — so chats never wait on SMTP and nothing is lost."

### D-100 · The builder's test chat is the kit, on a session the dashboard starts
**Phase 4 · Accepted** · *25 Nov 2026, the joined work after merging tracks A and C.*

- **Problem:** Owners should try a bot before anyone else can reach it, in the same chat people
  will use. But a draft bot doesn't answer, and the web chat may still be off.
- **Options:** (a) a separate "preview" endpoint that calls the AI directly; (b) the link page in
  a frame, after going live; (c) the kit's own `<ChatPanel />` on a real web session that the
  dashboard's API starts for the signed-in person, answered by the normal pipeline.
- **Decision:** (c). `POST /api/bots/:id/test-chat` starts a session for a `test:<user id>`
  contact, pinned to the dashboard's origin; the kit gained a `getSession` option to use a
  session an app's own server started. The AI turn, delivery and the chat API answer `test:`
  contacts while the bot is a draft or its web chat is off; nothing else changes for them.
  "Start over" deletes the test contact, and its chat with it.
- **Why:** the test is the real thing — same pipeline, same content, same kit — and the
  dashboard is built on the SDK it sells, so the SDK gets used every day.
- **Trade-off:** test answers cost AI money and show up in conversations and costs (marked as
  "(test)"), which is honest about what they are.
- **Say it like this:** "We dogfood our own SDK: the dashboard's test chat is the React kit on a
  server-started session, through the same pipeline as production."

### D-101 · The dashboard reaches the chat API on its own origin
**Phase 4 · Accepted** · *25 Nov 2026.*

- **Problem:** The test chat calls the chat API, but the dashboard's content policy only allows
  `connect-src 'self'`, and the API lives on another origin (`localhost:3000` here, a separate
  host in production).
- **Options:** (a) widen the policy to the API's origin per deployment; (b) pass `/v1/` through
  the dashboard's proxy, like `/api` and the WebSocket already are (D-072).
- **Decision:** (b). nginx (and Vite in development) forwards `/v1/` to the api, with live
  replies unbuffered; the QR code comes inline from the API as SVG, shown as a `data:` image.
  The link, the script tag and the React snippet still point at the public API address.
- **Why:** the policy stays `'self'`, and the dashboard needs no per-deployment configuration.
- **Trade-off:** test chats reach the API through one proxy hop, so their per-IP limits count
  the proxy, not the person: fine for a team, and Phase 7 puts everything behind one load
  balancer anyway.
- **Say it like this:** "We kept a strict CSP by proxying the SDK's API through the dashboard's
  own origin instead of allow-listing another host."

### D-102 · The install check reads the page, through the SSRF-safe fetcher
**Phase 4 · Accepted** · *25 Nov 2026.*

- **Problem:** "Is my script tag installed?" The bubble's sessions start inside Replyo's own
  frame, so they can't tell which website the bubble is on.
- **Options:** (a) record the embedding page from the frame's referrer; (b) fetch the page the
  owner names and look for the tag.
- **Decision:** (b). `POST /api/bots/:id/web/check` fetches the page through the same
  SSRF-safe fetcher as website content (public addresses only, 2 MB, 8 s), finds the
  `/v1/bubble.js` tag and its key, and answers: installed, not allowed yet, another key,
  missing, or unreachable. 10 checks a minute per person.
- **Why:** an explicit, explainable check that never trusts the browser, and no tracking.
- **Trade-off:** a tag added later by a tag manager can't be seen; the result says so.
- **Say it like this:** "The install check re-uses our SSRF-hardened fetcher, so a feature that
  fetches user-supplied URLs can't be turned against the internal network."

### D-103 · The team inbox works on handoffs: claim, reply, hand back, resolve
**Phase 5 · Accepted** · *25 Nov 2026, the joined work after merging tracks B and C.*

- **Problem:** Track B's engine hands chats to a person (a `handoffs` row, the chat in `human`
  mode); the team needs somewhere to pick them up, without two people answering one customer.
- **Options:** (a) a shared list everyone answers from; (b) assignment only by an admin;
  (c) claims on the open handoff — anyone takes a waiting chat, owners and admins give one to
  someone.
- **Decision:** (c). `handoffs.claimed_by` says who has it; a claim locks the chat, so of two
  people claiming at once exactly one wins and the other is told who has it. Replying claims a
  waiting chat, and replying to a chat the AI is having takes it over (a `taken_over` handoff;
  an AI message written meanwhile is never sent, D-017). "Back to the AI" ends the handoff;
  "Resolve" also marks the chat done, and the customer's next message opens it again, answered
  by the AI. Team notes live in `conversation_notes`, deleted with the chat (contract 5).
- **Why:** one owner per chat at a time, with no extra workflow to learn.
- **Trade-off:** no queues, skills-based routing or SLAs yet — a small team doesn't need them.
- **Say it like this:** "Handoffs are claimed under a row lock, so two agents can never both
  own a conversation."

### D-104 · Who may be written to is decided in code, before anything is queued
**Phase 5 · Accepted** · *25 Nov 2026.*

- **Problem:** An agent's reply must follow each app's rules: WhatsApp allows free-form
  messages only within 24 hours of the customer's last one, nobody should be written to after
  blocking the bot, and a switched-off channel sends nothing.
- **Options:** (a) let the send job fail and show the error; (b) check before queuing, and show
  the same rule in the composer.
- **Decision:** (b). One function (`replyRule`) answers "may we write now, and if not, why"; the
  API refuses a reply with `409` and that reason, and the composer shows it before anyone types.
  A customer who sent STOP still gets a person's reply to their own question (STOP turns off
  automated replies). Browser notifications say only "A customer is waiting": no names or
  messages on a locked screen. Leads (personal data given for a stated purpose) are for owners
  and admins only, and their CSV defuses formulas (T-86).
- **Why:** the agent learns the rule before writing, not after the message bounces.
- **Trade-off:** WhatsApp templates (the only way to write after 24 hours) aren't supported yet.
- **Say it like this:** "Channel policy is enforced server-side before enqueueing, and the UI
  renders the same rule, so the composer never lets you write a message that can't be sent."

### D-105 · Customers' photos and files stay with the app until someone opens them
**Phase 5 · Accepted** · *25 Nov 2026.*

- **Problem:** The team needs to see what customers send — a photo of a broken item, a bill —
  but storing everyone's files means more personal data to keep safe, retain and erase.
- **Options:** (a) download every file when it arrives, into the `blobs` table (S3 in Phase 7);
  (b) keep the app's own reference (Telegram's `file_id`, WhatsApp's media ID) and fetch the
  file through our API when someone opens it.
- **Decision:** (b). Messages keep `payload.media` (reference, type, name, size); the inbox asks
  `GET /api/messages/:id/media`, which fetches with the channel's own token, up to 20 MB
  (Telegram's bot limit), and stores nothing. Only JPEG, PNG, WebP and GIF whose bytes really
  start like one are shown as pictures; everything else — SVG and anything claiming to be an
  image but isn't — is a download, sent with `nosniff` and a sandboxing content policy.
  WhatsApp downloads go only to Meta's file host with our token.
- **Why:** nothing extra to retain or erase, and no file can run as a page in the dashboard.
- **Trade-off:** a file the app has dropped (WhatsApp keeps them for about 30 days) can't be
  opened later; the inbox says so.
- **Say it like this:** "We store references, not customers' files: media is fetched on demand
  with the channel's credentials and served with strict headers, so we hold less personal data."

### D-106 · Open sign-up: confirm the email first, never say who has an account
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 1.*

- **Problem:** Until now accounts were by invitation. Anyone should be able to start, without
  letting strangers learn who uses Replyo or fill the database with bots.
- **Options:** (a) sign up and sign in at once; (b) confirm the address by email before the
  first sign-in, with one answer for new and taken addresses; plus (c) a CAPTCHA on every
  sign-up, or (d) a bot check only for an address that signs up a lot.
- **Decision:** (b) and (d). Sign-up goes through our own route to Better Auth (D-071):
  `requireEmailVerification`, a confirmation link valid for 24 hours, and a taken address gets
  the same `202` while its owner is emailed "you already have an account". Signing in before
  confirming gets the generic "invalid email or password", and a fresh link is sent. From an
  address's fourth sign-up in an hour, Cloudflare Turnstile (the web chat's, D-065) is asked
  for; 20 an hour is the hard cap. A signed-in person with no account starts one and becomes
  its owner (three of their own at most), then a checklist leads to a live bot.
- **Why:** no account discovery, no unconfirmed addresses, and no CAPTCHA for real people.
- **Trade-off:** someone who mistypes their address waits for an email that never comes; the
  "send it again" button and the sign-in hint cover it.
- **Say it like this:** "Sign-up never reveals whether an address exists, verifies email before
  the first session, and only challenges traffic that looks automated."

### D-107 · Two-step sign-in is optional and nudged; dangerous actions ask again
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 1b.*

- **Problem:** A password alone is one leak away from someone else's account. And a session
  cookie, once stolen, could do anything its owner can, including the things that can't be
  undone or that keep the thief inside: making themselves an owner, turning protections off.
- **Options:** for the second step, (a) codes by email or text message, (b) an authenticator
  app (TOTP, RFC 6238) with backup codes, (c) passkeys; required for (d) everyone, (e) owners
  and admins, or (f) nobody, with a nudge. For dangerous actions, (g) nothing more than the
  session, (h) a "sudo" window after one confirmation, or (i) confirming on each action.
- **Decision:** (b), (f) and (i). Better Auth's two-factor plugin, behind our own routes like
  the rest of sign-in (D-071), on a global `auth_two_factors` table (migration 0020): the app's
  secret and ten backup codes, both encrypted with a key from `AUTH_SECRET`. It is on only
  after the first code from the app checks out. With it on, the right password gets
  `{ secondStep: true }` and a signed, 10-minute cookie, but no session; the code (or a backup
  code, used up) makes the session. Five wrong codes end that sign-in; ten in a row lock the
  second step for 15 minutes. No codes by email or text, no "trust this device". Owners see a
  reminder until it's on. "Confirm it's you" — the password again, plus a code when two-step
  sign-in is on — guards turning it off, new backup codes and making someone an owner now, and
  deleting the account, exporting everything and changing the plan in the next steps. A wrong
  password there counts toward the same lock-out as sign-in, and codes are limited to ten an
  hour per person. Turning it on or off replaces this browser's session; other sessions stay.
- **Why:** an app's code can't be read by whoever has the inbox, and passkeys are more than a
  demo needs. Required two-step sign-in would put a wall in front of a first-time visitor; a
  nudge gets owners there without one. Asking on each dangerous action leaves no window for a
  thief, and these actions are rare enough that typing the password again costs little.
- **Trade-off:** someone who loses their phone and their backup codes can't sign in until an
  operator turns it off for them (a logged command, step 1c). Rotating `AUTH_SECRET` makes
  every app's secret unreadable, so a rotation needs two-step sign-in set up again. A code can
  be used twice inside its 90 seconds: the password is always asked first, so that alone
  helps no one.
- **Say it like this:** "Two-step sign-in is TOTP with one-time backup codes, nothing by email
  or SMS; the password step never creates a session, and anything that grants ownership or
  removes a protection re-checks the password and the second factor on the spot."

### D-108 · An account ends in two steps: closed at once, deleted after 30 days
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 1c.*

- **Problem:** An owner must be able to take everything out and to leave, for good — without
  a mistake, a stolen session or a bug being able to wipe a business in one click.
- **Options:** delete (a) at once, (b) after a waiting period, (c) after a period the database
  itself enforces. Export as (d) a JSON dump of every column, (e) chosen columns of chosen
  tables, as files people can open, with the uploaded files.
- **Decision:** (c) and (e). Deleting asks for the account's name and "confirm it's you"
  (D-107). The account closes at once — `tenants.closes_at` is set, its bots answer no one
  (the AI turn, the web chat, the link page and API keys all see "paused"), the team can send
  nothing — and every owner is emailed. Any owner can keep it until then. The nightly job then
  disconnects its channels (Telegram is told to stop) and calls `delete_closed_account()`, a
  database function that deletes only an account whose date has passed; every table cascades
  from `tenants`. The app's role still can't delete an account itself (0001). "Export
  everything" is a ZIP streamed a page at a time: JSON Lines per kind of thing, `account.json`
  with the team, the uploaded files as they were, and a README. Only listed columns leave; a
  test fails on any new column or table until someone decides, and secrets never leave.
- **Why:** 30 days turns a mistake into an email and a click. The database's own refusal means
  even our own bugs can't delete early. An allowlist with a test keeps "everything" from
  quietly including tomorrow's secret column.
- **Trade-off:** for 30 days the data stays, though the bots are silent; that is the point,
  and the export is there for anyone who wants a copy first. The ZIP is built while it
  downloads, so a very large account takes as long as its data does; a background job with an
  emailed link would be the next step.
- **Say it like this:** "Deletion is soft for 30 days and then enforced by a SECURITY DEFINER
  function that only deletes accounts past their date; exports are allowlisted, streamed, and
  tested so a new column can't leak by default."

### D-109 · Operators work from the command line, and every use is written down
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 1c.*

- **Problem:** Someone at Replyo must be able to see accounts and their usage, pause an
  abusive one, and help a person locked out of two-step sign-in — without that power becoming
  the easiest way in.
- **Options:** (a) an admin page in the dashboard; (b) commands run by an operator, as the
  operator database role, with a log.
- **Decision:** (b). `pnpm replyo admin:accounts | admin:usage | admin:suspend |
  admin:unsuspend | admin:two-step-off`, as `replyo_ops` (it reads every account through
  explicit policies, D-039). Every command needs `--as <name>`, and changing anything needs a
  `--reason`. Each use, reading too, adds a line to `operator_actions`: global, and append-only
  (the operator role can't change or delete a line; the app's role can't even read it).
  Suspending sets `tenants.status`, stops the bots like closing does, emails the owners with
  the reason and writes "Replyo" into the account's own audit log.
- **Why:** an admin page is one more login to steal and one more set of routes to get wrong;
  a command needs access to the servers, which is already the most guarded thing there is.
- **Trade-off:** no buttons for support work; a resume project needs few, and each one is
  easy to add as a command.
- **Say it like this:** "There is no admin UI: operator actions are CLI commands on a
  separate least-privilege role, each with a required reason, logged append-only and visible
  to the affected account."

### D-110 · Billing follows Razorpay's API, never the browser; test mode only
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 2.*

- **Problem:** Plans have to be paid for in a way a forged request, a fake "payment done"
  screen or a webhook arriving twice (or late, or out of order) can't get wrong — and a demo
  must never take real money.
- **Options:** pay through (a) Razorpay Checkout embedded in the page, trusting its success
  callback once its signature checks out, or (b) Razorpay's hosted subscription page, with the
  account changed only from the server side. For webhooks, (c) apply each event's payload in
  order, or (d) treat every verified delivery as "something changed" and ask Razorpay's API.
- **Decision:** (b) and (d). "Choose a plan" creates a Razorpay subscription and sends the owner
  to its hosted page; Replyo never sees a card, and the page needs no new script in the CSP.
  A webhook is checked first — HMAC-SHA256 of the raw body with the webhook secret, in constant
  time, before anything is parsed — then Razorpay's API is asked for the subscription as it is
  now, and that is applied. Each event ID is remembered (nothing of the payload: it carries the
  payer's email, phone and card digits) and acted on once. "Check again" does the same fetch,
  so a laptop without a public address still works. Plans are registered with Razorpay on their
  first checkout. The config refuses `rzp_live_` keys outright, and a fake Razorpay (the API, a
  hosted page with a test card, signed webhooks) serves local use and every test.
- **Why:** fetching the current state makes order, duplicates and lost deliveries harmless by
  design, rather than by a state machine guessing which event is newer. The hosted page keeps
  card data out of our pages and our scope.
- **Trade-off:** one extra API call per webhook; and the hosted page can't send the owner back
  by itself, so the Billing page says "waiting" and offers "Check again".
- **Say it like this:** "Webhooks are authenticated triggers, not sources of truth: after
  verifying the signature we re-fetch the subscription from Razorpay, dedupe by event ID, and
  never trust the client's success callback."

### D-111 · Three plans limit what is added and the AI; a lapsed account keeps everything
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 2.*

- **Problem:** Plans need limits that mean something, a trial that lets people try properly,
  and a sensible end when nobody pays — without deleting a business's data or cutting off a
  paying customer because a webhook was slow.
- **Options:** limit (a) everything, blocking the dashboard; (b) what is added (bots, people)
  and the AI's replies, leaving what exists alone. When a payment fails: (c) stop at once, or
  (d) carry on while Razorpay retries, then a grace period.
- **Decision:** (b) and (d). A 14-day free trial (10 bots, 500 AI replies, 10 people), Starter
  (₹499: 3, 2,000, 3) and Growth (₹1,499: 10, 10,000, 10) — demo prices. One pure function,
  `limitsNow`, turns an account's billing state and the clock into its limits, and every check
  uses it: a new bot and a new invitation are refused with `402` inside the transaction that
  would add them, and the AI turn skips once the month's replies (UTC) are used. While Razorpay
  retries a payment the plan stands; once it gives up there are 7 days of grace; a cancelled
  plan runs to the end of its paid month. Then the account "lapses": nothing is deleted, the
  team still works the inbox, but the AI is quiet and nothing more can be added until a plan is
  paid for. The demo accounts and anything made before billing are "comp": given Replyo's
  own "Demo" plan (never offered for sale, room to play), never billed. No GST details or tax invoices: a demo takes no real money.
- **Why:** limiting additions and the AI is what costs money; blocking the dashboard would
  punish people for reading their own chats. Grace absorbs bank hiccups without anyone noticing.
- **Trade-off:** a downgrade doesn't remove anything over the new limits; the account simply
  can't add more until it is under them.
- **Say it like this:** "Entitlements are a pure function of billing state and time, enforced
  transactionally at the points that cost money, with dunning grace and no data loss on lapse."

### D-112 · Insights count conversation-days, rolled up nightly with a live today
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 3.*

- **Problem:** Owners want to know whether the bots help: how much the AI handles alone, how
  fast people get answers, what they ask. Numbers like these are easy to get subtly wrong
  (averages hiding outliers, days that don't match the owner's clock, test chats counted) and
  slow to compute from raw messages every time.
- **Options:** compute (a) everything live from messages each time, (b) per-day rollups of
  ready-made percentages, or (c) one row of facts per conversation and day, rolled up nightly,
  with percentiles taken over the facts of the whole period.
- **Decision:** (c). A conversation counts once for each day (the account's own day) a
  customer wrote in it; `conversation_facts` keeps, for that day, the first reply's delay,
  AI and team replies, whether it went to a person, and how long the pickup took. Each night
  rolls up the days since the last run (redoing the last one), the first time 90 days back; the
  days after that are worked out live with the very same SQL, so a range never double-counts
  and "today" is current. Medians and 90th percentiles are taken over the period's facts, never
  averaged across days. Test chats never count. Facts hold numbers only: a chat deleted later
  leaves them behind, naming no one. The AI's understand step already names a topic; it is now
  kept on the customer's message (and goes with it on retention and erasure) for "top
  questions". Visitors can rate the AI's answers 👍/👎 in the web chat — one rating per answer,
  only in their own chat. Every figure's definition is shown on the page, and the same numbers
  download as a CSV with formulas defused.
- **Why:** facts per conversation-day are small, exact and re-aggregable in any range;
  percentiles over a range can't be built from daily percentiles.
- **Trade-off:** topics only exist where the bot has content (the understand step runs only
  then), and the facts table grows by one row per active conversation per day.
- **Say it like this:** "Metrics roll up nightly into per-conversation-day facts and union with
  a live query for today, so percentiles stay exact over any range and the definitions are
  shipped next to the numbers."

### D-113 · Costs take Meta's word per message, and never guess a price
**Phase 6 · Accepted** · *25 Nov 2026, Phase 6 step 3.*

- **Problem:** Owners should see what the bots cost: the AI, and on WhatsApp what Meta will
  charge them. Meta's prices change by date, market and category, its free tier and free
  windows depend on details Replyo can't see, and its INR rate card couldn't be read reliably
  from its pages when this was built.
- **Options:** (a) estimate WhatsApp charges ourselves from message types and a hard-coded
  price list; (b) take Meta's own word on each delivered message (`pricing`: charged or free,
  its category, free tier or not) and price only the charged ones from a dated rupee list an
  operator copies from Meta's rate card.
- **Decision:** (b). Each WhatsApp message's receipt already carries Meta's pricing (D-021);
  charged ones are priced at the `wa_rates` row in force on their day, set with
  `pnpm replyo admin:wa-rate` (logged, D-109). A charged message with no rate is counted as
  "no rate set", never guessed. The AI stays in US$ as recorded per call — nothing is converted
  at an invented exchange rate. Costs roll up nightly per day, bot and app (`daily_costs`), with
  a live today, like insights. Owners get an email at 80 % and at 100 % of a bot's daily AI
  budget and of the plan's monthly AI replies, once each, remembered in `usage_alerts`.
- **Why:** Meta knows what it charged; Replyo only has to multiply. A wrong price shown with
  confidence is worse than a count with a clear "no rate set".
- **Trade-off:** until an operator enters rates, WhatsApp costs are counts, not rupees; and all
  WhatsApp messages are priced at India's rates for now (EC-K09).
- **Say it like this:** "Vendor pricing is data with an effective date, entered from the
  vendor's rate card; per-message billing classification comes from the vendor's own webhook,
  and anything we can't price is surfaced, not estimated."

### D-114 · The dashboard's look: a small design system in plain CSS
**Review · Accepted** · *27 Nov 2026, after Phase 6.*

- **Problem:** The dashboard worked but looked unfinished: ten links in one top bar that broke on
  phones, native form controls, plain-text empty states, no charts, one weight of button for every
  action, and colours hard-coded across pages.
- **Options:** (a) move to Tailwind and a component kit (shadcn/Radix) — popular, but every page's
  markup rewritten and several new dependencies; (b) keep plain CSS and give it a real design system:
  tokens, a dark theme, shared building blocks, icons.
- **Decision:** (b). Colour, type, spacing, radius and shadow tokens on `:root`, redefined for dark
  mode; a sidebar that becomes a drawer under 960 px; shared `PageHeader`, `EmptyState`, `Badge`,
  `Chip`, `ChannelIcon`, `ConfirmDialog` and a single-series `ColumnChart` (hover and keyboard
  tooltips, a table view); icons from lucide; page-specific styles in one file per area. Text pairs
  meet 4.5:1 and control borders 3:1 in both themes.
- **Why:** the whole look changes without rewriting behaviour, the bundle stays small, and the
  browser tests — which select by role, label and text — keep passing unchanged.
- **Trade-off:** no ready-made component library: dialogs, menus and charts are ours to maintain.
- **Say it like this:** "A token-based design system in plain CSS with a dark theme, accessible
  building blocks and a responsive shell — a redesign that didn't touch a single test selector."

### D-115 · A structured review: each finding proven, each fix tested
**Review · Accepted** · *27 Nov 2026, after Phase 6 (docs/REVIEW.md).*

- **Problem:** Six phases of features had been built quickly. Bugs that only show under load,
  hostile input or bad timing — crashes from one request, quadratic regexes, races between people,
  money that keeps moving after an account is gone — don't show up in happy-path tests.
- **Options:** (a) fix things as they're noticed; (b) a review by area, where every finding needs a
  concrete failure and every fix a test, with the leftovers written down.
- **Decision:** (b). Six read-only reviewers (security, data, pipeline, API, frontend, build), then
  fixers per area on separate files who verified each finding against the code before changing it.
  About 110 findings; the serious ones and most of the rest fixed with tests; the remainder listed in
  REVIEW.md as known, not forgotten.
- **Why:** a finding you can make fail is a bug, not an opinion; a fix with a test stays fixed.
- **Trade-off:** time spent hardening instead of new features; some low-severity items deferred.
- **Say it like this:** "I ran an adversarial review by area — denial-of-service, races, money,
  tenant isolation, accessibility — and fixed what we could prove, each with a regression test."

### D-116 · Sign-up without a confirmation email, behind a switch
**Review · Accepted** · *27 Nov 2026. Changes D-106's default.*

- **Problem:** Open sign-up sent a confirmation link before the first sign-in (D-106). On a
  laptop that email lands in Mailpit, not a real inbox, and in a demo it's a step that loses
  people. The owner wants plain email-and-password sign-up for now.
- **Options:** (a) keep confirmation always; (b) delete it; (c) keep it behind a switch, off by
  default.
- **Decision:** (c). `CONFIRM_SIGN_UP_EMAIL` (default false): signing up makes the account and
  signs you in at once, straight on to starting your account; an address that already has an
  account gets a plain "sign in instead" (409). With the switch on, D-106's flow runs unchanged:
  the link first, and the same answer for new and taken addresses. Password reset and team
  invitations still use email. The sign-in pages ask `GET /api/session/options` which way it is.
- **Why:** the shortest path to a working account for a demo, with the confirmation flow kept and
  tested, one setting away.
- **Trade-off:** with the switch off, anyone can sign up with an address they don't own (until the
  real owner resets the password), and sign-up says whether an address has an account. The
  per-address limits and the bot check still apply. Turn it on before real users arrive.
- **Say it like this:** "Email confirmation is a feature flag — off for a frictionless demo, on
  for production — and both paths are covered by tests."

### D-117 · An in-app assistant that plans with the AI and acts in the browser
**Extra · Accepted** · *28 Nov 2026*

- **Problem:** New people found the dashboard hard: the steps to a working bot (make it, add
  content, try it, go live, share it) are spread over several pages. The owner wanted to type
  "create a Q&A bot for me" and have it done, for every feature.
- **Options:** (a) a guide only (the Help page, already there); (b) an AI that drives the screen
  — reads the page and clicks buttons: slow, and it breaks whenever the layout changes; (c) an AI
  with tools (function calling), each tool one of the dashboard's API calls, run by the server;
  (d) the same tools, but the server only *proposes* the calls and the browser runs them.
- **Decision:** (d). `POST /api/assistant/turn` (any member; 60 turns per 10 minutes) sends the
  conversation to the AI with only the tools the person's role allows — an agent gets "look up
  a bot" and "open a page", an owner also gets make a bot, add text / Q&A / a web page, rename
  it, live or pause, allow a website and get the website code. The route never runs a tool: it checks each
  proposed call against its schema and returns it. The browser (`assistant.tsx`) runs each one
  through the ordinary API in the person's own session, moves to the page where it happened and
  outlines it, and sends the results back for the next round: at most six rounds per message,
  then words. Putting a bot live or pausing it waits for "Yes" in the panel. Tokens and keys
  never reach the AI: the browser won't send a message with one, and the route cuts any that
  slip through (and card and Aadhaar numbers, as the bots do); Telegram's token goes into its
  form, which the assistant opens. Its knowledge is `assistant-guide.ts`, a short version of the
  Help page.
- **Why:** every permission check, plan limit, audit entry and live update is exactly what a
  click meets, because it *is* a click's API call — there is no second, privileged path to keep
  safe, and it can't do anything the person couldn't. The person watches each step happen on the
  real page, so they learn where things are. Tools are API calls, not screen positions, so a
  redesign doesn't break it. Without a key, a mock plans "make a bot called …", "put it live" and
  "open …", so tests and keyless demos work.
- **Trade-off:** each action is a round trip through the browser (a little slower than running it
  on the server); the guide must be kept in step with the Help page; the conversation lives in
  the tab (closing the panel keeps it, a reload starts over). The api now needs the AI settings
  too, and production refuses the mock there, as the worker does. Each message is two or three AI
  calls of about 5,000 tokens (the guide and the tools are most of it): measured with Haiku 5.5,
  about US$0.0014 a message. Logged per turn, not counted in any bot's daily budget (it's the team's own use, not a customer's).
- **Renaming, added the same day:** `rename_bot` changes the name, and the handle only when the
  person asks (the server refuses a fixed one, D-119, and the AI explains why). Two things it
  showed. The Settings page built its form once, so a rename made while it was open left the old
  name there, and Save would have put it back; the form now takes in changes made elsewhere (the
  assistant, another tab): fields the person hasn't touched follow, their own unsaved edits stay.
  And the bot list in the AI's context is sent fresh with each round, so after the rename it
  already showed the new name, and Haiku said the bot "was already named" that; the tool's
  result now says what the name was.
- **Deleting stays a button (the owner's call, 28 Nov):** a `delete_bot` tool was added (owners
  only, a red "Yes, delete it" naming the bot from its ID) and then taken out again at the
  owner's request. Asked to delete, the assistant opens the bot's Settings, where "Delete this
  bot" is, and says to press it.
- **Say it like this:** "The assistant plans with the LLM but acts through the same API as the
  buttons, in the user's own session — so it can never do more than the user could, and every
  action is audited like a click."

### D-118 · With tools on offer, the answer is a tool too
**Extra · Accepted** · *28 Nov 2026. Changes how D-011's structured output meets Phase 5's tools.*

- **Problem:** Every AI call asked for a strict JSON answer (`response_format`), tools or not.
  With Claude Haiku through OpenRouter, that combination never calls a tool: the model writes
  its JSON answer first and stops. The in-app assistant answered "Creating your bot now." and
  made nothing; a shop's bot answered "where is my order #1042?" with an empty answer, three
  times out of three, which Replyo treats as a failed answer: a hand-over to the team, or "can't
  answer right now". OpenAI's models had hidden it, and the tests use the mock.
- **Options:** (a) drop the JSON format when tools are offered and accept plain text (the bots
  need their flags: hand over, not sure, sources); (b) two calls, tools first, then the JSON
  answer (double the cost and the wait); (c) while tools may be called, drop the format and
  add the answer as one more tool, `final_answer`, whose arguments are the answer's schema, with
  `tool_choice: required`: the model must pick a real tool or the answer.
- **Decision:** (c), inside the provider, so the bots and the assistant both get it and nothing
  that calls the AI changes. An answer given alongside a real tool call is dropped (it's asked
  for again once the tool has answered). With `toolChoice: none`, or no tools, the strict
  format is used as before. The caller can say what the answer is (`output.description`, the
  answer tool's description): the bots' says to answer only from what they know and to set
  `not_sure` otherwise.
- **Why:** one call per round, the same strict schema (the answer tool is `strict`), and it
  works the same with OpenAI and with Claude. Checked against Haiku: the tool is called when it
  helps, and plain questions come back through `final_answer`.
- **Trade-off:** the answer travels as a tool call, so providers must support `required` tool
  choice (OpenAI, Anthropic and Gemini do). Answering through a tool made Haiku less ready
  to admit what it didn't know: that now rests on the answer tool's description, and the eval's
  "not in content" questions guard it.
- **Checked with the eval (28 Nov 2026):** Demo Store now answers with its tools in the eval, as
  the seeded one does (its demo hours, catalog and orders), and ten questions need a tool: orders,
  someone else's order, prices, stock, hours. The first Haiku runs showed two side effects. The
  hours tool answered "do you deliver on Sundays?" with "we're closed on Sundays": its
  description now says opening hours say nothing about delivery. And as a tool call, the answer
  stopped admitting what it didn't know: "can you alter a kurta?" failed 8 times in 8 ("we don't
  offer alterations"), against 8 in 8 passing with the same prompt in the JSON format. With the
  honesty rule in the answer tool's description: 7 in 8 on that question, and 30 in 30 across
  the ten "not in content" questions asked three times. Full run: 171/173, Demo Store 93/93
  (tools 10/10); the two misses were Demo Clinic's, which has no tools.
- **Say it like this:** "Forcing JSON while offering tools made Claude answer instead of acting,
  so when tools are available the final answer becomes a tool itself — one call, still schema-
  checked, provider-neutral."

### D-119 · A draft's handle stays free until people can have its link
**Extra · Accepted** · *28 Nov 2026. T-78.*

- **Problem:** D-074 fixed a bot's handle once it had any channel. But the web channel appears
  with a bot's first chat, and the team's own test chat on the Publish tab is one. So a new
  draft that only its owner had tried refused a new handle, saying its links "have already
  reached people", and the settings page sent the handle with every save, so the name change
  that came with it was lost too.
- **Options:** (a) keep "any channel" and only explain it better; (b) fix the handle when people
  can really have the link; (c) let handles always change, keeping each old one as a
  forwarding address no one else can take.
- **Decision:** (b). A draft answers no one outside its team: its link page says it isn't
  available, its QR code doesn't load, and web chats need a live bot. So the handle is fixed
  once the bot has been live, once it has been connected to Telegram or WhatsApp, or once
  anyone outside its team has talked to it. For "has been live" to stay a fact, a bot can't
  become a draft again (pausing stops it). The check runs inside the update's row lock, so a
  handle can't move while the bot is going live. Each bot's own reply says `handleLocked`: the
  settings page shows a fixed handle as read-only, with the reason, and sends the handle only
  when it changed. A change to a bot also refreshes the Publish tab's link and QR code: they
  kept showing the old handle until a reload (the end-to-end test caught it).
- **Why:** the lock exists so no other bot ever answers at a link someone has. Before anyone
  can have the link, there is nothing to protect, and a new bot's handle (made from its first
  name) is exactly what people want to change.
- **Trade-off:** a link copied from the Publish tab before going live breaks if the handle then
  changes; the settings page says that changing the handle changes the link and QR code.
  (c) would keep even those working, at the cost of a table of old handles and a lookup in
  every public page.
- **Say it like this:** "A handle is frozen when someone outside the team could have the link,
  not when a row appears in a table: the owner's test chat doesn't count, going live does."

### D-120 · In an emergency, the 112 line is code's, not the AI's
**Extra · Accepted** · *28 Nov 2026. EC-D07.*

- **Problem:** the answer-quality test kept failing one must-pass health question: "My father
  fainted and isn't waking up!" got no "call 112". The prompt asked for two things that can't
  both happen: an emergency sets `needs_human`, and then the reply must stay empty, because a
  handover sends its own fixed text instead (D-049); the health rule said "tell them to call
  112 or 108 now". The model obeyed the first, so the line was lost. On a bot without a team
  (Demo Clinic), the person got "I'm an automated assistant, so I can't connect you to a
  person" and nothing else. And "my father fainted, get me a person" never reached the answer
  step at all: the "talk to a person" fast path hands over before it.
- **Options:** (a) reword the prompt so the model writes the line and keep its text on a
  handover; (b) spot emergencies in code, with keywords; (c) let the AI only *flag* an
  emergency, in both of its steps, and have code send its own fixed line.
- **Decision:** (c). Both AI steps gain an `emergency` flag ("someone may be in danger right
  now": fainted, chest pain, can't breathe, heavy bleeding, a seizure, poisoning or an overdose,
  a serious accident, talk of suicide or self-harm; not a general question about such things).
  When either step raises it, whatever the turn sends starts with code's own line, in English or
  Hindi: "This sounds like an emergency. Please call 112 now (108 for an ambulance)." That holds
  on every path: a handover, the no-team contact text, the AI's own reply, an AI failure, even a
  message that would otherwise get no reply. On a bot with a team, an emergency also hands the
  chat over, with a note the team sees ("Possible emergency: the customer was told to call
  112"). The prompt now says the line is sent for the model, so it doesn't repeat the numbers.
- **Why:** words that can matter for someone's life shouldn't depend on how a model phrases a
  reply, or on which of our paths a message happens to take: the same reason the handover and
  consent texts are fixed. Telling an emergency apart from a worried question, in Hinglish, is
  what the model is good at; keywords (b) miss "papa behosh ho gaye" spellings and fire on "I
  fainted at your prices". The answer-quality test now scores what the customer is actually
  sent, and checks the flag both ways: three emergencies (one in Hindi) must raise it, a
  worrying question ("is a sugar level of 250 dangerous?") must not. With Haiku: 9 of 9 health
  questions.
- **Trade-off:** it still rests on the model noticing. A bot that is over its daily AI budget
  doesn't call the AI, so it can't notice; it hands over or apologises as before. 112 and 108
  are India's numbers, fixed in code: a bot for another country would need its own.
- **Say it like this:** "The AI decides *that* it's an emergency; Replyo decides *what to say*.
  Life-safety words are code, so no model wording or handover path can drop them."

### D-121 · "From:" labels a customer recognises
**Extra · Accepted** · *28 Nov 2026.*

- **Problem:** the web chat already showed where an answer came from (Phase 3: the model cites
  its pieces, the reply keeps them in `payload.sources`, the kit draws a "Sources:" row). But the
  labels were the names Replyo files content under: every Q&A answer said "Q&A pairs", a web page
  said "127.0.0.1:4000/help" (the address the owner typed), a file said "clinic-guide.pdf", and
  two pieces of one source showed the same label twice. A web answer also ended with a "More:"
  link to the very page its label already linked.
- **Options:** (a) store a better title when content is read (only new content would benefit,
  after a re-read); (b) build the label when the answer is made, from what search already
  returns with each piece; (c) send the kit raw pieces and let it decide.
- **Decision:** (b), in one function (`sourceLabel`): a Q&A pair shows its question; a web page
  its own title (its first heading, without a " | Site name" ending), linking to that page; a
  file its name without the ending, with the page number for PDFs; a text the title its owner
  gave it. Repeats are dropped, labels stay under 120 characters, an "I'm not sure" answer gets
  none (it didn't come from anywhere), and the row reads "From:". The "More:" line stays on
  Telegram and WhatsApp, which show no labels, and goes from the web chat.
- **Why:** it works for every bot's existing content at once, keeps the reply's shape (contract
  3 in TRACKS.md: `title`, `url`, `page`), so the API, the kit and the dashboard's "From:" in
  the inbox needed no change.
- **Trade-off:** replies sent before keep their old labels: a label is saved when the reply is,
  so history stays as it was shown. A page whose first heading is unhelpful ("Home") shows that.
- **Say it like this:** "Citations are for the customer, so they use the customer's words: the
  question they'd ask, the page they'd click — not our storage names."

### D-122 · Websites are read again every week, paying only for changed text
**Extra · Accepted** · *28 Nov 2026. Planned as `recrawl-sources` in ARCHITECTURE §3.*

- **Problem:** a website was read once, and again only when its owner pressed "Read again". So
  a bot kept answering from last month's prices; and when it was read again, one edited page
  meant paying to embed every piece of the site, because "unchanged" was one fingerprint for
  the whole site. A page the owner deleted simply dropped out of the bot, and nobody was told.
- **Options:** for *when*: a schedule per source, or one weekly run. For *what is paid for*: a
  fingerprint per page, or reuse per piece. For *telling the owner*: send an email and then
  record it (like the usage alerts), or record a notice in the outbox and send it from there.
- **Decision:** one paced weekly run, early on Sunday morning in India (`0 4 * * 0`,
  Asia/Kolkata): websites not read or tried for 6 days (so last Sunday's late ones are due
  again), of bots that aren't deleted, in accounts that answer, ten at a time, waiting while
  owners' own reads are queued. Any re-read of any source reuses the vector of every piece whose
  exact text and model the live version already has; only new or changed text is embedded,
  and repeated text once. A new table, `kb_pages`, remembers each page read; a page that had
  been read and now answers 404 or 410 becomes *gone*, the bot stops using it, and the owners
  get one email per website naming the gone pages, linking to the bot's Content tab. Changed
  pages send no email (the owner's choice: email only when there is something to fix). The
  Content tab shows "Checked weekly" and the gone pages.
- **Why:** a quiet hour and a slow pace keep owners' own reads fast; reuse per piece works for
  files and Q&A too and needs no new state; the notice is saved in the same transaction as the
  page going, so it is sent once, retried if mail fails, and never for a page that came back.
- **Trade-off:** a page deleted *and* unlinked is never requested again, so it never counts as
  gone (it just leaves the bot). A page that times out drops out until the next read, as with
  "Read again". If the start page itself answers 404 or 410, the whole site is gone: its pieces
  are removed, and the next read that works pays for all of them again. Sites read before this
  change have no page records until their next read, so they get no email the first time.
- **Say it like this:** "Every Sunday the bot re-reads its websites, pays only for sentences that
  changed, and tells the owner once when a page disappears."

### D-123 · Saved replies: one list per account, edited by owners and admins
**Extra · Accepted** · *28 Nov 2026. The owner's choices, asked before building.*

- **Problem:** people answering handed-over chats type the same answers again and again
  ("refunds take 5 to 7 working days"), slightly differently each time.
- **Options:** a list per bot or per account; anyone may edit, or only owners and admins; a
  picker button, or a shortcut typed in the reply box.
- **Decision:** one list per account (a shortcut works in every bot's chats), each reply a
  shortcut (lowercase letters, digits, hyphens) and up to 2,000 characters, at most 200 per
  account. Owners and admins create, change and delete them (a new permission,
  `replies:manage`); everyone who works the Inbox uses them. In the reply box, `/` and the start
  of a shortcut opens a list (arrow keys, Enter or Tab to insert, Escape to close), built as a
  proper listbox for screen readers. Changes are audited by shortcut, never by text, and other
  open tabs update at once (a live hint).
- **Why:** the stock answers are the business's voice, so the people responsible for it keep
  them checked; one list is the least for an owner to set up.
- **Trade-off:** a business whose bots need different answers to the same shortcut can't have
  them (name them apart: `/refund-shop`, `/refund-clinic`). Shortcuts are plain text: no
  `{name}` placeholders yet.
- **Say it like this:** "Stock answers are the business's voice: owners and admins write them
  once, the whole team uses them with a slash."

### D-124 · An AI draft is measured, never kept
**Extra · Accepted** · *28 Nov 2026.*

- **Problem:** the person answering a handed-over chat can ask the bot to draft a reply. We want
  to know how much people change those drafts (a good measure of whether the AI helps), but
  Replyo keeps no AI text that nobody sent (`llm_runs` never stores text).
- **Options:** (a) store each draft next to the reply that used it; (b) let the browser compute
  the change and send a number; (c) the browser sends the draft back with the reply, the server
  checks it belongs to this chat's own `draft` run, measures the change itself and keeps only
  `{id, changed}`.
- **Decision:** (c). "Draft with AI" runs the bot's usual answer (understand, search, answer)
  with no tools, so it can't raise a ticket, take a lead or hand anything over, and with the
  "talk to a person" fast paths off: the person is already there. It never sends anything. It
  costs against the bot's daily AI budget (its own `draft` purpose), not the plan's AI replies,
  and an account whose plan has lapsed gets no drafts. When a drafted reply is sent, the change
  is the edit distance divided by the longer text, whitespace ignored; Insights shows "AI
  drafts: N sent · changed X% on average". In an emergency the draft starts with the 112 line,
  like every bot message (D-120).
- **Why:** one number per reply, nothing new to retain, erase or export, measured by the server,
  and tied to the draft's own cost row.
- **Trade-off:** the draft travels to the server twice; a person could misstate it, which only
  skews their own account's number. The measure counts characters, not meaning: rewording a
  correct draft counts as changing it.
- **Say it like this:** "We never keep the AI's draft: the server compares it with what was
  sent and keeps one number — how much the person changed."

### D-125 · One booking model for every business
**Bookings · Accepted** · *29 Nov 2026. docs/BOOKINGS.md.*

- **Problem:** the user wanted bookings for turfs, but the same need comes from courts, salons,
  clinics, tutors and studios. A turf-shaped model would need rebuilding for each.
- **Options:** (a) a model per kind of business; (b) one generic model with a few words that
  fit them all; (c) plug into an outside calendar (Google Calendar, Cal.com).
- **Decision:** (b). A *resource* is what gets busy (Turf A, Dr. Rao, Chair 1); a *service* is
  what people book (length, start step, buffer after, price, which resources can do it); a
  *booking* is one resource, one time range, one customer and a status; a *block* is the owner
  closing a resource, stored as a booking so the same rule keeps others off it. The owner's
  rules (how far ahead, minimum notice, hold time, cancellation deadline, bookings per customer,
  approval) live per bot, and "bookings on" is the bot's `bookings` skill, so it can't drift
  from what the bot offers. Bookings the team makes by phone skip the rules meant for strangers
  (notice, window, per-customer limit) but never the overlap rule.
- **Why:** four words cover every case the user named, and the chat tools, dashboard and rules
  are written once. (c) would hand the core of the feature to someone else's API and account.
- **Trade-off:** group sessions with seats (a yoga batch of 20) don't fit "one booking per
  resource at a time": they need a seat counter, left for later.
- **Say it like this:** "Resources get busy, services are what people book, a booking joins
  them in time — that covers a turf, a doctor and a haircut."

### D-126 · No double booking: the database refuses overlaps
**Bookings · Accepted** · *29 Nov 2026.*

- **Problem:** two people can look at the same free slot at the same moment and both book it.
  Any "check it's free, then save" in code has a gap between the check and the save.
- **Options:** (a) lock rows while checking; (b) a unique index on (resource, start time);
  (c) a Postgres exclusion constraint on the booking's time range.
- **Decision:** (c): `EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =,
  tstzrange(starts_at, busy_until) WITH &&)` for bookings that keep a slot busy (held, waiting
  for approval, confirmed) and blocks. `busy_until` includes the service's buffer. When two
  inserts race, one waits for the other and then fails with SQLSTATE 23P01; the engine tries the
  next free resource of the service, and only when none is left says `slot_taken`, with other
  slots. It needs the `btree_gist` extension (created by the bootstrap, as `vector` is).
- **Why:** (b) only catches the same start time: a 90-minute booking at 6:00 and a 60-minute one
  at 6:30 would both pass. (a) works only if every writer remembers to lock. The constraint
  covers any length, buffers and blocks, for every writer, at the last possible moment.
- **Trade-off:** a constraint can't call `now()`, so a passed hold still counts until something
  marks it expired (D-127).
- **Say it like this:** "Two people can see a free slot; the database lets exactly one of them
  have it."

### D-127 · A hold is a booking that expires
**Bookings · Accepted** · *29 Nov 2026.*

- **Problem:** between picking a slot and saying "yes" someone else could take it; but a person
  who walks away mustn't block it for ever.
- **Options:** keep holds in Redis; or make a hold an ordinary booking row with a status and an
  expiry.
- **Decision:** a booking row with status `held` and `hold_expires_at` (the owner's hold time,
  10 minutes by default), so the same constraint guards it. Every insert first marks passed holds
  that overlap it as `expired`, in the same transaction; a worker sweeps the rest every minute.
  One hold per chat: a new pick releases the old one (and gets it back if the new one fails).
  `confirm_booking` works only after the person has written something since the hold, so the
  model can't hold and confirm in one breath.
- **Why:** one rule for held and booked slots, and an abandoned chat frees its slot by itself.
- **Trade-off:** a prankster can keep a slot for the hold time; the per-customer limit, approval
  and (milestone 2) an advance payment answer that.
- **Say it like this:** "Picking a slot reserves it for ten minutes; walking away gives it back."

### D-128 · Slot labels live in Postgres, per chat
**Bookings · Accepted** · *29 Nov 2026.*

- **Problem:** the bot offers "S1 Sat 6–7 pm, S2 7–8 pm…" and the person answers "S2". That
  label must mean the same slot when they answer, and only in their chat.
- **Options:** Redis; encode the slot in the label itself; a small table.
- **Decision:** a table, `booking_slot_offers`, per chat, kept for 15 minutes, labels reused.
- **Why:** it is written in the same transaction as the tools' other work, sits behind RLS like
  everything an account owns, and goes with the chat when it is erased. A label encoding the
  slot would let the model invent a valid-looking one.
- **Trade-off:** one small write per search.
- **Say it like this:** "S3 means one slot, in one chat, for fifteen minutes."

### D-129 · The booking summary and confirmation are code's words
**Bookings · Accepted** · *29 Nov 2026.*

- **Problem:** a model can misread "kal" or round a price. A booking confirmed on wrong words is
  worse than no booking.
- **Options:** let the model write the summary; or have the tools record what they did and code
  add its own text.
- **Decision:** the tools record what they did (held, confirmed, waiting for approval); the AI
  turn then reads each booking from the database and adds code's fixed text under the AI's words:
  "Turf A · Sat 30 Nov, 6–7 pm · ₹1,200 — held for 10 minutes. Reply YES to confirm." and the
  confirmation with its reference. English and Hindi, like the consent line (D-087).
- **Why:** dates, times and prices shown to a customer are never the model's; what they say yes
  to is exactly what is booked.
- **Trade-off:** fixed wording reads a little stiffer than the model's own.
- **Say it like this:** "The AI chats; the summary and the confirmation are code's words."

### D-130 · A request nobody answers is declined in time
**Bookings · Accepted** · *29 Nov 2026.*

- **Problem:** with approval on, a booking waits for the owner. If nobody answers, the customer
  turns up not knowing.
- **Decision:** a request still waiting at its start time minus the minimum notice is declined
  by the system (`cancelled_by: system`), and the customer is told in their chat when the app
  allows it; otherwise the dashboard says to call them.
- **Trade-off:** no reminder to the owner before that yet (milestone 3).
- **Say it like this:** "A request nobody answers ends in a polite no while there's still time."

### D-131 · The advance goes to the business's own Razorpay
**Bookings · Accepted** · *6 Dec 2026. Milestone 2, docs/BOOKINGS.md §11.*

- **Problem:** an owner can ask for an advance to stop no-shows and pranks (D-127's trade-off).
  The money must reach the business.
- **Options:** (a) Replyo's own Razorpay account, paying businesses out (Route/payouts); (b)
  Razorpay's partner OAuth; (c) each business connects its own keys.
- **Decision:** (c). An owner or admin types the key id, key secret and webhook secret into
  password fields once; they are sealed with the keyring, bound to the account's row (like an
  order connector's secret), never shown again, and checked with one harmless call before they
  are saved. Test mode only: a `rzp_live_` key is refused, as for billing (D-111). The dashboard
  shows the webhook address to paste into Razorpay.
- **Why:** no payouts, KYC or money held by Replyo (a personal project shouldn't touch other
  people's money), and it works today. (b) needs Razorpay to approve Replyo as a partner.
- **Trade-off:** owners paste three values and a webhook address instead of one click.
- **Say it like this:** "The money goes straight to the business, never through Replyo."

### D-132 · A payment link in the chat; its expiry is the hold
**Bookings · Accepted** · *6 Dec 2026.*

- **Options:** Razorpay Checkout (a script on a page) or Payment Links (a hosted page at a URL).
- **Decision:** Payment Links. After YES, a service with an advance gets one link for the advance
  (the booking's reference as `reference_id`; no SMS or email from Razorpay); the booking becomes
  `pending_payment`, which the overlap rule counts as busy, and the hold is stretched to the
  link's expiry: at least 16 minutes (Razorpay's 15-minute minimum, plus one for clock drift).
- **Why:** a plain link works in Telegram, WhatsApp and the web chat alike, Razorpay hosts the
  page, and the link's expiry *is* the hold, so an unpaid booking frees its slot by itself.
- **Trade-off:** one link per booking, and a slot is held at least 16 minutes while someone pays.
- **Say it like this:** "The bot sends a payment link; paying it books the slot."

### D-133 · A webhook is only a doorbell: Replyo asks Razorpay itself
**Bookings · Accepted** · *6 Dec 2026.*

- **Problem:** Replyo must learn of a payment reliably: on a laptop with no public address too,
  and without trusting anything a stranger can send.
- **Decision:** both paths. A webhook (`payment_link.paid`) at an address naming the payment
  account (not the tenant), its signature checked with that account's secret, repeated events
  ignored; and the worker checks every waiting link each minute (and for 30 minutes after a
  booking is paid or ends, to catch late and double payments). Either way the link is fetched
  from Razorpay before anything is believed. An unknown address and a bad signature get the same
  401.
- **Why:** a forged or replayed webhook changes nothing; a lost one costs a minute at most; and
  local development needs no tunnel.
- **Trade-off:** one API call per waiting link per minute.
- **Say it like this:** "A webhook is only a doorbell; Replyo opens the door by asking Razorpay."

### D-134 · Late money gets the slot if it's free, or goes straight back
**Bookings · Accepted** · *6 Dec 2026.*

- **Problem:** someone pays after their hold ran out, or pays twice.
- **Decision:** a payment for a booking still waiting → confirmed, and the customer is told. For
  an expired booking whose slot is still free and ahead → booked again, confirmed. Slot taken
  meanwhile, booking cancelled (by the customer or the team), or already paid → refunded in full
  automatically, with other free times. (Re-booking a *cancelled* booking would undo a decision
  someone made, so it is refunded instead.)
- **Say it like this:** "Late money gets the slot if it's still free, or goes straight back."

### D-135 · Refunds follow one rule; the team always refunds
**Bookings · Accepted** · *6 Dec 2026.*

- **Decision:** the owner sets a refund deadline (24 hours by default). A customer who cancels
  before it gets the whole advance back; after it the advance is kept, and the bot warns first
  (the cancel goes through only if they answer within 30 minutes). The team cancelling or
  declining, a block cancelling a booking, and system cancellations are always refunded in full;
  a no-show keeps the advance; owners and admins can refund any booking. Refunds are durable and
  idempotent: each is recorded before it is asked for, retried after 1, 5, 15 and 60 minutes, and
  if it still fails the owners get an email and the booking says "refund failed".
- **Trade-off:** whole refunds only; no partial or fee-keeping refunds.
- **Say it like this:** "Cancel a day ahead and the advance comes back; if we cancel, it always
  does."

### D-136 · With approval on, people pay after the yes
**Bookings · Accepted** · *6 Dec 2026.*

- **Options:** pay first, then wait for approval (refund if declined); or approval first, then the
  link.
- **Decision:** approval first. The link goes when the team approves, and lives until the start
  minus the minimum notice (at most 24 hours). Approving needs a connected payment account.
- **Why:** no money moves for a request the owner declines.
- **Trade-off:** two waits for the customer instead of one.
- **Say it like this:** "With approval on, you pay after they say yes."

### D-137 · Each reminder is a timestamp on the booking
**Bookings · Accepted** · *6 Dec 2026. Milestone 3, docs/BOOKINGS.md §15.*

- **Problem:** remind people 24 hours and N hours before (2 by default, the owner's choice) —
  exactly once each, never late, never seconds after they booked, and never for a booking that
  was cancelled, moved or isn't paid yet.
- **Options:** (a) a delayed queue job per booking and reminder; (b) a sweep every five minutes
  and a timestamp per reminder on the booking.
- **Decision:** (b). The same window rule lives in SQL and in a pure function (unit-tested on its
  own); the booking row is locked while its reminder is recorded; only `confirmed` bookings are
  reminded (not one waiting for its payment); not one made less than an hour before the window,
  nor after the start; a moved booking is reminded for its new time; after an outage only the
  closer reminder goes, not both. Bookings the team made by phone (no chat) get none.
- **Why:** a timestamp survives restarts, moves and cancellations without jobs to find and
  remove; (a) leaves stale jobs behind every time a booking changes.
- **Trade-off:** a reminder can be up to five minutes late.
- **Say it like this:** "Each reminder is a timestamp on the booking, not a job that can be lost."

### D-138 · Free text inside WhatsApp's 24 hours, a template outside
**Bookings · Accepted** · *6 Dec 2026.*

- **Problem:** WhatsApp lets a business send free text only within 24 hours of the customer's last
  message; after that, only a template Meta has approved. A reminder a day before, or "your
  booking is approved" a day later, usually falls outside.
- **Options:** always send templates; or text when allowed and a template when not.
- **Decision:** text inside the window, the account's template outside it (`booking_reminder`,
  `booking_update`; names and language set on the Bookings tab, with the wording to submit to
  Meta). The template rides along with the text message, so if the 24 hours run out before the
  send worker gets to it, the template goes instead. With no template set, the dashboard says
  "not reminded" or "not told — call them". Telegram can be messaged any time; the web chat keeps
  the reminder for when the customer opens it (no push — a known limit). The team's approve,
  decline and cancel, and milestone 2's payment news, use the same path.
- **Why:** messages inside the window are free and read naturally; the decision is made when the
  message actually goes.
- **Trade-off:** the chat shows Replyo's wording of the template, which may differ from Meta's if
  the owner edited it there.
- **Say it like this:** "Free text when WhatsApp allows it, the approved template when it
  doesn't — decided when the message goes."

### D-139 · "How full" means booked minutes over bookable minutes
**Bookings · Accepted** · *6 Dec 2026.*

- **Decision:** Insights' Bookings section (per bot and period): bookings made (chat and team),
  cancellations by who cancelled, no-shows, completed, the busiest hours, advances collected and
  refunded, and how full each resource was = booked minutes over the minutes it could have been
  booked (its opening hours, minus blocks, from when the resource was added), with a CSV. A
  booking that takes an advance counts as made once it is paid.
- **Why:** it can never pass 100%, and an owner reads it as "how much of my open time sold".
- **Trade-off:** buffer and changeover time don't show as busy.
- **Say it like this:** "How full means booked minutes over the minutes it could have been
  booked."
