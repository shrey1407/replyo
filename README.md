# Replyo

**Every question, answered.** Build an AI chatbot from your own content — a Q&A bot, customer
care, lead capture, or one from scratch — and put it anywhere: a website, a shareable link,
Telegram, WhatsApp, or inside your own app with a ready-made React kit.

Replyo is open source under the MIT license (the `LICENSE` file arrives before the repo goes
public; [D-046](docs/DECISIONS.md)).

> Status: **Phase 1 done.** Telegram and WhatsApp messages come in, are saved and
> deduplicated, and get AI replies through a send queue, with a reconciler that re-queues
> anything stuck. Today each demo business has one bot. Next: accounts with many bots, each
> answering from its own content (Phase 2); then the developer kit and web chat (Phase 3), the
> builder dashboard (Phase 4), and customer-care and lead-capture skills (Phase 5).
> The plan, architecture, security model and design decisions live in [docs/](docs/PLAN.md).

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop, OrbStack or Colima).

```bash
docker compose up --build
```

That's it: no keys and no `.env` file needed. It builds the images, creates the database
roles, applies migrations, seeds two demo businesses and starts everything:

| Service       | URL                          | What it is                                                |
| ------------- | ---------------------------- | --------------------------------------------------------- |
| api           | http://localhost:3000/readyz | Webhooks, REST API, WebSocket (grows from Phase 1)        |
| dashboard     | http://localhost:5173        | React app (placeholder until Phase 4)                     |
| mock-channels | http://localhost:4010        | Fake WhatsApp and Telegram APIs for development and tests |
| mailpit       | http://localhost:8025        | Catches every email the app sends                         |
| PostgreSQL    | 127.0.0.1:55432              | PostgreSQL 17 + pgvector                                  |
| Redis         | 127.0.0.1:56379              | Queues and caches                                         |

Every port is bound to 127.0.0.1, so nothing is reachable from your network. PostgreSQL and
Redis use 55432 and 56379 rather than the standard ports, so Replyo runs next to a PostgreSQL
or Redis you may already have.

Stop everything with `docker compose down` (add `-v` to also delete the local data).

### See it work

With the stack up, play a customer on the fake Telegram (needs Node.js 24):

```bash
pnpm demo
```

The demo:

- sends `/start` and taps "Agree";
- asks questions, and delivers one message 5 times;
- triggers Telegram's flood control;
- writes to the second business;
- sends STOP;
- forges a webhook.

It prints every reply and checks each result. `pnpm demo --crash` also kills the worker in
mid-chat, to show that nothing is lost. Without pnpm, run `node scripts/demo-telegram.mjs`.

WhatsApp is always the fake locally (a real WhatsApp number needs a verified business), so this
one works whatever Telegram is set to:

```bash
pnpm demo:whatsapp
```

## Talk to your bot on real Telegram

1. In Telegram, open **@BotFather**, send `/newbot` and follow the steps. Make a bot just for
   development; never reuse a bot that a deployed Replyo uses.
2. Put the token in `.env` (create the file if needed; it is git-ignored). Never paste a token
   into a chat, a screenshot or a commit.

   ```dotenv
   DEV_TELEGRAM_BOT_TOKENS=<token from BotFather>
   TELEGRAM_API_BASE_URL=https://api.telegram.org
   ```

   Or let `bash scripts/set-dev-bots.sh` write these lines: it asks for two tokens (Demo
   Store's, then Demo Clinic's) without showing them on screen.

   A second token, after a comma, becomes the second demo business's bot. With only one, Demo
   Clinic keeps its fake bot, which real Telegram rejects: the worker pauses it (one
   "Telegram rejected the bot token" log line naming `@mock_…_bot`), and it comes back when
   you switch to the fake again.

3. Restart the stack. The seed connects your bot to Demo Store, and the worker starts polling
   it, so no public URL or tunnel is needed:

   ```bash
   docker compose up -d --build --wait
   ```

4. Message your bot from your phone: send `/start`, tap **Agree & continue**, then ask
   anything. Without an LLM key, replies come from the free mock AI and start with
   "(mock AI)" — see "Real AI replies" below.

To go back to the fake Telegram, remove both lines from `.env` and run step 3 again.
`pnpm demo` plays a customer on the fake Telegram, so it needs this fake mode.

## Real AI replies

Out of the box the AI is a free mock: replies start with "(mock AI)" and repeat the question.
For real answers, in your customer's language:

1. Create an API key at platform.openai.com, and set a monthly spend limit there first.
2. Save it to `.env`. The key is typed hidden, so it never shows on screen or in shell history:

   ```bash
   bash scripts/set-llm-key.sh
   ```

3. Restart the worker:

   ```bash
   docker compose up -d --wait
   ```

The default model is `gpt-5-mini` (`LLM_MODEL_ANSWER` in `.env` changes it); a smaller one,
`gpt-5-nano` (`LLM_MODEL_UNDERSTAND`), rewrites each question for search first. Content read in
by the mock is embedded again with the real model automatically, a few sources a minute. Every
call is recorded in the `llm_runs` table with its tokens and cost — never the text. Each bot
stops answering for the day once its conversations cost US$2 (`pnpm replyo bot:set <handle>
--budget 5` changes it).

## Teach a bot its content

Each bot learns from its own content: text, Q&A pairs, files (PDF, Word, CSV, text, Markdown)
and websites, and answers from it, saying "I'm not sure" when the answer isn't there. The demo
bots come with some content already (a clothing store's policies, a clinic's timings and
fees), so you can ask them on Telegram straight away. Until the dashboard arrives, you manage
content from the command line (D-055):

```bash
pnpm replyo bots
```

```bash
pnpm replyo content:file demo-clinic ./clinic-guide.pdf
```

```bash
pnpm replyo content:faq demo-store --question "Do you ship abroad?" --answer "Not yet, only within India."
```

```bash
pnpm replyo content:url demo-store https://your-shop.example
```

```bash
pnpm replyo content:list demo-store
```

- Each command saves the content, has the worker read it (cut into pieces, each with an
  embedding for meaning search) and waits for the result: `Ready: 12 pieces`, or a reason it
  failed, such as a scanned PDF.
- More commands: `content:text` (a text or Markdown file), `content:resync` (read again; free
  if nothing changed), `content:remove`, `bot:create`, `bot:set` (type, language, contact,
  instructions). The list is at the top of [scripts/replyo.mjs](scripts/replyo.mjs).
- With the mock AI, embeddings are made locally for free. With a real key, `text-embedding-3-small`
  costs about $0.02 per million tokens — a 50-page PDF is well under a cent.
- After pulling new code, rebuild first: `docker compose build migrate`.

Try a question without Telegram, and see what search found and which pieces the answer used:

```bash
pnpm replyo ask demo-clinic "how much does a consultation cost?"
```

Questions a bot couldn't answer collect on its gap list, most asked first. Answering one turns
it into a Q&A pair:

```bash
pnpm replyo gaps demo-store
```

```bash
pnpm replyo gaps:answer demo-store <gap-id> --answer "Yes, we ship to Nepal in 7-10 days."
```

## Measure the answers

`pnpm eval` asks the two demo bots 163 golden questions — in English, Hinglish and Hindi,
including prompt-injection attempts, health questions and things the content doesn't cover —
and reports pass rates by category, language and bot. It needs `docker compose up -d postgres`
and uses the test database. With the mock AI it mostly checks search; with a real key
(see "Real AI replies"), it's the real score, and costs a few US cents.

## Skills: tools, orders and leads

Customer-care and lead-capture bots get **tools** (Phase 5): instead of only writing a reply,
the AI can ask Replyo to look something up or act — the opening hours, a support ticket, a
person to take over. Replyo checks every request, runs it with the customer's verified identity
(never one the AI picked), and gives the result back. A bot only gets the tools its skills
switch on ([D-050](docs/DECISIONS.md), [D-080](docs/DECISIONS.md)).

Opening hours (the demo bots come with some), in the bot's time zone, with holidays and
special days:

```bash
pnpm replyo hours:set demo-store --week "mon-fri 10:00-19:00; sat 10:00-14:00; sun closed" --holiday 2026-11-08=Diwali
```

```bash
pnpm replyo hours demo-store
```

Tickets the AI raised for customers (until the team inbox, after Phase 4):

```bash
pnpm replyo tickets demo-store
```

`pnpm replyo ask demo-store "are you open on sunday?"` shows which tools an answer used.

### Orders: "where's my order?"

Order tools only ever show the person chatting their own orders: the WhatsApp sender's number,
the phone a Telegram customer shares with **one tap** on "Share my phone number", or the user
the owner's site vouches for on the web. Never a number someone types
([D-015](docs/DECISIONS.md), [D-082](docs/DECISIONS.md)). An account reads its orders from one
of three places:

- **An order CSV.** Try it on Telegram: copy
  [test/fixtures/skills/orders.csv](test/fixtures/skills/orders.csv), put your own Telegram
  phone number on an order, then:

  ```bash
  pnpm replyo orders:import demo-store ./orders.csv
  ```

  Ask the bot "where is my order?", tap **Share my phone number**, and it answers with your
  order. Customers are kept only as keyed hashes of their phone and email
  ([D-083](docs/DECISIONS.md)); orders never go into the search index.

- **Shopify.** Create an app for your store in Shopify's Dev Dashboard with `read_orders`,
  `read_customers` and access to customers' phone and email (an older custom app's
  `shpat_…` token works too), install it, then:

  ```bash
  bash scripts/connect-shopify.sh demo-store your-store.myshopify.com
  ```

  It asks for the credentials hidden, checks them with Shopify and stores them encrypted.
  Shopify lets apps read the last 60 days of orders.

- **Your own API.** Expose `GET <base>/orders/<number>` → `{"order": {...}}` (or 404) and
  `GET <base>/orders?phone=&email=&customer_id=&since=` → `{"orders": [...]}`, then:

  ```bash
  pnpm replyo orders:connect demo-store --api https://your-shop.example/replyo
  ```

  Replyo prints a signing secret once. Check it on every request (Node shown; any language
  works):

  ```js
  const body = createHash('sha256').update(rawBody ?? '').digest('hex');
  const signed = `v1:${req.headers['x-replyo-timestamp']}:${req.method}:${req.originalUrl}:${body}`;
  const expected = 'v1=' + createHmac('sha256', SECRET).update(signed).digest('hex');
  // Refuse if the signature differs (timingSafeEqual) or the timestamp is 5+ minutes off.
  ```

  An order has `number`, `status`, `phone`/`email`/`customer_id` (to match the customer), and
  optionally `tracking_url`, `carrier`, `eta`, `items` and `placed_at`. Replyo re-checks every
  answer: the number asked for, and the customer ([D-085](docs/DECISIONS.md)). The sample
  store in [apps/mock-channels](apps/mock-channels/src/sample-store.ts) is a complete example.

`pnpm replyo orders demo-store` shows where an account's orders come from, and whether it works.

### Handoffs and leads

A customer-care bot hands a chat to a person when they ask, when they're upset, when the AI is
unsure twice or hears the same question three times, when a lookup keeps failing, or when the
day's AI budget is used up ([D-086](docs/DECISIONS.md)). The message knows your hours ("a person
will reply here tomorrow at 10:00"), and the agent gets a short AI summary. A lead-capture bot
asks interested people for their name and number — once, under a fixed consent line — and saves
them only when they answer ([D-087](docs/DECISIONS.md)).

Get an email for every new lead, and for any chat that waits 15 minutes (of opening hours) for a
person. Locally the emails land in Mailpit at http://localhost:8025:

```bash
pnpm replyo alerts demo-store --email you@example.com
```

```bash
pnpm replyo handoffs demo-store
```

```bash
pnpm replyo leads:export my-lead-bot > leads.csv
```

The team inbox and the leads list on screen come with the dashboard, after Phase 4.

### Products

```bash
pnpm replyo products:import demo-store ./products.csv
```

Columns are found by their usual names (Name, SKU, Price, Stock, URL, Description; a Shopify
product export works as is); prices like "₹1,299.00" are kept in paise, and bad rows are reported
by row number. The bot's `search_products` tool then answers "any kurtas under ₹1,500?" with
prices from these rows, never from text ([D-084](docs/DECISIONS.md)). The demo store comes with
a small catalog; see `pnpm replyo products demo-store`.

**Plugins** add tools without editing the core ([D-081](docs/DECISIONS.md)): see
[plugins/README.md](plugins/README.md) and the sample, `plugins/delivery-pincode`, which
answers "do you deliver to 560001?".

## Developing with hot reload

You need Node.js 24 and pnpm 10 (`corepack enable` sets up the pinned pnpm version).

```bash
cp .env.example .env
pnpm install
docker compose up -d postgres redis mailpit
pnpm db:setup
pnpm dev
```

- `pnpm db:setup` creates the roles and database, applies migrations and seeds demo data (safe to rerun).
- `pnpm dev` runs api, worker, mock-channels and the dashboard on your machine and restarts them on every change.
- Stop the full Docker stack first if it is running: the ports are the same.

## Tests and checks

```bash
docker compose up -d postgres redis
pnpm test
```

- `pnpm test` runs both suites:
  - **unit:** pure logic, no services needed (`pnpm test:unit`);
  - **integration:** against real PostgreSQL and Redis (`pnpm test:int`). This covers tenant isolation (Row-Level Security), migrations, readiness, the Telegram webhook and poller, the send queue and the whole pipeline on the fake Telegram. Integration tests use their own `replyo_test` database.
- `pnpm lint`, `pnpm typecheck` and `pnpm format:check` cover code quality.
- `pnpm secrets:scan` scans the working tree for secrets with gitleaks.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all of this on every pull
request, plus a full-history secret scan, a dependency audit and a Docker image build.

## How it is organised

```text
apps/
  api/            Express: health, readiness and the Telegram webhook
  worker/         Background jobs: events, AI replies, sends, the reconciler; polls Telegram locally
  migrate/        Database CLI: bootstrap | migrate | seed | status | all | connect-telegram | connect-whatsapp
  mock-channels/  Fake WhatsApp Cloud API + fake Telegram Bot API, with a control API
  dashboard/      React + Vite
packages/
  config/         Environment variables, validated at startup
  observability/  Logger that masks secrets and personal data; Sentry with scrubbing
  db/             SQL migrations, Row-Level Security, withTenant(), schema
  channels/       Channel adapters for Telegram and WhatsApp: parsing, formatting, API clients
  llm/            The AI behind an interface: OpenAI (or any compatible API), a mock, costs
  core/           The pipeline: record updates, process events, consent and STOP, send replies
  crypto/         Envelope encryption for bot tokens; keyed hashes of customer identities
  queue/          BullMQ queues, job options and retry backoff
  shared/         IDs, graceful shutdown, health checks
scripts/          Build script and the Telegram demo
docs/             Plan, architecture, security, edge cases, decisions
```

Each service is bundled into a single file (`apps/<name>/dist/`) and runs on a distroless,
non-root Node image with no `node_modules` and no shell.

## Security basics

- **Configuration comes only from environment variables.** `.env` is git-ignored, and every
  process refuses to start with a missing or invalid value.
- **Logs never contain message text, tokens or full phone numbers.** They are masked before
  anything is written.
- **Bot tokens are encrypted in the database** with a key per token, and each one only
  decrypts in its own row (docs/DECISIONS.md, D-044).
- **The database keeps businesses apart (Row-Level Security).** The api and worker refuse to
  start with a database role that could bypass it.
- **Dependencies get a one-day waiting period after release, and install scripts are blocked**
  unless allowlisted (`pnpm-workspace.yaml`).

The full threat model is in [docs/SECURITY.md](docs/SECURITY.md).

## Troubleshooting

- **"port is already allocated":** another program uses one of the ports above. Change
  `POSTGRES_PORT` or `REDIS_PORT` in `.env`, or stop the other program.
- **Integration tests can't connect:** start the databases with `docker compose up -d postgres
redis`. If you changed the passwords in `.env`, tests read the same variables.
- **Colima users:** run `colima start` before `docker compose up`.
- **The bot doesn't answer:** check `docker compose logs worker`. "this bot has a webhook or
  another poller" means the bot is connected somewhere else, such as a deployed Replyo: use a
  separate dev bot.
- **The seed fails with "DEV_TELEGRAM_BOT_TOKENS is set, so also set
  TELEGRAM_API_BASE_URL=https://api.telegram.org":** add that line to `.env`.
- **Disk full, or Docker says "input/output error":** images and build cache grow with every
  rebuild, so run `docker builder prune -f` now and then. If the disk fills up completely,
  Docker can't even clean up: free some space first, then run `colima restart`.
