# Replyo

**Every question, answered.** Build an AI chatbot from your own content — a Q&A bot, customer
care, lead capture, or one from scratch — and put it anywhere: a website, a shareable link,
Telegram, WhatsApp, or inside your own app with a ready-made React kit.

Replyo is open source under the [MIT license](LICENSE) ([D-046](docs/DECISIONS.md)).

> Status: **Phases 0 to 6 built** (25 Nov 2026). Bots answer from their own content on
> Telegram, WhatsApp and the web: a public chat API, the `@replyo/client` and `@replyo/react`
> developer kit, a one-line script-tag bubble and a shareable link page per bot. The AI can use
> tools: orders, products, opening hours, tickets, handoffs and leads. The builder dashboard
> has open sign-up and two-step sign-in, builds, tests, connects and publishes bots, and has the
> team inbox, leads, insights and costs, plans and billing (Razorpay test mode only), and
> account export and deletion. Replyo runs on your machine and isn't deployed anywhere: a
> production deployment (Phase 7) isn't planned for now. The plan, architecture, security
> model and design decisions live in [docs/](docs/PLAN.md).

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop, OrbStack or Colima).

```bash
docker compose up --build
```

That's it: no keys and no `.env` file needed. It builds the images, creates the database
roles, applies migrations, seeds three demo businesses and starts everything:

| Service       | URL                          | What it is                                                               |
| ------------- | ---------------------------- | ------------------------------------------------------------------------ |
| api           | http://localhost:3000/readyz | Webhooks, the chat API, the dashboard's API and WebSocket                |
| dashboard     | http://localhost:5173        | The builder dashboard (React, served by nginx)                           |
| mock-channels | http://localhost:4010        | Fake WhatsApp, Telegram, Shopify and Razorpay, for development and tests |
| mailpit       | http://localhost:8025        | Catches every email the app sends                                        |
| PostgreSQL    | 127.0.0.1:55432              | PostgreSQL 17 + pgvector                                                 |
| Redis         | 127.0.0.1:56379              | Queues and caches                                                        |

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

1. Create an API key at platform.openai.com (set a monthly spend limit there first), or at
   openrouter.ai (give the key a credit limit). OpenRouter speaks the same API: an `sk-or-…` key
   also points Replyo at OpenRouter, with Claude Haiku 5.5 for answers (the cheapest choice
   here) and OpenAI's `openai/text-embedding-3-small` for search.
2. Save it to `.env`. The key is typed hidden, so it never shows on screen or in shell history:

   ```bash
   bash scripts/set-llm-key.sh
   ```

3. Restart the worker and the api (the api's in-app assistant uses the same AI):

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
fees), so you can ask them on Telegram straight away. Add content in the dashboard (see "Use
the dashboard" below), or from the command line (D-055):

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
- These `pnpm replyo` commands (content, bots, keys, `invite`, `accounts`, `tickets`,
  `leads:export` and the rest) are for your own stack: they reach any account and leave no
  record of who ran them, so they refuse unless `APP_ENV` is `local` or `test`. Anywhere else,
  people use the dashboard, and Replyo's operators the logged `pnpm replyo admin:*` commands
  (see "Operator commands" below).
- With the mock AI, embeddings are made locally for free. With a real key, `text-embedding-3-small`
  costs about $0.02 per million tokens — a 50-page PDF is well under a cent.
- After pulling new code, rebuild first: `docker compose build migrate`.

Try a question without Telegram, and see what search found and which pieces the answer used:

```bash
pnpm replyo ask demo-clinic "how much does a consultation cost?"
```

**Websites stay current by themselves** ([D-122](docs/DECISIONS.md)). Early every Sunday morning
(India time) the worker reads each bot's websites again. Changed pages update the bot, and only
text that changed is embedded again, so a weekly read of an unchanged site costs nothing. If a
page the bot used now answers "not found", the bot stops using it and the account's owners get
one email naming it (locally, in Mailpit). The Content tab shows "Checked weekly" and any pages
that have gone.

Questions a bot couldn't answer collect on its gap list, most asked first. Answering one turns
it into a Q&A pair:

```bash
pnpm replyo gaps demo-store
```

```bash
pnpm replyo gaps:answer demo-store <gap-id> --answer "Yes, we ship to Nepal in 7-10 days."
```

## Use the dashboard

New here? Open **Help** in the dashboard's sidebar: a five-minute guide to your first bot, where
customers can chat, how answers are made, every page, and fixes for the usual surprises. Each bot
also shows its next step at the top (add content → try it and go live → share it) until it is
answering people somewhere.

Or just ask. **Ask Replyo** at the top of the sidebar (⌘K / Ctrl K) opens an assistant: type
"make a Q&A bot called Bakery Help", "add our opening hours: 9 to 6, closed Sunday", "rename it
to Bakery Desk", "put it on myshop.com" or "how do hand-overs work?". It does each step with the same API the buttons use,
in your own session, and moves to the page where it happened, so you see it done. Putting a bot
live or pausing it waits for your yes, and it refuses tokens and keys (those go into their own
forms). It uses the same AI as the bots — the mock until a key is set (D-117).

The dashboard is where owners do everything without code (Phase 4): create a bot from a type,
add its content and watch it being read, make it yours, connect Telegram or WhatsApp, read
conversations, answer the gap list, see costs, manage the team, and export or delete a
person's data. Each bot also gets a public privacy page, at `/privacy/<its handle>`.

A bot's **Publish** page starts with a **test chat**: the kit's own chat panel, which answers
even while the bot is a draft (only your team can reach it; "Start over" clears it). Below it,
**Website, link and app** has the shareable link and its QR code, the websites the bot may run
on, the script tag with a "Check my site" button, the React snippet, API keys (a secret key is
shown once) and the identity secret for logged-in customers.

The **Inbox** has every chat handed to a person: someone asked, the AI wasn't sure, or a
lookup kept failing. Take one, reply (the box says when an app's rules don't allow it, like
WhatsApp after 24 hours), keep notes for the team, then hand it back to the AI or resolve it.
Photos customers send show in the chat; other files download. "Notify me" turns on a
browser notification when someone new is waiting.

Two helpers sit in the reply box ([D-123](docs/DECISIONS.md), [D-124](docs/DECISIONS.md)).
**Saved replies:** owners and admins write the team's stock answers under Inbox → Saved replies,
each with a shortcut; in the reply box, type `/` and the start of one (`/ref` finds `/refund`),
pick it with the arrow keys and press Enter or Tab. One list works for every bot. **Draft with
AI:** the bot writes a reply from its content and the chat so far; check it, change it, send
it — it is never sent by itself and uses no tools. It uses the bot's daily AI budget, not the
plan's AI replies. Insights shows how many drafted replies were sent and how much people changed
them (Replyo keeps that one number, never the draft). **Leads** lists the
details people gave a lead-capture bot, with a CSV download (owners and admins).

**Sign up locally.** Open http://localhost:5173, choose "Create an account", and enter your
name, email and a password: you're signed in at once. Then start your account and follow the
checklist. (To make new people confirm their email with a link first, set
`CONFIRM_SIGN_UP_EMAIL=true` in `.env`; locally that link lands in Mailpit at
http://localhost:8025. D-116.) Or invite yourself as the owner of a new account. With the stack up
(`docker compose up -d --wait`):

```bash
pnpm replyo invite --email you@example.com --new-account "My Shop"
```

Then open Mailpit at http://localhost:8025, open the email "Join My Shop on Replyo", and click
the link: choose your name and a password (10 characters or more), and you're in, at
http://localhost:5173. Next time, sign in there with that email and password; "Forgot your
password?" sends a reset link to Mailpit too.

- To invite more people, use the Team page (owners and admins), or the command line:
  `pnpm replyo invite --email them@example.com --account <account id> --role admin`.
- To manage the demo bots in the dashboard, invite yourself into a demo account: Demo Store is
  `0193a8b0-0000-7000-8000-000000000001`, Demo Clinic `0193a8b0-0000-7000-8000-000000000002`,
  Demo Academy `0193a8b0-0000-7000-8000-000000000003` (`--account <id> --role owner`).
- An invitation link works once, for 7 days, and only for the address it was sent to.
- `pnpm replyo accounts --email you@example.com` lists the accounts someone is in.
- After pulling new code, rebuild first: `docker compose build migrate api dashboard`.

**Your sign-in and your account (Phase 6).** On the Account page: turn on two-step sign-in
(scan the QR code with an authenticator app; save the ten backup codes), download everything
in the account as a ZIP, or delete the account — its bots stop at once, and any owner can keep
it for 30 days. Each of these asks for your password again (and a code, with two-step on).

**Plans and billing (demo prices, Razorpay test mode).** A new account gets a 14-day free trial.
The Billing page shows what it uses and offers two plans; "Choose" opens Razorpay's own page to
pay. Locally that is a fake Razorpay in mock-channels: press "Pay with test card" and come back.
To use your own Razorpay test account instead, run this and type the keys when asked (hidden):

```bash
bash scripts/set-razorpay-keys.sh
```

Live keys are refused: no real money ever moves. The demo accounts are on a plan given by
Replyo and never billed.

**Insights and costs.** Insights shows how the bots are doing — conversations, how many the
AI handled alone, handoffs, first-reply and pickup times, top questions, unanswered ones,
leads, and 👍/👎 from the web chat — per bot and app, with what each number means. Costs shows
the AI in US$ and WhatsApp in ₹. Both download as CSV. WhatsApp's rupee prices are copied by
an operator from Meta's INR rate card (`pnpm replyo admin:wa-rate …`); until then charged
messages are counted, not priced.

**Operator commands.** Replyo's own operators work from the command line only, as the
operator database role; every use is written to a log nobody can change (D-109):

```bash
pnpm replyo admin:accounts --as you
pnpm replyo admin:usage --as you --account <account id>
pnpm replyo admin:suspend --as you --account <account id> --reason "why"
pnpm replyo admin:two-step-off --as you --email them@example.com --reason "how you checked"
```

**Connect Telegram from the dashboard.** Open a bot → Publish, follow the @BotFather steps, and
paste the token into the password box. Locally the worker long-polls Telegram, as for the demo
bots. The token is used once, kept encrypted, and never shown again. Then press "Go live": a
new bot starts as a draft that saves messages but doesn't answer.

**Delete a person's data.** People can ask themselves — `/delete_my_data` on Telegram, "delete
my data" on WhatsApp — or an owner or admin can do it from the conversation ("Delete their
data"). Either way it's gone within a minute, and the audit log says so.

**Without Docker: the dashboard's own stack.** This runs the dashboard (3200), api (3201), fake
Telegram and WhatsApp (3202) and worker (3203) from source, against a separate test database
and Redis database 12. It needs PostgreSQL, Redis and Mailpit, where its emails go:
`docker compose up -d postgres redis mailpit`.

```bash
pnpm --filter @replyo/dashboard stack
```

Invite yourself into it (the link goes to Mailpit, and opens http://127.0.0.1:3200):

```bash
pnpm --filter @replyo/dashboard invite --email you@example.com --new-account "My Shop"
```

The end-to-end test starts this stack itself, on a fresh database:

```bash
pnpm --filter @replyo/dashboard e2e
```

The first run needs a browser for Playwright: `pnpm --filter @replyo/dashboard exec playwright install chromium`.

## Measure the answers

`pnpm eval` asks Demo Store and Demo Clinic 173 golden questions — in English, Hinglish and Hindi,
including prompt-injection attempts, health questions and things the content doesn't cover —
and reports pass rates by category, language and bot. Demo Store answers with its tools, like the
seeded one (its demo hours, catalog and orders), chatting as a customer whose login vouched for
her; ten questions only a tool can answer (an order's status, someone else's order, a price,
stock, the hours) must also call the right tool. It needs `docker compose up -d postgres`
and uses the test database. With the mock AI it mostly checks search; with a real key
(see "Real AI replies"), it's the real score, and costs a few US cents. To chase a flaky answer,
ask fewer questions more often: `--bot store`, `--category not_in_content`, `--only "alter"`,
`--repeat 5`; `--no-tools` runs Demo Store without its tools, to compare; `--verbose` shows every
answer.

## Chat on the web: the chat API

Any website, app or server can chat with a bot through the chat API (`/v1`, on the api at
http://localhost:3000). Messages take the same path as Telegram's: saved, queued, and answered
by the same AI, with replies arriving live over Server-Sent Events. First give the bot a key and
say which websites may use it:

```bash
pnpm replyo keys:create demo-store --type publishable
```

```bash
pnpm replyo web:origins demo-store --add http://localhost:3100
```

- A **publishable key** (`pk_…`) is public: it goes in web pages and apps, can only start chats
  with its bot, and browsers may use it only on the allowed origins.
- A **secret key** (`sk_…`, `--type secret`) is for your servers. It is shown once; a request that
  carries one from a browser is refused, and the key is flagged as leaked.
- **Logged-in users:** `pnpm replyo identity:rotate demo-store` prints an identity secret (once).
  Your server signs a short JWT with it — `{ sub: user.id, email, phone, exp }`, HS256, at most an
  hour — and the chat knows the user on every device, with their email and phone as verified.
- `pnpm replyo keys demo-store` lists keys and secrets; `keys:revoke`, `web:off` and `web:on` do
  what they say.

Try it with curl (the publishable key from above in `PK`):

```bash
curl -s localhost:3000/v1/sessions -H "authorization: Bearer $PK" -H 'content-type: application/json' -d '{}'
```

That returns a session token (`ses_…`, in `SES` below). Send a message, then read the history:

```bash
curl -s localhost:3000/v1/messages -H "authorization: Bearer $SES" -H 'content-type: application/json' -d '{"text":"Do you ship to Pune?","clientMessageId":"msg-0001"}'
```

```bash
curl -s localhost:3000/v1/messages -H "authorization: Bearer $SES"
```

Live replies: `curl -N localhost:3000/v1/events -H "authorization: Bearer $SES"`. Every call,
its errors and limits are in [ARCHITECTURE §18.10](docs/ARCHITECTURE.md).

## Put the chat in your React app

The developer kit is two packages: `@replyo/client` (no framework: sessions, sending with retries,
live events, an offline queue) and `@replyo/react` (a provider, `<ChatBubble />`,
`<ChatPanel />`, the `useReplyoChat()` hook and themes, in English and Hindi). In your app:

```bash
npm install @replyo/react
```

```tsx
import { ChatBubble, ReplyoProvider } from '@replyo/react';

<ReplyoProvider apiUrl="http://localhost:3000" publishableKey="pk_…">
  <App />
  <ChatBubble />
</ReplyoProvider>;
```

Add your app's address to the bot's allowed origins first (`pnpm replyo web:origins demo-store
--add http://localhost:5173`). Themes, logged-in users, your own design and Hindi are in
[packages/react/README.md](packages/react/README.md). Until the packages are on npm, build them
here with `pnpm build:kit`.

## Put the bubble on any website

No code needed: one script tag adds the chat button to any page. Add the page's address to
the bot's allowed origins, then paste:

```html
<script src="http://localhost:3000/v1/bubble.js" data-key="pk_…" async></script>
```

The chat opens in a frame from Replyo, and browsers only show it on the allowed origins
(elsewhere, the script draws nothing). For logged-in users, call
`window.Replyo.identify(token)` with a token your server signed (see "Logged-in users" in
[packages/react/README.md](packages/react/README.md)). `data-position="bottom-left"` moves it.

**Try it without a website of your own.** `examples/plain-site` is a bare page that adds the tag
itself from `?key=` in its address:

1. In the dashboard, open your bot → Publish → Your website: add `http://localhost:4000` to the
   allowed websites and copy the publishable key (`pk_…`).
2. Serve the page:

   ```bash
   python3 -m http.server 4000 --bind 127.0.0.1 --directory examples/plain-site
   ```

3. Open `http://localhost:4000/?key=pk_…` (your key) and click the bubble, bottom-right.

## Every bot's shareable link

Every live bot has its own chat page, so no website is needed:
http://localhost:3000/c/demo-store (a QR code beside it on a computer, full screen on a phone).

## The example shop

[examples/shop](examples/shop/README.md) is a small Next.js shop built on the kit: the bubble on
every page, an inline panel on /help, and a pretend login whose server signs the customer, so
their chat follows them to any device.

It also shows orders without a phone step. Log in as Asha Verma and ask the bubble "where is my
order?": the shop vouches for her phone and email, so the bot answers with her orders (#1042 and
#1044, in the demo data). Logged out, the same question gets "please log in, or continue on
WhatsApp", never someone's order.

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

Tickets the AI raised for customers (the dashboard doesn't list them; the account's export has
them):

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
will reply here tomorrow at 10:00"), and the agent gets a short AI summary. When someone may be
in danger (fainted, chest pain, can't breathe), every bot's message starts with Replyo's own
"Please call 112 now (108 for an ambulance)", and a customer-care bot hands the chat over too: the
AI only flags the emergency, the words are code's ([D-120](docs/DECISIONS.md)). A lead-capture bot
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
pnpm replyo leads:export demo-academy > leads.csv
```

**Try a lead from a link page.** Demo Academy is a lead-capture bot. Open
http://localhost:3000/c/demo-academy, say you're interested in the free demo class, and answer
with a name and a 10-digit mobile number. `pnpm replyo leads demo-academy` shows the lead, and
within a minute its email to owner@demoacademy.example is in Mailpit.

On screen, the dashboard's Inbox has every chat handed to a person, and Leads lists the leads
(see "Use the dashboard").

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

## Bookings

Any bot can take bookings in the chat: a turf, a court, a salon chair, a doctor, a tutor
([docs/BOOKINGS.md](docs/BOOKINGS.md), D-125 to D-130). On a bot's **Bookings** tab, switch
bookings on, set the rules (how far ahead, minimum notice, how long a picked slot is held, the
cancellation deadline, bookings per customer, owner approval), add **resources** (what gets busy:
Turf A, Dr. Rao) and **services** (what people book: length, start times, buffer, price).

A customer writes "kal shaam 6 baje turf free hai?"; the bot shows the free slots it was given by
code (S1, S2…), the person picks one, and it is held for them while they confirm. The summary
and the confirmation with its reference (`BK-7Q4M`) are Replyo's own words, never the AI's.
Customers can see, move and cancel their own bookings in the same chat. Two people can't get the
same slot: the database refuses overlapping bookings (D-126), and an abandoned pick frees itself.

The **Bookings** page shows each day by resource: add phone bookings, block time (rain,
maintenance — with an offer to cancel the bookings under it and tell those customers), approve
or decline requests, cancel, and mark completed or no-show. Owners get an email for each new
booking and each cancellation (Mailpit locally). The mock AI can book too, so you can try it
without a key: "book a slot tomorrow evening", then "S1", then "yes".

**Advance payments** (D-131 to D-136). A service can ask for an advance — the full price, a
fixed amount or a percentage — paid to the business's own Razorpay (test mode: connect it under
Payments on the bot's Bookings tab; live keys are refused). After YES the customer gets a payment
link, and paying it books the slot; the slot is held while the link lives. A payment that comes
late gets the slot if it's still free, or is refunded automatically; so is a second payment.
Cancel before the owner's refund deadline (a day by default) and the advance comes back; the bot
warns before it is kept. Owners and admins can refund from a booking. Locally the fake Razorpay
in mock-channels has the payment page: open the link and press "Pay with test card".

**Reminders and reports** (D-137 to D-139). Customers are reminded a day before and N hours
before (the owner's choice) in their own chat. WhatsApp customers who last wrote more than 24
hours ago are reached through templates you approve in WhatsApp Manager (Bookings tab →
Reminders shows the wording to submit). Owners get an email when a request has waited 30 minutes
for approval. Insights → Bookings shows bookings made, cancellations, no-shows, how full each
resource was, the busiest hours and the advances collected and refunded, with a CSV.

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
- **kit:** `@replyo/client` and `@replyo/react` with Testing Library, in a browser-like DOM
  (`pnpm vitest run --project kit`).
- `pnpm test:e2e` runs Playwright against the whole web chat — the example shop, the bubble on
  plain pages, the link page on a phone. Build first:
  `pnpm --filter @replyo/web-chat build && pnpm build:kit && pnpm --filter @replyo/example-shop build`,
  and once: `pnpm exec playwright install chromium`.
- `pnpm --filter @replyo/dashboard e2e` runs the dashboard's Playwright tests (see "Use the
  dashboard"); they need Mailpit too: `docker compose up -d postgres redis mailpit`.
- `pnpm size` checks the bundle-size budget (after the builds above).
- `pnpm lint`, `pnpm typecheck` and `pnpm format:check` cover code quality.
- `pnpm secrets:scan` scans the working tree for secrets with gitleaks.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all of this on every pull
request, both Playwright suites included (a failed one keeps its traces), plus a full-history
secret scan, a dependency audit and a Docker image build.

## How it is organised

```text
apps/
  api/            Express: health, readiness, the webhooks, the chat API (/v1) and the dashboard's API
  worker/         Background jobs: events, AI replies, sends, reading content, housekeeping; polls Telegram locally
  migrate/        Database CLI: bootstrap | migrate | seed | status | all, and the `pnpm replyo` commands
  mock-channels/  Fake WhatsApp, Telegram, Shopify and Razorpay, and a sample store, each with a control API
  dashboard/      The builder dashboard: React + Vite
  web-chat/       The script-tag bubble (loader + iframe page) and the link pages: the kit in Preact
packages/
  config/         Environment variables, validated at startup
  observability/  Logger that masks secrets and personal data; Sentry with scrubbing
  db/             SQL migrations, Row-Level Security, withTenant(), schema
  auth/           The dashboard's sign-in (Better Auth as a library): sessions, two-step sign-in
  crypto/         Envelope encryption for bot tokens; keyed hashes of customer identities
  queue/          BullMQ queues, job options and retry backoff
  shared/         IDs, graceful shutdown, health checks
  channels/       Channel adapters for Telegram, WhatsApp and the web: parsing, formatting, API clients
  llm/            The AI behind an interface: OpenAI (or any compatible API), a mock, costs
  core/           The pipeline: record updates, process events, consent and STOP, send replies;
                  the web chat, the dashboard's work, skills and tools, billing, privacy
  live/           Live events for web chats: Redis Streams of IDs, read by the api's SSE
  plugin-api/     The plugin interface: add tools to the AI without editing the core
  client/         @replyo/client: the framework-free chat client (published to npm)
  react/          @replyo/react: ReplyoProvider, ChatBubble, ChatPanel, useReplyoChat, themes
plugins/          Plugins, with a sample that answers "do you deliver to 560001?"
examples/
  shop/           A Next.js shop on the kit, with a pretend login
e2e/              Playwright tests of the web chat (test/e2e-stack.ts starts what they need)
test/             Shared test helpers: harnesses, the fakes in-process, the web chat's Playwright stack
eval/             The golden questions behind `pnpm eval`
scripts/          The `pnpm replyo` commands, the demos, the kit's build and publish, set-*.sh for secrets
docs/             Plan, architecture, security, edge cases, decisions
```

Each service is bundled into a single file (`apps/<name>/dist/`) and runs on a distroless,
non-root Node image with no `node_modules` and no shell.

## Publishing the kit

`@replyo/client` and `@replyo/react` are ready for npm; publishing needs your accounts, so these
steps are yours:

1. Make the GitHub repository and push this branch (public, so provenance can be shown).
2. Check the packages: `pnpm run publish:kit --dry-run` (it builds, packs and dry-runs both).
3. The first version, once, by hand (npm only lets an existing package use trusted publishing):
   `npm login`, then `pnpm run publish:kit` (npm asks for your 2FA code).
4. On npmjs.com, for each package: Settings → Trusted publishing → GitHub Actions, with your
   repository and the workflow file `release.yml`. In GitHub, add an environment named `npm`
   (Settings → Environments), with a required reviewer if you like.
5. From then on, a release is: bump both `version` fields and the changelogs, commit, then push a
   tag `kit-v<version>`. The workflow tests, builds, checks the size and packs in one job, then
   publishes those packages with provenance in another, the only one that can — no npm token
   stored anywhere.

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
