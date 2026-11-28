# Replyo — Security and Privacy

> Security first. This is the threat model, the controls, and how we meet India's DPDP Act.
> Read with [ARCHITECTURE.md](ARCHITECTURE.md). Edge cases are referenced as EC-xxx
> ([EDGE_CASES.md](EDGE_CASES.md)); decisions as D-xxx ([DECISIONS.md](DECISIONS.md)).

## 1. Goals in simple words

1. **Only the right people see the right data.** A business sees only its own customers; a
   customer sees only their own orders; an agent can't do an owner's job.
2. **Nobody can fake or quietly change data.** Webhooks are authenticated (Meta signs them;
   Telegram sends back a per-bot secret), payments are verified, audit logs are append-only.
3. **It keeps working** — and abuse can't run up anyone's bill.
4. **Personal data is collected minimally, kept briefly, and deleted for real.**

## 2. What we protect

| Asset | Examples | Where it lives | Sensitivity |
|---|---|---|---|
| Customer conversations | Messages, voice notes, photos | Postgres, S3 | High (personal data) |
| Customer identifiers | Phone numbers, Telegram user IDs and usernames, names | Postgres | High |
| Order data | Status, items, tracking | Fetched live from Shopify; `imported_orders` | High |
| Business knowledge | Policies, catalog, FAQs | Postgres, S3 | Medium (business-confidential) |
| Credentials | WhatsApp, Telegram bot and Shopify tokens, API keys, Meta app secret | Secrets Manager; encrypted DB columns | Critical |
| Consent records | When a customer agreed to AI processing, and which notice they saw | Postgres | Medium (proof of compliance) |
| Dashboard accounts | Emails, password hashes, sessions | Postgres | High |
| Billing | Plan and subscription status, Razorpay's IDs (no card or payer details — Razorpay holds them) | Postgres | Medium |

## 3. Who might attack

| Actor | Can reach | Wants |
|---|---|---|
| Curious or malicious customer | A WhatsApp or Telegram chat (any text, file, button or forwarded message) | Other people's data, free discounts, to abuse the bot, to run up costs |
| Other bots and group spammers | Telegram chats with our bots; groups our bot gets added to | Bot-to-bot loops and group floods that burn AI money |
| Malicious or careless business user | Their own business's dashboard | Other businesses' data; more access than their role allows |
| Internet attacker | Public endpoints (webhook, API, dashboard) | Account takeover, data theft, SSRF, denial of service |
| Poisoned content | Websites and PDFs a business adds | Hijack the AI (indirect prompt injection) |
| Compromised dependency | Our build pipeline | Run code inside our servers |
| Insider or our own mistakes | AWS, database, logs | (Accidentally) open access, leak secrets |

## 4. Threats and defences

"Proof" = how we know the defence works: **Auto** (automated test in CI), **Eval** (AI eval
set), **Review** (checklist review), **Drill** (practised procedure).

| # | Threat | Defence | Phase | Proof |
|---|---|---|---|---|
| T-01 | Fake WhatsApp webhooks (forged "customer messages" to inject data or burn AI money) | HMAC over raw bytes with the app secret; constant-time compare; reject unsigned; alarm on failures (Telegram: T-27) | 1 | Auto |
| T-02 | Replay of a captured genuine webhook | Dedupe by body hash and message ID (Telegram: by `update_id`); events older than 7 days ignored | 1 | Auto |
| T-03 | Cross-business data access (bug or malicious user) | Forced RLS + composite foreign keys + tenant from session only + UUIDs + 404s; isolation suite in CI | 0/4 | Auto |
| T-04 | Prompt injection by a customer | Server-side identity for tools; safety rules first; minimal tools; argument validation; output checks | 2/5 | Eval + Auto |
| T-05 | Instructions hidden in a business's website or PDF | Retrieved text delimited and labelled as data; no tool can send data out; link allowlist | 2 | Eval |
| T-06 | Order data leak or order-number guessing | Phone must match; identical "not found" reply; 5 lookups/hour; minimal fields; recent orders only | 5 | Auto |
| T-07 | SSRF through "add website URL" | SSRF-safe fetcher (§5); crawler holds no secrets; metadata addresses blocked | 2 | Auto |
| T-08 | Malicious uploads (PDF bombs, fake file types, giant CSVs) | Size and page limits, magic-byte checks, timeouts, memory caps, private storage, nothing executed | 2 | Auto |
| T-09 | XSS through customer messages, names or files shown in the inbox | Text-only rendering, strict CSP, safe links, risky media download-only | 3–5 | Auto |
| T-10 | Account takeover | Memory-hard password hashing, rate limits, generic errors, email verification, 2FA, session rotation | 4/6 | Auto |
| T-11 | Cross-site request forgery | SameSite cookies + CSRF token + Origin check | 4 | Auto |
| T-12 | Cross-site WebSocket hijacking | Origin allowlist + session auth on handshake; server-assigned rooms | 4 | Auto |
| T-13 | Insecure direct object references / mass assignment | Strict input schemas; tenant never taken from input; lookups by `(tenant_id, id)` | 3/4 | Auto |
| T-14 | Privilege escalation (agent doing owner things) | Server-side role matrix; a test per route and role | 4 | Auto |
| T-15 | Secret leakage (git, logs, error pages) | gitleaks, env validation, Secrets Manager, masked logs, generic client errors | 0 | Auto |
| T-16 | Theft of WhatsApp or Shopify tokens | KMS envelope encryption; decrypted only in worker memory; never sent to the browser | 1/5 | Review |
| T-17 | Personal data in logs, monitoring or LLM prompts | Masking, IDs-only job data, Sentry scrubbing, redaction, no phone numbers sent to the LLM | 0/2 | Auto |
| T-18 | Cost abuse (spam to burn WhatsApp or AI money) | Per-contact limits, debounce, reply caps, daily budgets, WAF | 1–3 | Auto |
| T-19 | Supply-chain attack | Lockfile, blocked install scripts, Dependabot, pinned Actions, image scanning, minimal images | 0/3/7 | Review |
| T-20 | Cloud misconfiguration (public bucket, open database) | Reviewed Terraform, S3 Block Public Access, private subnets, least-privilege security groups and IAM | 7 | Review |
| T-21 | Forged payment webhooks or a fake "paid" screen | Razorpay signature check (raw body, constant time, before parsing); then Razorpay's own API is asked; each event ID acted on once; the browser is never asked; no payer details kept | 6 | `dashboard/billing.int.test.ts` |
| T-22 | Over-broad internal access (including ours) | Least-privilege IAM, MFA, ops DB role only for jobs, audit logs, break-glass procedure | 7 | Review |
| T-23 | Data kept too long | Retention jobs, S3 lifecycle rules, backup expiry, erasure log re-applied after restores | 4/7 | Auto + Drill |
| T-24 | Recycled phone number sees the previous owner's history | AI ignores history after 90 days of silence; order tools return recent orders only | 2 | Auto |
| T-25 | A business uses Replyo to spam people | Replies only inside customer-started windows; no bulk/marketing features in the MVP; Meta quality alerts; terms of service | 6 | Review |
| T-26 | Telegram bot token leak — the token sits inside every Bot API URL, so it can escape through logs, error messages, Sentry, screenshots or git | Token envelope-encrypted, decrypted only in the worker; HTTP client logs method names, never URLs; token pattern redacted in logs, errors and Sentry; dashboard shows only the @username; gitleaks rule | 0/1 | Auto |
| T-27 | Forged Telegram webhooks (Telegram doesn't sign bodies) | Per-bot random secret in `X-Telegram-Bot-Api-Secret-Token`, stored only as a hash; random, unguessable URL key; constant-time compare; the same `401` for an unknown key and a wrong secret; alarm; WAF rule for Telegram's IP ranges in alert-only mode | 1 | Auto |
| T-28 | Bot hijack with a stolen token (the attacker sets their own webhook or polls the bot's updates) | Drift check every 15 min (`getWebhookInfo`); alert; owner told to revoke the token in @BotFather; runbook | 1/7 | Auto + Drill |
| T-29 | Phone spoofing on Telegram to unlock someone's orders (forwarded contact card, typed number) | Only a contact whose `user_id` equals the sender counts, in private chats only; then the same phone match and limits as T-06 | 5 | Auto |
| T-30 | Cost attacks through Telegram (bot added to big groups; other bots chatting with ours) | Private chats only; the bot leaves groups at once; bot senders ignored; per-chat limits and reply caps (T-18) | 1 | Auto |
| T-31 | Untrusted Telegram inputs (deep-link payloads, button data, forwarded messages, file names, captions) | Payload pattern check, never shown to the AI; button data is a random single-use nonce checked in the database; forwarded text treated as quoted data; file names never used as paths | 1/4 | Auto + Eval |
| T-32 | Breaking platform terms (Telegram: privacy policy, explicit consent for AI, minimal data; Meta: business-scoped AI) — a ban would hit every business on that app | Explicit AI consent (D-037); a privacy page per business; `allowed_updates` limited to what we use; no profile photos or extra data fetched; business-scoped bot (D-030); terms re-checked every phase | 1/4 | Review |
| T-33 | Spoofed identity on the web (a visitor edits the page, or calls the chat API, to claim another user's ID) | Only tokens signed by the owner's server count, checked server-side, with a short expiry; everything else is anonymous; order tools need a verified identity (D-047, D-052) | 3 | Auto |
| T-34 | A bot's bubble or publishable key used on someone else's site (phishing, or burning the owner's AI budget) | `frame-ancestors` for the bubble and an `Origin` allowlist for publishable keys; a publishable key alone only allows anonymous chat with one bot; per-key and per-bot limits and budgets | 3 | Auto |
| T-35 | Scripts or HTML in web chat messages (XSS against the visitor, the developer's app or the agents' inbox) | Rendered as plain text everywhere — the kit never injects HTML; strict CSP on the bubble's iframe, the link pages and the dashboard | 3 | Auto |
| T-36 | Bots flooding a web chat (spam, AI cost, a noisy inbox) | Per-visitor, per-IP, per-key and per-bot limits; the daily AI budget; a bot check under attack | 3 | Auto |
| T-37 | The host page and the bubble reading each other's data | Iframe isolation for the no-code bubble; no shared cookies; `postMessage` only with origin checks and a tiny message format. The React kit runs inside the developer's own app by design: it's their site and their users (D-052) | 3 | Auto |
| T-38 | A business's own order API is spoofed, points at internal addresses (SSRF), or returns the wrong customer's order | Replyo signs requests, uses the SSRF-safe fetcher and HTTPS only, checks the answer's shape, and does the identity match itself (D-048) | 5 | Auto |
| T-39 | Vulnerabilities found in the public code (D-046) | Nothing relies on the code being secret; GitHub's private vulnerability reporting switched on; fixes released quickly | 3 | Review |
| T-40 | A business signs WhatsApp webhooks for a number it doesn't own (with bring-your-own it knows its own app secret, so it can sign anything) | Events are stored under the channel that authenticated them, and only items for that channel's number are processed | 1 | Auto |
| T-41 | A bug mixes two bots of one account (a bot answers from another bot's content) | Every query on content, conversations and keys filters by `bot_id`; tests with two bots in one account; RLS still keeps accounts apart (D-051) | 2 | Auto |
| T-42 | A secret API key (`sk_`) shipped in a web page or an app bundle | A secret key sent from a browser (any request with an `Origin` header) is refused and flagged; stored only as a hash, shown once, revocable; browsers use publishable keys, which can only chat (D-052) | 3 | Auto |
| T-43 | A malicious release of the developer kit on npm (a stolen account, a poisoned build) | npm 2FA; publishing only from CI with provenance and no long-lived token; no install scripts; a reviewed lockfile; releases built from tagged commits (D-042, D-052) | 3 | Review |
| T-44 | A general-purpose bot connected to WhatsApp (breaks Meta's ban, which could get numbers blocked) | WhatsApp can only be connected to Q&A, customer-care and lead bots, whose prompts stay on the owner's content (D-050) | 2/4 | Auto |
| T-45 | Lead details collected without consent, or kept forever (DPDP) | A consent line with a stated purpose before anything is saved; the consent text's version stored with the lead; leads deleted on erasure and by retention | 5 | Auto |
| T-60 | A bot's allowed origins used to inject into a response header (an origin like `https://a.example; script-src *` lands in the bubble's `frame-ancestors`) | Origins are normalised and matched against a strict pattern in code, and the database refuses anything else (`web_origins_valid`, migration 0011); the header is built only from values that pass the pattern again | 3 | Auto |
| T-61 | A web session token copied from one site's page and used on another site, or after the key was revoked | Sessions are random, stored only as hashes, short-lived (12 h), tied to the Origin they started from (a request with another Origin is refused), and end with the key that started them (D-063) | 3 | Auto |
| T-62 | Guessing an anonymous visitor's ID to read their chat | Visitor IDs are at least 22 random URL-safe characters (the server makes one when the client doesn't send one); never logged | 3 | Auto |
| T-63 | Forged, replayed or long-lived identity tokens; algorithm tricks (`alg: none`, a token choosing its own algorithm) | HS256 only, chosen by us; constant-time signature check; `exp` required and at most an hour ahead; one secret per bot, envelope-encrypted, rotated with a 10-minute overlap; each token replaces the verified phone and email, so stale details stop counting (D-062) | 3 | Auto |
| T-64 | Visitors' IP addresses or message text kept in Redis | Rate-limit keys hold keyed hashes of IPs (`IDENTITY_HASH_PEPPER`) and expire with their window; live events hold message IDs only, and the text is read from PostgreSQL through RLS (D-064, D-065) | 3 | Auto |
| T-65 | The chat API used by a page on any site (CORS) to act with someone else's session | No cookies anywhere: keys and sessions travel in the `Authorization` header, so a page can only use tokens it already holds; credentials are never allowed in CORS; sessions are bound to their origin (T-61) | 3 | Auto |
| T-66 | Links or styles in the kit used as a way in: a `javascript:` link in a message or a source, or CSS injected through a theme | Only `http(s)` addresses become links, opened with `rel="noopener noreferrer nofollow"`; message text is rendered by React as text; theme values lose `;`, braces and angle brackets (D-067) | 3 | Auto |
| T-67 | Replyo's own web pages used against visitors: the bubble's iframe framed by a copycat site, scripts or styles injected into the link page, a script hidden in the QR code's SVG | Per-bot `frame-ancestors` on the iframe page (its `parent` must be an allowed origin too) and `'none'` on the link page; every page: scripts only from Replyo and Turnstile, styles only from Replyo or with the response's nonce, no inline handlers; the QR code is served with `default-src 'none'` (D-068) | 3 | Auto |
| T-80 | A plugin reaches more than it should (the database, other customers, what the AI said about *who*) | Plugins get a frozen context with only the account, the bot and the channel; the verified customer only when the tool declares `needsCustomer`; built-in powers (database, turn effects) aren't on it; a plugin for another interface version is refused at start (D-081) | 5 | Auto |
| T-81 | The AI is pushed into calling tools endlessly, or a tool hangs (cost, slow replies, a stuck worker) | At most 3 tool rounds and 4 calls a round; 20 s for the answer, 5 s per tool; a second invalid call ends in the fallback; per-customer rate limits; every call recorded without its arguments (D-080) | 5 | Auto |
| T-82 | An order source answers with more than was asked (Shopify ignores a filter it doesn't know and returns every order; a business's API has a bug) | The core keeps only the order number asked for and orders that belong to the verified customer, for every source; not found and someone else's look the same (D-085) | 5 | Auto |
| T-83 | A leaked database dump reveals which customer ordered what | Imported orders keep only keyed hashes of phone and email (pepper outside the database); Shopify and own-API orders are never stored (D-083) | 5 | Auto |
| T-84 | Order-source credentials leak (Shopify app secret or token, a business's API secret) | Envelope-encrypted and bound to their row (D-044); the API secret shown once; Shopify credentials only through hidden input and the environment, never a command line or a file; a revoked token marks the connector failing instead of retrying | 5 | Auto + Review |
| T-85 | Email header injection through a name a customer typed (a lead's name, a bot's name in the subject) | Header values are single lines (control characters removed) before nodemailer, which encodes them too; bodies are plain text | 5 | Auto |
| T-86 | A lead's "name" or "interest" carries a spreadsheet formula (CSV injection when the owner opens the export) | Every cell is quoted, and cells starting with `=`, `+`, `-`, `@` or a tab get a leading `'` (OWASP) | 5 | Auto |
| T-87 | The AI invents or alters a lead's phone number, or saves details without consent | The AI never handles the details: Replyo reads them from the person's own messages (or the channel's verified number), checks them, and saves only after the consent line was sent and the person answered it; a name only if they wrote it; one lead row per chat (D-087) | 5 | Auto |
| T-88 | A process holding the app database role lists other accounts' IDs through the maintenance functions (`stuck_work`, `skills_work`) | IDs only, never content; every action on them runs inside its own account under RLS. To close: separate database roles for the api and the worker, with only the worker allowed to call these (Phase 7) | 5/7 | Review |

## 5. Controls by layer (checklist)

**Webhook endpoint**
- [ ] HMAC-SHA256 over the raw bytes, constant-time compare, before any JSON parsing
- [ ] 1 MB body limit; request timeouts
- [ ] Dedupe by body hash and message IDs; events older than 7 days ignored
- [ ] Verify-token compared in constant time; challenge echoed as plain text only
- [ ] WAF rate rule; no detailed error messages
- [ ] Telegram: per-bot secret header hashed and compared in constant time; an unknown key and a
      wrong secret get the same `401`
- [ ] Telegram: the webhook URL key is random (128-bit) — never the bot token or bot ID
- [ ] Telegram: `allowed_updates` limited to `message`, `edited_message`, `callback_query` and
      `my_chat_member`; private chats only; bot senders ignored

**Logs and error reports** (D-023)
- [x] Logs mask phone numbers, emails, cards, Aadhaar, PAN, tokens and passwords inside URLs;
      message text is never logged; request logs show the route pattern, never the raw URL
- [x] Values bound to child loggers are masked too (pino resets its formatter for children)
- [x] Sentry 11's default data collection is switched off: bodies, headers, cookies, query
      strings, database parameters, queue arguments, local variables and AI prompts; events
      and breadcrumbs are scrubbed before sending

**Channel credentials (WhatsApp and Telegram)**
- [ ] Tokens envelope-encrypted with KMS; decrypted only in the worker, only when needed
- [ ] Bot API calls logged by method name only; the token pattern (`<bot id>:<secret part>`)
      redacted in logs, error messages and Sentry events
- [ ] Telegram file downloads happen server-side; the file URL (which contains the token) never
      reaches a browser
- [ ] Telegram webhook drift check every 15 minutes
- [ ] One bot per environment; polling refused in production

**API and dashboard**
- [ ] zod validation on every input; unknown fields rejected (no mass assignment)
- [ ] Tenant from the session only; lookups by `(tenant_id, id)`; 404 for other businesses' IDs
- [ ] Role checks in one middleware plus a per-route policy; tested as a role × route matrix
- [ ] Cookies `HttpOnly`, `Secure`, `SameSite=Lax`; session rotated on login and on role change
- [ ] CSRF token + Origin check on every state-changing request
- [ ] CORS allowlist; WebSocket Origin check
- [ ] Security headers (helmet): HSTS, strict CSP without inline scripts, `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'`
- [ ] Rate limits on auth and API routes
- [ ] Clients get generic errors; details go only to (masked) logs
- [ ] Customer content always rendered as text; links only `http`/`https` with `rel="noopener noreferrer"`
- [ ] Media served through short-lived signed URLs; risky types forced to download (`Content-Disposition: attachment`)

**Authentication**
- [ ] Better Auth with memory-hard password hashing (scrypt or argon2id)
- [ ] Email verification; reset tokens single-use, 30-minute expiry, stored hashed
- [ ] Login rate limits with growing delays; generic "invalid email or password" (no account discovery)
- [ ] Server-side, revocable sessions: 24 h idle timeout, 14 days maximum
- [ ] Removing a member revokes their sessions and sockets at once
- [ ] Re-authentication for dangerous actions (delete business, export all data, transfer ownership)
      — Phase 6: "confirm it's you" guards making someone an owner, two-step changes, exporting
      everything and deleting the account (steps 1b, 1c); changing the plan comes in step 2
- [x] Two-step sign-in (TOTP, with one-time backup codes) for anyone; owners are reminded until
      it's on. Not required: D-107 says why

**Database** (ticked = done in Phase 0)
- [x] RLS enabled **and forced** on every tenant table; schema test in CI (proven by adding an
      unprotected table: the test named it)
- [x] Three roles (migrator / app / ops); the app role can't run DDL or bypass RLS; ops access
      is an explicit policy, not BYPASSRLS (D-039)
- [x] The api and worker refuse to start with a role that could bypass RLS
- [x] Composite foreign keys that include `tenant_id`
- [x] Parameterised queries only — no SQL built from strings
- [x] `statement_timeout` (5 s for API, 60 s for workers)
- [ ] TLS required (the production config already refuses non-TLS URLs); encryption at rest (Phase 7)
- [ ] `audit_logs` append-only for the app role (Phase 4)

**Files and crawling (SSRF-safe fetcher)**
- [ ] `http`/`https` only, ports 80/443 only, no credentials or cookies sent
- [ ] Resolve DNS and block private, loopback, link-local (incl. `169.254.169.254` and the ECS
      task endpoint `169.254.170.2`), carrier-grade NAT, multicast, IPv6 unique-local and
      link-local, and IPv4-mapped IPv6 addresses; normalise odd forms (`2130706433`, `0x7f.1`)
- [ ] Connect to the exact IP that was validated (stops DNS rebinding); re-validate every redirect (max 5)
- [ ] 10 s timeout, 2 MB cap per page, page and depth caps
- [ ] Uploads: size limits, magic-byte check, extension allowlist, stored under random keys (the filename is never used as a path)
- [ ] Parsing only in workers, with timeouts and memory limits; zip/PDF bombs abort
- [ ] S3 Block Public Access, KMS encryption, signed URLs valid for ≤ 5 minutes

**AI**
- [ ] Platform safety rules come first; business instructions can't override them
- [ ] Retrieved content wrapped in delimiters and labelled as data
- [x] Tools act with server-side identity, validated arguments, rate limits and minimal outputs
      (Phase 5: zod-checked arguments, 5 s per tool, per-customer limits, every order re-checked)
- [x] No tool can send data to arbitrary places (no "fetch URL" or "send email" tool): order
      APIs and owner emails go only to addresses the owner configured
- [ ] Sensitive-number redaction before the LLM; phone numbers never sent to the LLM
- [ ] Output checks: link allowlist, length, formatting
- [ ] Eval suite (injection, data leak, off-topic, medical) runs on every prompt or model change
- [ ] LLM provider terms checked: API data not used for training; retention noted in the privacy notice
- [ ] Telegram: no LLM call before the contact's recorded AI consent (D-037)
- [ ] No streaming of unchecked AI text to customers (D-038)

**Infrastructure (Phase 7)**
- [ ] Compute and data in private subnets; only the load balancer is public
- [ ] Security groups least-privilege (database reachable only from app tasks)
- [ ] One IAM role per service, least privilege; no long-lived keys; GitHub OIDC
- [ ] WAF managed rules + rate rules
- [ ] CloudTrail on; root account MFA; budget and anomaly alerts
- [ ] Containers run as non-root from minimal, scanned images
- [ ] Encrypted backups; restore tested

**Web chat and chat API** (Phase 3, D-060 – D-065)
- [x] Publishable keys only start chats, only with their bot, and from browsers only on the
      bot's allowed origins; secret keys are stored as SHA-256 hashes and shown once
- [x] A secret key sent with an `Origin` header is refused and flagged as leaked
- [x] Identity tokens: HS256 only, constant-time check, `exp` at most an hour ahead, per-bot
      secrets envelope-encrypted and rotated with a 10-minute overlap
- [x] Session tokens stored as hashes, 12-hour lifetime, bound to their origin and their key
- [x] Allowed origins validated in code and by a database constraint before they reach a CSP
      header
- [x] Limits per visitor, IP (keyed hash), key and bot; Turnstile under attack; production
      refuses Turnstile's public test keys
- [x] Live events carry IDs only; messages are read from PostgreSQL through RLS
- [x] Web messages are returned as plain text; replies stored as HTML are stripped to text

**Supply chain and CI** (D-042)
- [x] Lockfile in the repo; pnpm blocks dependency install scripts unless allowlisted
- [x] A version must be at least a day old before it is installed (`minimumReleaseAge`)
- [x] Dependabot with a 3-day cooldown; `pnpm audit` in CI
- [x] GitHub Actions pinned to commit SHAs; minimal workflow permissions
- [x] gitleaks in CI over the full history, plus a Telegram-token rule that works without the
      word "telegram" nearby (tested by planting a token)
- [ ] CodeQL and Trivy image scanning (Phase 7)
- [ ] Branch protection: `main` requires a pull request and green CI (once the GitHub repo exists)

## 6. Secrets and keys

| Secret | Used for | Stored (local → AWS) | Rotation |
|---|---|---|---|
| Meta app secret | Verifying webhook signatures | `.env` → Secrets Manager | On suspicion (Meta allows reset) |
| Meta verify token | Webhook setup handshake | `.env` → Secrets Manager | Rarely |
| Business WhatsApp tokens | Sending messages | Database, envelope-encrypted with KMS | On reconnect |
| Shopify tokens | Order lookups | Database, envelope-encrypted with KMS | On reconnect |
| Telegram bot tokens (one per business) | Receiving and sending on Telegram | Database, envelope-encrypted with KMS | Owner revokes in @BotFather and reconnects — at once on any suspicion |
| Telegram webhook secrets | Proving webhooks come from Telegram | Only a SHA-256 hash in the database (the plain value goes once, to Telegram) | On reconnect or drift; the old one is accepted for 10 minutes |
| Bot identity secrets (one per bot) | Signing logged-in users for the web chat (D-047, D-052) | Database, envelope-encrypted; shown to the owner once | On suspicion: rotate in the dashboard; the old one is accepted for 10 minutes |
| Secret API keys (`sk_…`, per bot) | Server-to-server chat API calls (D-052) | Only a SHA-256 hash in the database; shown to the owner once | On suspicion: revoke and create a new one. Refused, and flagged, when used from a browser |
| Publishable keys (`pk_…`, per bot) | Starting chats from browsers and apps (D-052) | Not secret: stored as is, usable only from the bot's allowed domains | Any time; old keys can be revoked |
| npm publishing (the kit) | Releasing `@replyo/client` and `@replyo/react` (Phase 3) | npm trusted publishing from GitHub Actions (OIDC): no long-lived token | Per release |
| Order API secrets (one per business) | Signing Replyo's calls to a business's own order API (D-048) | Database, envelope-encrypted; shown to the owner once | On suspicion or on a schedule |
| Dev bot tokens | Local testing from your phone | `.env` only, never committed. Only the one-off migrate container reads them; the worker uses the encrypted copy in the database | Any time, in @BotFather |
| LLM API key | AI calls | `.env` → Secrets Manager | Every 90 days |
| Auth secret | Session signing; the key that encrypts two-step secrets and backup codes (D-107) | `.env` → Secrets Manager | Yearly (logs everyone out, and two-step sign-in must be set up again) |
| Token master keys (`ENCRYPTION_KEYS`) | Encrypting the data keys that encrypt tenant tokens (D-044) | `.env` locally → AWS KMS (Phase 7) | Add a new version, re-encrypt tokens, then retire the old key |
| Identity-hash pepper (`IDENTITY_HASH_PEPPER`) | Keyed hashes of customer identities (Telegram user IDs, phone numbers) for opt-outs and erasure records | `.env` → Secrets Manager, versioned | Only with a planned re-hash (would break opt-out matching) |
| Database passwords | DB access | Secrets Manager (managed rotation) | Automatic |
| Razorpay key and webhook secret | Billing, test mode only (live keys are refused, D-110) | `.env` (`scripts/set-razorpay-keys.sh`, hidden input) → Secrets Manager | Yearly, or on suspicion in Razorpay's dashboard |
| SMTP credentials (in `SMTP_URL`) | Owner emails: new leads, waiting handoffs (Phase 5) | `.env` → Secrets Manager | On suspicion |
| Shopify app credentials (client ID and secret, or a legacy token) | Order lookups (Phase 5) | Database, envelope-encrypted and bound to the connector's row; entered hidden (`scripts/connect-shopify.sh`) | On suspicion: rotate in Shopify, then reconnect |

**Envelope encryption (D-044):** each token is encrypted with a fresh data key (AES-256-GCM);
the data key itself is encrypted by the master key (from `ENCRYPTION_KEYS` locally, KMS in
production); we store ciphertext + encrypted data key + `key_version`. Each ciphertext is bound
to its own row (`telegram_bots.token:<channel_id>`), so a token copied into another business's
row fails to decrypt. The public development key and pepper are refused in production.
Tokens are decrypted only inside the worker when needed, never logged, and never sent to the
browser (the dashboard only shows "Connected", since when, and the bot's @username).

## 7. Privacy — India's DPDP Act

*Not legal advice. Built to the Act and the DPDP Rules 2025 (notified Nov 2025, phased in over
12–18 months). Get a lawyer's review before launch.*

### 7.1 Who is who

- Each **business** (tenant) is the **Data Fiduciary** for its customers' data — it decides why
  the data is used.
- **Replyo** is the **Data Processor** for that data: it processes it on the business's
  instructions, under a contract (a Data Processing Agreement in our terms, Phase 6).
- Replyo is the Data Fiduciary for its own users' data (owners' and agents' accounts).

### 7.2 Duties and how Replyo supports them

| Duty (simplified) | Whose duty | How Replyo supports it |
|---|---|---|
| Lawful basis | Business | The customer starts the chat to get support — data voluntarily given for that purpose. Short notice + link in the first reply. On Telegram, explicit one-tap consent before any AI processing (§7.7) |
| Notice | Business | WhatsApp: the first AI reply to a new contact ends with: "AI assistant for {business}. Privacy: {link}. Reply STOP to opt out." (configurable; part of the reply, not an extra paid message). Telegram: the reply to `/start` is the notice, with an "Agree & continue" button |
| Purpose limitation | Both | Data used only to answer support questions — no marketing, no profiling, no model training |
| Data minimisation | Replyo | Only needed fields; card numbers never stored; sensitive IDs masked in logs, analytics and AI input |
| Accuracy and correction | Business | Agents can correct contact details (audited) |
| Storage limitation | Business (Replyo enforces) | Retention settings + nightly purge (§7.4) |
| Security safeguards | Both | Encryption, access control, masking, logs kept ≥ 1 year, backups, processor contract |
| Breach notification | Business (Replyo assists) | Replyo tells affected businesses immediately and supports the Board report within 72 hours (§8) |
| Withdraw consent / opt out | Customer | STOP / START keywords; Telegram `/stop`, `/start` or blocking the bot; dashboard toggle |
| Erasure | Customer | "Delete my data" in chat (Telegram: `/delete_my_data`), with confirmation, or via the business; done within 72 hours, usually minutes |
| Access to a summary of their data | Customer | Admin exports the contact's data from the dashboard |
| Grievance redressal | Business | Business contact in the notice; ticket created on complaints |
| Children's data | Business | No tracking or profiling by Replyo; guidance for coaching businesses (§7.6) |
| Processor contract | Replyo | Data Processing Agreement in the terms (Phase 6) |
| Cross-border transfer | Both | Stored data stays in Mumbai; LLM calls may be processed abroad (allowed unless the government restricts that country); messages also pass through Meta's or Telegram's servers — the app the customer chose; disclosed in the notice |

### 7.3 Customer rights — the actual flows

**Opt-out (STOP)**
1. The customer sends exactly `STOP` (or `UNSUBSCRIBE`, `बंद करो`, `band karo`, …) as the whole
   message — any case, punctuation ignored — or `/stop` on Telegram. "My tracking stopped" is
   **not** an opt-out (EC-J02). Blocking the bot on Telegram also stops all messages (EC-N15).
2. Code (not the AI) marks the contact opted out and stores a keyed hash in `opt_outs`.
3. One confirmation: "You won't get automated replies from {business}. Send START to turn them back on."
4. The AI stays silent for this contact; if they write again, the chat goes to the human inbox.
5. `START` (Telegram: `/start`, then "Agree") reverses it.

**Delete my data**
1. The customer sends "DELETE MY DATA" (or a Hindi/Hinglish variant, or `/delete_my_data` on
   Telegram), or the AI recognises the request and offers this flow.
2. Reply with two buttons — "Delete everything" / "Cancel" — saying it can't be undone. On
   Telegram the buttons carry a random single-use nonce that expires in 30 minutes.
3. On "Delete everything" (within 30 minutes): record the request (keyed hash only) and send
   "Your data will be deleted shortly. This is our last message about it."
4. The `process-erasure` job deletes: messages, media in S3, the contact, conversation summary
   and personal fields of sessions, ticket text, notes, knowledge-gap examples, raw webhook
   events containing the customer's number or Telegram ID, consent records, and Redis keys. It
   keeps analytics counts (no personal data) and the keyed hashes in `erasure_requests` (plus
   `opt_outs` if they had opted out). If a Telegram customer had shared a verified phone, the
   erasure also covers this business's WhatsApp contact with the same phone — the confirmation
   message says so (EC-O03).
5. The business sees "Customer data erased on {date}" in its audit log.
6. Target: minutes. Promise: within 72 hours. Backups expire within 14 days; after any restore,
   the erasure log is re-applied before the system goes live again.

The business can start the same erasure from the dashboard (e.g. after a phone call).

**Access and correction:** "What data do you have about me?" → handoff; an admin exports the
contact's data from the dashboard and shares it. Corrections are made by agents and audited.

### 7.4 Retention defaults

| Data | Default | Why |
|---|---|---|
| Raw webhook events (both apps) | 14 days | Debugging and replay; they contain personal data |
| Messages and media | 12 months (business can pick 3/6/12/24); clinics 6 months | Support history; the business decides as fiduciary |
| Contacts | Until erasure, or 12 months after their last message | |
| Consent records (time + notice version) | As long as the contact exists | Prove consent (Telegram terms, DPDP) |
| Tickets | 24 months, then text removed | Support records |
| `llm_runs` (no message text) | 12 months | Cost and quality analytics |
| Debug prompt/response captures (masked) | Off by default; 7 days when on | Troubleshooting |
| Application logs (masked, no content) | 30 days searchable + archive to 1 year | DPDP Rules: keep processing logs at least 1 year |
| Audit logs | At least 1 year | Accountability |
| Erasure log and opt-out list (keyed hashes) | While the business is active | Prove compliance; keep honouring opt-outs |
| Backups | 14 days rolling | Disaster recovery; erasure re-applied after any restore |
| Analytics rollups (no personal data) | Kept | Counts only |

### 7.5 Data-minimisation choices

- Card numbers are redacted **before** storage — we never hold them.
- Phone numbers are never sent to the LLM; tools get them from the server.
- Logs and queue jobs contain IDs only.
- Raw webhook payloads (which contain personal data) live 14 days.
- Analytics hold counts and masked examples, not conversations.
- Orders are fetched live from Shopify and never copied into AI search.
- On Telegram we request only the update types we use (`allowed_updates`), never fetch profile
  photos, and get a phone number only when the customer taps to share it — and only when an
  order lookup needs it.

### 7.6 Special cases

- **Children:** coaching institutes may chat with students under 18. DPDP requires verifiable
  parental consent for children's data and bans tracking and targeted advertising aimed at them.
  Replyo does no tracking or profiling; coaching businesses get a clear note during onboarding;
  consent remains the business's responsibility.
- **Leads (lead-capture bots, Phase 5):** the bot asks for a name and phone only after a
  consent line that says how they'll be used, and only once. The consent text's version is
  stored with each lead; leads are deleted on erasure and by retention, and never used for
  anything but the owner's follow-up.
- **Health information (clinics, or any bot with health topics switched on):** treated as extra sensitive — 6-month default retention, no
  medical advice from the AI, agents limited to assigned chats by default.
- **Cross-border:** stored data stays in Mumbai. LLM API calls may be processed abroad — allowed
  unless the government restricts that destination — and disclosed in the privacy notice. The
  LLM provider is chosen for no-training terms (D-011). Messages travel through Meta's or
  Telegram's servers because that's the app the customer chose; Replyo's copy stays in Mumbai.

### 7.7 Platform terms (Telegram and Meta)

The apps' own rules are part of our compliance surface: breaking them can get a business's bot or
number banned. *Our reading as of 24 Nov 2026 — re-checked every phase and reviewed by a lawyer
before launch.*

| Platform rule | How Replyo meets it |
|---|---|
| Telegram: every bot needs an easily found privacy policy (Telegram's standard bot policy applies only if it fits — ours doesn't) | Replyo generates a privacy page per business; onboarding asks the owner to set it in @BotFather; it's linked in the `/start` notice, the bot description and `/privacy` |
| Telegram: store only what's needed; delete data when it's no longer needed or when asked | `allowed_updates` limited; no profile photos; retention purge (§7.4); `/delete_my_data` (§7.3) |
| Telegram: no use of user data for AI products without explicit, revocable consent | One-tap "Agree & continue" before any LLM call; recorded with the time and notice version; `/stop` withdraws it; no training on chats (D-037) |
| Telegram (bots on business accounts — a later feature): chats may not go to third-party APIs without the user's permission | The same consent gate applies when Business connections arrive (D-032) |
| Meta: general-purpose AI assistants are banned on the WhatsApp Business API | Business-scoped bot; alert on the `general_purpose_ai` category (D-030) |
| Meta: business-initiated messages need opt-in and approved templates | No bulk or marketing sending in the MVP; outside the 24-hour window, agents can only send templates |

## 8. Incident response

1. **Detect** — alarms, Sentry, reports from businesses or customers, unusual audit-log activity.
2. **Contain (first hour)** — rotate affected secrets; revoke tokens and sessions; switch off the
   affected feature (global AI kill switch, per-business AI off, ingestion off); block attacker
   IPs in the WAF; preserve evidence (logs, snapshots).
3. **Assess** — which businesses, which data, how many people, since when. Audit logs and
   correlation IDs make this answerable.
4. **Notify** — affected businesses immediately (as fiduciaries they inform their customers and
   the Board; we give them the facts). For data Replyo controls (our users): inform the Data
   Protection Board without delay, send the detailed report within 72 hours, and tell affected
   users in plain language.
5. **Recover and learn** — fix the cause, add a test that would have caught it, write a blameless
   postmortem, update these docs.

**Runbooks (written in Phase 7):** Meta token expired or revoked · Telegram bot token leaked or
webhook hijacked · a secret API key leaked · LLM provider outage · queue backlog · Redis failover · database failover and
restore · suspected data breach · leaked secret · WhatsApp number restricted by Meta · Replyo
unreachable for more than 24 hours (Telegram drops older updates).

## 9. Security testing plan

| What | When | How |
|---|---|---|
| Webhook (both channels), queue and tenant-isolation suites | Every pull request | Vitest against real Postgres + Redis |
| Channel-adapter contract suite | Every pull request | The same cases run against the WhatsApp and Telegram adapters (fake APIs) |
| Token-redaction tests | Every pull request | A Telegram token placed in URLs, errors and log calls never reaches log output or a Sentry event |
| RLS schema test | Every pull request | Checks the database catalog |
| Authorisation matrix | Every pull request | Every role × every route |
| SSRF and upload suites | Every pull request | Vitest |
| Web chat and kit suite | Every pull request (from Phase 3) | Forged and expired identity tokens, domains that aren't allowed, secret keys from browsers, XSS strings, limits, live-event resume — Vitest, Testing Library and Playwright |
| Secret scan | Every pull request | gitleaks |
| Dependencies | Every pull request + weekly | Dependency review, `pnpm audit`, Dependabot |
| Static analysis | Weekly + pull requests | CodeQL |
| Container scan | Every image build | Trivy |
| AI safety evals | Every prompt or model change | `evals/` (injection, leakage, off-topic, medical) |
| Dynamic scan | Before production, then monthly | OWASP ZAP baseline against staging |
| Manual review | End of Phases 3, 5 and 6 | OWASP ASVS Level 2 (relevant sections) |
| Restore drill | Phase 7, then quarterly | Restore staging from backup, re-apply the erasure log, time it |
| Key rotation drill | Phase 7 | Rotate the Meta app secret, a Telegram bot token and webhook secret, a bot's identity secret and secret API key, and the LLM key without downtime |

## 10. Phase 4: the builder dashboard (track C)

Added 25 Nov 2026 with the dashboard (D-070 – D-077). Threats in track C's block, then what
the §5 checklist now has behind it.

| ID | Threat | Defence | Phase | Test |
|---|---|---|---|---|
| T-70 | A stolen session (a copied cookie, a database read) | `HttpOnly`, `SameSite=Lax`, signed cookie, `Secure` in production; the token never in a response body; 24 h idle, 14 days at most; sign-out, password change, reset and removal end sessions at once; Better Auth keeps session tokens in Postgres, so database access stays least-privilege (T-22) | 4 | Auto |
| T-71 | A forwarded or intercepted invitation link | Secret after `#` (never sent to a server or in a `Referer`); only its SHA-256 stored; 7 days, once; bound to the invited address: someone with a login must be signed in as it, a new person sets a password for exactly it | 4 | Auto |
| T-72 | Climbing roles: an admin making themselves or others owners, an agent changing settings | One permission table checked on every route, after the session and before the body is read; admins can't invite, change or remove owners; an account always keeps an owner; the role is read again on every request | 4 | Auto (role × route matrix) |
| T-73 | Someone else deletes a person's data, or a forged tap does | Code handles it, never the AI; the person confirms; Telegram buttons carry one random nonce that works once, for 30 minutes, only for the person it was sent to; the dashboard needs owner or admin, a typed confirmation, and writes the audit log | 4 | Auto |
| T-74 | Erasure misses data in a table another track adds | Contract 5: tables link to a contact or conversation with `ON DELETE CASCADE`; a test fails if any foreign key to `contacts` or `conversations` neither cascades nor clears | 4 | Auto |
| T-75 | A bot token or WhatsApp secret leaks through the builder | Typed into password fields, cleared as soon as it's sent, never returned, logged or written to the audit log (a test searches the logs for it); stored envelope-encrypted (D-044); WhatsApp's verify token is shown once and only its hash is kept | 4 | Auto |
| T-76 | Cross-account reads through the dashboard API or its WebSocket | The account comes from the session and the role from RLS on every request; other accounts' IDs answer `404`; the WebSocket's rooms are chosen by the server from the session; the only cross-account reads are narrow `SECURITY DEFINER` functions revoked from `PUBLIC` | 4 | Auto |
| T-77 | Brute force and email flooding through the public routes | Per-IP limits on sign-in, resets, invitations and privacy pages; per-address lockouts after failed sign-ins (1 → 60 minutes), each attempt counted atomically before its password is checked, so parallel bursts get nothing extra; "change password" guesses count the same; three reset emails an hour per address; one answer for every failure | 4 | Auto |
| T-78 | Someone takes over a bot's old privacy link (a renamed or deleted bot's handle reused by another account), so its customers read another business's notice and contact | A handle can't change once people may have the link: the bot has been live (it can't become a draft again), connected to Telegram or WhatsApp, or talked to anyone outside its team (D-119); a deleted bot keeps its row and handle for good; deleted bots' privacy pages answer `404` | 4 | Auto |
| T-79 | An admin quietly cancels or downgrades an owner's invitation by re-inviting the address | Only owners may replace or cancel an owner invitation; every replaced invitation is written to the audit log | 4 | Auto |
| T-100 | The builder's test chat used to reach a bot before it is live, or by someone outside the team | Only the dashboard's API starts a test session (signed in, owner or admin, CSRF and Origin checked); the session is pinned to the dashboard's origin; only `test:` contacts skip the draft and web-off checks, and the public API can't make one (visitors are always `visitor:`, signed-in users `user:`) | 4 | `chat.int.test.ts`, `dashboard/web.int.test.ts` |
| T-101 | A secret key or identity secret leaks through the dashboard | Returned once, when made, with `Cache-Control: no-store`; afterwards only a label like `sk_…x7Qa`; owners only; every key made or revoked and every secret made goes to the audit log | 4 | `dashboard/web.int.test.ts` |
| T-102 | The script tag's install check used to reach the internal network (SSRF) | The same SSRF-safe fetcher as website content: public addresses only, ports 80 and 443, every redirect re-checked, 2 MB, 8 s; 10 checks a minute per person; the answer is a verdict, never the page | 4 | `dashboard/web.int.test.ts` |
| T-103 | Two people answer one customer at once, or someone takes a chat over from another | A claim locks the chat: exactly one person wins and the other is told who has it; only owners and admins give a chat to someone else, and only to a member of the same account | 5 | core `inbox.int.test.ts`, `dashboard/inbox.int.test.ts` |
| T-104 | A browser notification shows a customer's name or words on a locked screen | Notifications say only "A customer is waiting", nothing from the chat | 5 | review (`apps/dashboard/src/pages/inbox.tsx`) |
| T-105 | Leads (personal data given for one stated purpose) seen or exported by everyone on the team | Owners and admins only (`leads:read`); the CSV is a download with `no-store`, and cells that would run as spreadsheet formulas are defused (T-86) | 5 | `dashboard/inbox.int.test.ts` |
| T-106 | A customer's file used against the team: an HTML page or SVG that runs script in the dashboard, a huge file, or our WhatsApp token sent to some other host | Only JPEG, PNG, WebP and GIF whose bytes match are shown as pictures; everything else is an attachment with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`; 20 MB at most, counted while reading; file names reduced to letters, digits and a few marks; WhatsApp downloads only from Meta's file host; nothing is stored | 5 | core `media.int.test.ts`, `dashboard/inbox.int.test.ts` |
| T-107 | Open sign-up abused: learning who has an account, mass sign-ups, unconfirmed addresses used to spam | One `202` for new and taken addresses (the owner of a taken one is emailed instead); no sign-in until the address is confirmed; Cloudflare Turnstile from an address's fourth sign-up in an hour, 20 an hour at most; 3 accounts of their own per person; Better Auth's log lines have addresses masked | 6 | `dashboard/sign-up.int.test.ts`, `auth.int.test.ts` |
| T-108 | A leaked password signs someone in; private answers (backup codes, a two-step secret, customers' chats) kept in a browser's cache or a proxy | Optional two-step sign-in: the right password makes no session until an app's code or a backup code; five codes per sign-in, ten wrong in a row lock it for 15 minutes; both secrets encrypted in the database; an email whenever it is turned on or off; every dashboard API answer is `Cache-Control: no-store` | 6 | `auth.int.test.ts`, `dashboard/two-step.int.test.ts` |
| T-110 | A stolen session or a mistake used to take every customer's data, or to wipe the account | Owners only, after confirming it's them; every owner is emailed and the audit log keeps who; deleting waits 30 days (the bots stop at once) and the database deletes only accounts past their date; the export holds only listed columns, never secrets | 6 | core `account-lifecycle.int.test.ts`, `dashboard/account-lifecycle.int.test.ts` |
| T-111 | Replyo's own operators: a stolen admin login, or an insider looking around unseen | No admin pages: commands only, as the operator role; `--as` and a reason; every use, reading too, logged append-only (the app can't read the log); owners emailed and the account's audit log says "Replyo" | 6 | migrate `admin.int.test.ts` |
| T-112 | Insights and ratings misused: a visitor rating other chats' answers or flooding ratings; a spreadsheet running a customer's text from an export | Ratings only on the AI's answers in the visitor's own session, 30 a minute; one per answer. Insights for owners and admins only; CSV cells that start like formulas get a quote in front (T-86) | 6 | `chat.int.test.ts`, `dashboard/insights.int.test.ts` |
| T-109 | A stolen session cookie used to dig in: make the thief an owner, turn two-step sign-in off, make new backup codes; or guess codes freely while signed in | "Confirm it's you" on each of these: the password again, plus a code when two-step sign-in is on; wrong passwords count toward the sign-in lock-out; ten codes an hour per person; turning two-step sign-in on or off replaces the session | 6 | `dashboard/two-step.int.test.ts` |

**The §5 checklist, as of Phase 4** (the boxes above are left for the merge; this is what now
has code and tests behind it):

- *API and dashboard:* strict input schemas, unknown fields refused · tenant from the session,
  `404` for other accounts' IDs · role checks in one place, tested as a role × route matrix ·
  `HttpOnly` / `Secure` / `SameSite=Lax` cookies, a new session on every sign-in · CSRF token +
  Origin check on every change · WebSocket Origin check · generic errors to clients · customer
  content rendered as text, links only `http`/`https` with `rel="noopener noreferrer"`. The
  dashboard and API share one origin, so no CORS is needed (D-072). The nginx CSP has no inline
  scripts and `frame-ancestors 'none'`.
- *Authentication:* scrypt (Better Auth) · reset tokens single-use, 30 minutes, stored hashed ·
  growing lockouts, one generic message · server-side sessions, 24 h idle, 14 days at most ·
  removing a member ends their sessions and sockets at once. Email verification: an invitation
  link proves the address. Not yet: re-authentication for dangerous actions (deleting the
  business, exporting all data, transferring ownership — none exists yet) and 2FA (Phase 6).
- *Database:* `audit_logs` is append-only for the app role.
- *Erasure (§7.3):* as written, through one job (D-075). Redis never held anything personal
  (job data and keys are IDs), and no customer media is stored yet (Phase 5), so the database
  is the whole of it.
- *Found by track C, fixed at the merge (migration 0017):* the narrow lookups from migrations
  0002–0009, 0011 and 0016 were executable by `PUBLIC` (PostgreSQL's default for new
  functions, which `ALTER DEFAULT PRIVILEGES IN SCHEMA` can't revoke), so the ops role could
  call them despite the `REVOKE … FROM replyo_ops` lines. 0017 takes `PUBLIC` away from every
  function the migrator made and from the ones it makes later (a global default privilege).
  `packages/db/test/grants.int.test.ts` checks the catalog: no function runs for `PUBLIC`, and
  every lookup across accounts runs for the app role and is refused for ops.
