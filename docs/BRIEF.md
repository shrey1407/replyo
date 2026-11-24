# Replyo — Original Project Brief

> This is the original brief, kept unchanged as the reference point.
> The plan built from it lives in [PLAN.md](PLAN.md).

## Replyo — AI customer support on WhatsApp for Indian businesses

**Tagline:** "Every customer, answered."

### One-liner

Replyo lets small Indian businesses answer customer questions on WhatsApp 24/7
with an AI that knows their products, orders and policies, and hands off to a
human when needed.

### Problem

Small businesses (D2C brands, clinics, coaching institutes, local retailers) get
hundreds of repetitive WhatsApp questions daily: "Where is my order?", "Price?",
"Timings?", "Return policy?". Owners reply manually, late at night, and lose sales.

### Target users

- Business owner: connects WhatsApp, uploads business info, sees analytics.
- Support agent: handles conversations the AI hands off.
- End customer: chats on WhatsApp in English, Hindi or Hinglish.

### MVP features

1. Multi-tenant signup: each business is a separate tenant with its own data.
2. Connect a WhatsApp Business number via Meta's WhatsApp Cloud API
   (use Meta's free test number during development).
3. Knowledge base: add website URL, PDFs, FAQs and a product catalog (CSV).
   Content is chunked, embedded and stored for search (RAG).
4. AI agent replies using the knowledge base, in the customer's language.
   Tools the AI can call: order status lookup (Shopify API or CSV), store
   hours, create a support ticket.
5. Human handoff: when the AI is unsure or the customer asks for a person, the
   chat moves to a shared inbox; the AI pauses for that chat.
6. Shared inbox (web dashboard): live conversations, assign to agents, reply.
7. Analytics: AI resolution rate, response time, top questions, unanswered
   questions (to improve the knowledge base).
8. Cost tracking: Meta charges per message (service replies are billable from
   Oct 2026), so count messages per tenant and show cost per day.
9. Privacy (India DPDP Act): customer opt-out, "delete my data" requests,
   personal data masked in logs.

### Tech stack

- Backend: Node.js + TypeScript + Express
- Database: PostgreSQL + pgvector (embeddings)
- Queue & cache: Redis + BullMQ
- AI: LLM API (OpenAI or DeepSeek) with tool calling
- Dashboard: React + TypeScript, live updates via WebSockets
- Infra: Docker, deployed on AWS (EC2 or ECS, RDS, S3), CI with GitHub Actions
- Monitoring: Sentry, structured logs
- Billing (phase 2): Razorpay subscriptions

### Architecture (message flow)

1. WhatsApp sends a webhook -> verify the signature, save the raw event,
   reply 200 immediately, push a job to the queue.
2. Worker picks the job: de-duplicate by WhatsApp message ID (idempotency),
   load tenant + conversation, retrieve relevant knowledge, call the LLM
   with tools, send the reply via Cloud API, store everything.
3. Failed sends retry with exponential backoff; per-tenant rate limits.
4. Dashboard gets live updates over WebSockets.
5. Every table has tenant_id; every query is scoped by tenant.

### Build phases

1. Webhook receiver + queue + AI reply on the Meta test number.
2. Knowledge base upload + RAG answers.
3. Dashboard: login, inbox, human handoff.
4. Analytics + cost tracking.
5. Self-serve onboarding + Razorpay billing.
6. Deploy on AWS, CI pipeline, tests, README with architecture diagram.

### How to work with me

- I understand concepts better than code. Before each phase, explain the plan
  in simple words, and after each phase explain what you built and why.
- Keep a docs/DECISIONS.md: every important design choice, the options
  considered, and why we picked one (I'll use it in interviews).
- Write tests for the webhook, queue and tenant isolation.
- Keep it production-quality: env-based config, no secrets in code,
  clear README with one-command local setup (Docker Compose).

---

## Addendum — 24 Nov 2026

Added after the first plan (your words, verbatim):

> It should also be usable on telegram. Also we will test it on telegram only.

How the plan handles it: [PLAN.md](PLAN.md) §4 (changes 11–13) and D-031 to D-038 in
[DECISIONS.md](DECISIONS.md).

## Addendum 2 — 24 Nov 2026

Added while building Phase 1 (your words, verbatim):

> Since our code will be opensource, i think the ones which will have to integrate in their app
> can simply fork and add apis and tools accordingly.
>
> So okay now I have new thing in mind, Lets build it in such a way that we provide ready mate
> chatbots to users for their platforms, which they will be able to integrate in thier ui as
> well. Also as telegram or whatsapp bot. Also this could be used as Customer care for shopify
> and csv one. So lets go ahead with this in mind. If you have any suggestions, please tell me

Your answers to the follow-up questions: open source **and** a hosted Replyo; AGPL-3.0 for the
core and MIT for the chat widget and SDKs; the widget arrives in Phase 3, with the inbox.

Then, the same day:

> Are bro i am making it as a personal project for my resume.

So the license is MIT for everything, and "hosted" means a live demo for your resume, not a
business (D-046, revised).

How the plan handles it: [PLAN.md](PLAN.md) §4 (changes 14–17) and D-046 to D-048 in
[DECISIONS.md](DECISIONS.md).

## Addendum 3 — 24 Nov 2026

Added after Phase 1 was built (your words, verbatim):

> But the above you said still look like customer care service, but I already told, instead I
> wanna build a simple chatbot service which others can use either separately via some context
> they would feed, or by connecting on their sites. The customer care part is the option we are
> giving. In simple words our ui will give option to users whether they want simple chatbot or
> customer care service or etc.. Like some people also use chatbots for faqs, etc. or whatever
> better fits which you first tell me

> Also like for example rainbowkit, it gives full implementation of wallet ui itself , without
> needing to create via api, i want devs can use it in that way as well

You approved the resulting design with "Yes, write it".

How the plan handles it: [PLAN.md](PLAN.md) v1.3 — §4 (changes 18–21) and the new phase order
in §8 — and D-050 to D-053 in [DECISIONS.md](DECISIONS.md).

