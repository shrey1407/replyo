# Bookings — design (milestone 1 of 3)

Any bot can take bookings: a turf, a badminton court, a salon chair, a doctor, a tutor, a meeting
room. Nothing here is specific to one kind of business. Milestone 1 is the booking engine, the
chat, and the dashboard, with no money. Milestone 2 adds an advance payment the owner chooses per
service (Razorpay, test mode). Milestone 3 adds reminders, WhatsApp templates and reports. Group
sessions with seats (a yoga batch of 20) are not covered: they need a seat counter, not the
overlap rule below.

Decisions: D-125 onwards in DECISIONS.md.

## 1. Words

- **Resource** — what gets busy: Turf A, Court 2, Dr. Rao, Chair 1. Has a name, and either its
  own opening hours or the bot's.
- **Service** — what a customer books: "5-a-side match · 60 min · ₹1,200". Has a duration, a
  start step (a new slot every 60 min, or every 15), a buffer after it (cleaning, changeover),
  a price, and the resources that can do it.
- **Booking** — one resource, one time range, one customer, a status. A price and the service's
  name are copied in when it is made, so later edits don't change it.
- **Block** — the owner closes a resource for a while (maintenance, rain, a holiday). Stored as a
  booking with `kind = 'block'` and no customer, so the same rule keeps bookings off it.
- **Hold** — a booking the customer picked but hasn't confirmed: theirs for a few minutes.

## 2. The owner's settings (per bot) and defaults

| Setting | Default | Means |
|---|---|---|
| `enabled` | false | The bot offers bookings: it *is* the bot's `bookings` skill (`bots.skills`), stored once (see §7) |
| `windowDays` | 14 | How far ahead people can book (1–90) |
| `minNoticeMinutes` | 60 | Nothing starts sooner than this from now (0–2,880) |
| `holdMinutes` | 10 | How long a picked slot stays held (2–30) |
| `cancelDeadlineMinutes` | 120 | Customers can cancel or move until this long before the start (0–10,080) |
| `maxActivePerCustomer` | 2 | Held, waiting and confirmed future bookings one chat may have (1–10) |
| `approvalRequired` | false | Each booking waits for the owner to approve it |

Times use the bot's time zone (the opening hours' `timezone`; Asia/Kolkata by default).

`bookings` is in no type's preset, and changing a bot's type keeps it (the other skills reset to
the new type's set), so a template change never silently turns bookings off.

## 3. A booking's life

```
held ──confirm──▶ confirmed ──▶ completed | no_show   (owner marks, after it starts)
  │  └─(approval on)─▶ pending_approval ──approve──▶ confirmed
  │                                     └─decline / not handled in time──▶ cancelled
  └─hold time passes──▶ expired
confirmed / pending_approval ──customer (before the deadline) or owner──▶ cancelled
```

- Statuses that keep a slot busy: `held`, `pending_approval`, `confirmed` (and blocks).
- A `pending_approval` booking not approved by its start time minus `minNoticeMinutes` is
  declined automatically, and the customer is told.
- Moving a booking is one transaction: hold the new slot, cancel the old one. Either both
  happen or neither does. The old one is cancelled first (so moving 10–12 to 11–1 on the same
  court works), with `cancel_reason` "Moved to BK-…"; the new one has a new reference, points
  back at it (`moved_from`), keeps the agreed price and service name, and is `confirmed` — or
  `pending_approval` again when approval is on. Only to a slot of the same service.
- One hold per chat: a new hold marks the chat's old one `expired`. A customer cancelling a hold
  just lets it go (`expired`).

## 4. Which slots are free

For a service and a range of dates, for each resource that can do it:

1. The resource's open spans for each date (its own hours, else the bot's), using
   `packages/core/src/skills/hours.ts` (`planFor`: holidays, special days, overnight spans).
2. Candidate starts every `stepMinutes` from each span's opening, where `start + duration` fits
   inside the span. (The buffer may run past closing: cleanup after the last slot is fine.)
3. Drop starts before `now + minNoticeMinutes`, and on or after the start of the day
   `today + windowDays` (so 14 means today and the 13 days after it).
4. Drop starts whose busy range `[start, start + duration + buffer)` overlaps a busy booking or a
   block of that resource. A `held` booking whose hold has passed does **not** count.
5. When several resources can do the service at the same time, the customer sees one slot; the
   booking takes the resource with the fewest bookings that day (ties: by name).

The function that does this is pure (inputs in, slots out) and unit-tested on its own
(`packages/core/src/bookings/availability.ts`). Spans that touch — open until 24:00, open again
from 00:00 — are one span, so a two-hour slot can run through midnight. A slot belongs to the date
it starts on: a Saturday-night slot at 1 am is Sunday's. In the chat, `morning` is 4 am–noon,
`afternoon` noon–5 pm, `evening` 5 pm–midnight; midnight–4 am shows only for `any`.

## 5. Database (migration 0029)

- `CREATE EXTENSION IF NOT EXISTS btree_gist` in the bootstrap (`packages/db/src/bootstrap.ts`,
  next to `vector` and `pg_trgm`: only the admin role can create extensions).
- Tables (tenant-owned, RLS like `0018_inbox.sql`, in `tenantTables` and the account export):
  `booking_settings` (one row per bot), `booking_resources`, `booking_services`,
  `booking_service_resources`, `bookings` — and `booking_slot_offers`, the chat's slot labels
  (§6; not exported). Resources and services have `active` (offered or not) and `archived_at`
  (when the owner removed one: it is switched off; switching it on again clears it).
- `bookings` keeps: `kind` ('booking' | 'block'), `status`, `reference` (`BK-` + 4 characters
  from an alphabet without 0/O/1/I, unique per account), `service_id`, `service_name`,
  `resource_id`, `starts_at`, `ends_at`, `busy_until` (end + buffer), `hold_expires_at`,
  `price_paise`, `conversation_id`, `contact_id`, `customer_name`, `customer_phone`,
  `phone_verified`, `note`, `block_reason`, `source` ('chat' | 'dashboard'), `created_by`,
  `cancelled_at`, `cancel_reason`, `cancelled_by` ('customer' | 'team' | 'system'), timestamps —
  plus `bot_id`, `moved_from` (§3) and `customer_notified` (§8). Its links to the chat and the
  person are `ON DELETE SET NULL`: the slot outlives them.
- **No double booking, by the database:**
  `EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =, tstzrange(starts_at, busy_until) WITH &&) WHERE (status IN ('held','pending_approval','confirmed'))`.
  Two requests for one slot can both pass a check in code; only one insert survives this.
- **Expired holds never block:** `now()` can't be in a constraint, so a hold's status stays
  `held` until something changes it. Every insert first marks `expired` the holds that overlap
  its range and have passed (same transaction), then inserts. A worker job also sweeps expired
  holds every minute (`bookings_work()`, IDs only, like `skills_work()`; the same job declines
  approvals nobody handled and clears old slot labels).
- `notifications.kind` gains `booking_new` and `booking_cancelled` (owner emails, §8).

## 6. In the chat (tools, `bookings` skill)

The AI understands ("kal shaam 6 baje" → a date and a time of day); code decides. It never says
a slot is free unless a tool returned it. Tools act for the person in this chat only (the
contact, like orders, D-082): they can't see, cancel or move anyone else's bookings.

| Tool | Does |
|---|---|
| `find_booking_slots` | `{ service?, date_from, date_to?, time_of_day?: morning \| afternoon \| evening \| any, resource? }` → the services (if more than one, or `service` didn't match) or up to 8 free slots, each with a label `S1`…, its day, time and price. Labels are kept per chat for 15 minutes. |
| `hold_booking_slot` | `{ slot: 'S3', name?, phone? }` → holds it. Code adds its own summary and "Reply YES to confirm (held for N minutes)" to the reply. |
| `confirm_booking` | `{ reference }` → only after the person said yes to that summary. Confirmed, or waiting for approval. Code adds the confirmation text. |
| `list_my_bookings` | Their upcoming bookings (references, times, statuses). |
| `cancel_my_booking` | `{ reference }` → before the deadline; after it, the tool says so and gives the business's contact. |
| `move_my_booking` | `{ reference, slot }` → atomic move (§3). |

- **Name and phone:** the contact's display name unless they give another (booking for a friend
  is fine). Phone: WhatsApp's sender number and a Telegram shared phone are verified; a typed
  phone is kept but marked unverified.
- **Fixed texts (code's, en and hi, in `texts.ts`):** the hold summary, the confirmation, "waiting
  for approval", approved, declined, and cancelled by the business. Times read like
  "Sat 30 Nov, 6–7 pm"; prices like "₹1,200" (no price line for a free service).
- **Limits:** `maxActivePerCustomer`, one hold per chat at a time (a new hold releases the old),
  the window, the minimum notice, and the deadline, all checked in code. Tools allow 40
  searches/lists and 20 holds/confirms/cancels/moves an hour per customer.
- **Labels:** kept per chat for 15 minutes in `booking_slot_offers` (not Redis: the tools work in
  the account's transaction, and labels go with the chat on erasure). A slot shown again keeps its
  label; new ones continue the numbering.
- **Yes means yes after the summary:** `confirm_booking` works only when the person has written
  something since the hold (never in the hold's own turn). A name the AI passes is kept only if
  its words are in what the person wrote; a typed phone only if it is in their messages.
- **Code's text:** the tools record what they held, confirmed or moved (`TurnEffects.bookings`);
  the turn reads each booking and adds the fixed text under the AI's words. The prompt gets today's
  date and time on the bot's clock, so "kal shaam" becomes a date.
- Tool rules in the prompt (`TOOL_RULES`): only offer slots a tool returned; hold before showing a
  summary; confirm only after a yes to that exact summary; say times in the bot's time zone.

## 7. Dashboard API (all under `/api/bots/:botId`)

Permissions (new): `bookings:read` (owner, admin, agent), `bookings:work` (owner, admin, agent),
`bookings:setup` (owner, admin). Turning bookings on sets the bot's `bookings` skill (added to
`BotSkills`).

| Route | Access | Body / answer |
|---|---|---|
| `GET /booking-setup` | read | `{ settings, botHours: OpeningHours \| null, resources: Resource[], services: Service[] }` (removed ones too, `active: false`) |
| `PUT /booking-setup/settings` | setup | `Settings` (all fields of §2; a `timezone` sent back is ignored) |
| `POST /booking-resources` · `PATCH /booking-resources/:id` | setup | `{ name, hours: OpeningHours \| null, active? }` (a resource's hours are read in the bot's time zone: their `timezone` is dropped) |
| `DELETE /booking-resources/:id` | setup | archives (switched off; `PATCH { active: true }` brings it back); `409 has_bookings` with future busy bookings |
| `POST /booking-services` · `PATCH /booking-services/:id` | setup | `{ name, description?, durationMinutes, stepMinutes, bufferMinutes, pricePaise, resourceIds, active? }` |
| `DELETE /booking-services/:id` | setup | archives (existing bookings keep their copied name and price; `PATCH { active: true }` restores) |
| `GET /bookings?from=&to=` | read | `{ bookings: Booking[] }` (blocks included, expired holds not), at most 31 days. `from`/`to`: dates (YYYY-MM-DD, the bot's days, both included) or ISO instants (`to` not included); a week from today when left out |
| `GET /booking-slots?serviceId=&date=` | read | `{ slots: { resourceId, startsAt, endsAt }[] }` (for "add booking": per resource, no minimum notice or window) |
| `POST /bookings` | work | `{ serviceId, resourceId, startsAt, customerName, customerPhone?, note?, ignoreHours? }` → a confirmed booking made by the team (`source: 'dashboard'`). None of the chat's limits (notice, window, per customer; a switched-off service is fine); `outside_hours` unless `ignoreHours`; `slot_taken` always |
| `POST /booking-blocks` | work | `{ resourceId, startsAt, endsAt, reason, cancelOverlapping? }` → `201` the block (a `Booking`); `409 has_bookings` (with them) unless `cancelOverlapping`, which cancels them and tells each customer |
| `POST /bookings/:id/cancel` | work | `{ reason? }` → tells the customer in their chat when the channel allows. On a block, lifts it |
| `POST /bookings/:id/approve` · `/decline` | work | customer told. Only a `pending_approval` booking (`400 invalid_input` otherwise); a repeat is `200`, unchanged |
| `POST /bookings/:id/status` | work | `{ status: 'completed' \| 'no_show' }` (only after it started: `422 too_soon` before; only a confirmed booking) |

Shapes:

- `Resource { id, name, hours: OpeningHours | null, active, createdAt }`
- `Service { id, name, description, durationMinutes, stepMinutes, bufferMinutes, pricePaise, resourceIds, active }`
- `Settings` — §2's fields, plus `timezone` (read-only, from the bot's hours).
- `Booking { id, reference, kind, status, serviceId, serviceName, resourceId, resourceName, startsAt, endsAt, holdExpiresAt, customerName, customerPhone, phoneVerified, note, blockReason, source, conversationId, pricePaise, createdAt, cancelledAt, cancelReason, cancelledBy, customerNotified? }` — a block has `reference: null`; `customerNotified` is there once the team (or the clock) approved, declined or cancelled it: `false` means call them (a booking taken by phone is always `false`).

Errors (`{ error: code, message }`): `slot_taken` 409, `outside_hours` 422, `too_soon` 422,
`too_far` 422, `too_many_bookings` 409, `past_deadline` 409, `has_bookings` 409 (with
`bookings: Booking[]`, the ones in the way), `not_found` 404, `invalid_input` 400. Every change is
audited (no customer details in the audit) and sends the live hint `booking.updated`
(`{ botId }`); AI turns and erasures send it too, since they can change bookings.

## 8. Notices

- Owners (`ownersOf`) get an email per new chat booking and per customer cancellation, through the
  `notifications` outbox (once each, retried). A move is one email (the new booking's, saying
  where it moved from); one waiting for approval says so. They link to the dashboard's
  `/bookings`.
- A customer is told in their own chat when the team approves, declines or cancels, if the channel
  allows it now (WhatsApp's 24-hour rule: `replyRule` in `inbox.ts`). If not, the booking shows
  "customer not told — call them" in the dashboard. Milestone 3 adds WhatsApp templates.

## 9. Privacy

Bookings hold a customer's name and phone for the business. They are in the account export, kept
masked in logs, and "delete my data" clears the name and phone of that contact's bookings (the
slot stays as it was, for the owner's records). The retention purge doesn't touch bookings in
milestone 1: an old booking keeps its name and phone after its chat has gone (to decide).

## 10. Edge cases covered in milestone 1

Vague times (code shows a fixed summary before booking) · past or too soon · too far ahead ·
closed days, holidays, special hours, overnight hours · slots that would run past closing ·
buffers · different durations overlapping · two people, one slot · abandoned holds · repeated
taps or retries · bookings taken by phone · several consecutive hours (a longer service) ·
pranks (per-chat limit, holds, approval) · booking for someone else · someone else's booking ·
Hindi and Hinglish · a service that isn't offered · owner cancels or blocks over bookings · hours
changed or a resource removed with bookings ahead · no-shows · approvals not handled in time ·
the AI inventing a slot or a price · "delete my data".

---

# Milestone 2 — an advance payment, the owner's choice

## 11. What the owner chooses

- **Per service**, `advance`: `{ kind: 'none' | 'full' | 'fixed' | 'percent', value }` (`fixed`
  in paise, at least ₹1 and at most the price; `percent` 1–100). Default `none`. The advance is
  worked out when the slot is held and kept on the booking (`advancePaise`), like the price. A
  percentage is rounded up to whole rupees (30% of ₹1,199 asks ₹360), never past the price.
  Razorpay takes nothing under ₹1, so a free service takes no advance and any advance needs a
  price of at least ₹1 (a price lowered below a fixed advance is refused).
- **Per bot**, `refundDeadlineMinutes` (0–10,080, default 1,440): a customer who cancels at least
  this long before the start gets the whole advance back; later, the advance is kept, and the
  bot says so *before* they confirm the cancellation: the first `cancel_my_booking` only warns
  (code's text, "Reply YES to cancel anyway"), and the cancellation goes ahead only once they
  wrote something after that warning, within 30 minutes. The team cancelling or declining, a
  block cancelling a booking, and a payment that arrived for a slot already gone are always
  refunded in full. A no-show keeps the advance. The team can refund what is left of an advance
  at any time (a goodwill refund, or a failed one tried again).
- **Per account**, the business's own Razorpay (the money goes to them, never to Replyo):
  key id, key secret and webhook secret, typed by an owner or admin into password fields, sealed
  with the keyring (like an order connector's secret, `skills/orders/connector.ts`), never shown
  again. Test mode only: a `rzp_live_` key is refused (D-111). The keys are checked with one
  harmless call before they are saved. The dashboard shows the webhook address to paste into
  Razorpay (it stays the same when the keys are replaced). If Razorpay later refuses the keys
  (revoked, regenerated), the account is marked failing and advances stop until an owner
  connects again; a waiting link that can't be asked about lets its slot go an hour after its
  hold. Disconnecting is refused while a link waits to be paid or a refund is on its way.
- A service that needs an advance can't be booked in the chat while no payment account is
  connected (the tool says so and gives the business's contact); the dashboard warns on the
  service and the Bookings tab.

## 12. The flow

```
held ──YES──▶ pending_payment ──paid──▶ confirmed          (advance > 0)
held ──YES──▶ pending_approval ──approve──▶ pending_payment ──paid──▶ confirmed   (approval on)
pending_payment ──link expires unpaid──▶ expired           (slot free again)
```

- On YES (`confirm_booking`) for a service with an advance, Replyo creates a Razorpay **payment
  link** for `advancePaise` (`reference_id` = the booking reference; notes carry the booking and
  account IDs; no SMS or email from Razorpay: the link goes in the chat), sets the booking to
  `pending_payment` (busy: added to the overlap rule's statuses), and extends the hold to the
  link's expiry. Razorpay wants a link to live at least 15 minutes ("timestamp must be atleast
  15 minutes in future"), at most six months, and an amount of at least ₹1, with one link per
  `reference_id` (docs read 6 Dec 2026; the fake enforces the same); the payment hold is the
  longer of 16 minutes (15, and one for a Razorpay clock behind ours) and `holdMinutes`. The link
  is made outside any transaction; asked again after a lost answer, the link Razorpay already
  made for that reference is used.
- With approval on, the link is sent when the team approves, and lives until the start minus
  `minNoticeMinutes` (at most 24 hours, at least the 16 minutes). Approving one with an advance
  while no Razorpay is connected is refused (`payments_unavailable`).
- A booking waiting for its payment can be cancelled (its link is closed) but not moved; a paid
  one moves with its advance (the payment belongs to the new booking: nothing is paid twice).
- **How Replyo learns of a payment, twice over:** a webhook (`payment_link.paid`) at
  `POST /webhooks/razorpay/bookings/:publicId` (`publicId` names the payment account, not the
  tenant), its `x-razorpay-signature` checked with that account's webhook secret, repeated
  events ignored; and the worker checks every waiting link every minute — and, for half an hour
  more, the links of bookings that were paid or ended since (a payment on its way when a link
  ran out, or a second one, still counts; later ones arrive by webhook). Either way the link is
  **fetched from Razorpay** before anything is believed (webhook-then-fetch, as billing does).
  Locally the minute check is enough: no public address is needed. A link whose time is up but
  that Razorpay still shows open is cancelled before its slot goes, so nothing can be paid after.
- **When a payment is believed:**
  - booking still `pending_payment` → `confirmed`, and the customer is told in the chat
    ("Paid ₹500. Booked! …"); the owners' "new booking" email goes now, not at the yes;
  - booking expired meanwhile (its link ran out), slot still free and still ahead → booked again
    as `confirmed`;
  - slot taken meanwhile (or its time has passed) → refunded in full automatically, customer told
    with up to three other free times;
  - booking **cancelled** meanwhile (by the customer or the team) → refunded in full, never booked
    again: a cancellation stands. (This corrects the first draft, which booked it again: that would
    undo a team's cancellation, or hold a customer who had just said "cancel" to a booking they
    could then lose the advance on.)
  - a second payment for a booking already paid → refunded in full.
- The link expiring unpaid lets the slot go (`expired`), and the customer is told.
- **Refunds** go through Razorpay (`POST /v1/payments/:id/refund`); each is recorded. A refund
  owed is written down in the same transaction as the change that owes it, tried at once, and
  retried by the worker (after 1, 5, 15 and 60 minutes); the payment's own ID is the `receipt`
  and the `X-Refund-Idempotency` key, so a retry after a lost answer never refunds twice. After
  the fifth failure the owners get one email and the dashboard shows "refund failed".
- Bookings made by the team need no advance (the team takes money its own way).

## 13. Data (migration 0030)

- `booking_payment_accounts` (one per account): provider `razorpay`, `public_id`, key id,
  sealed key secret, sealed webhook secret, mode `test`, status (`ok` | `failing`), last error,
  who connected it and when.
- `booking_services`: `advance_kind`, `advance_value`. `booking_settings`:
  `refund_deadline_minutes`.
- `bookings`: status `pending_payment` (in the overlap rule), `advance_paise`, `payment_status`
  (`none` | `awaiting` | `paid` | `refund_pending` | `refunded` | `refund_failed` | `kept`),
  `payment_link_id`, `paid_at` — and `payment_link_url` (the chat and `list_my_bookings` show
  the link again from it) and `cancel_warned_at` (the warning before a cancellation that keeps
  the advance). `payment_status` sums up the payments: a failed refund first, then a payment
  kept (`paid`, or `kept` once the booking is cancelled or a no-show), then refunds.
- `booking_payments`: one row per payment Replyo believed: provider payment id (unique per
  account), link id, amount, status (`captured` | `refund_pending` | `refunded` |
  `refund_failed`), refund reason, refund id, refunded amount, tries, times.
- `booking_payment_events`: seen webhook event ids, per account, for ignoring repeats (forgotten
  after 90 days). Per account, not billing's global table: two Replyo accounts may share one
  Razorpay account, and each must act on the same event.
- `notifications.kind` gains `booking_refund_failed`.

## 14. API (milestone 2)

| Route | Access | Body / answer |
|---|---|---|
| `GET /api/booking-payments` | bookings:read | `{ connected, provider, keyId (masked), mode, status, lastError, webhookUrl, connectedAt }` |
| `PUT /api/booking-payments` | bookings:setup | `{ keyId, keySecret, webhookSecret }` → checked with Razorpay; `422 live_keys` / `422 keys_rejected`, `400 invalid_input`, `502 razorpay_unreachable` |
| `DELETE /api/booking-payments` | bookings:setup | disconnects (services with an advance stop taking chat bookings); `409 payments_pending` while a link waits or a refund is on its way |
| services, settings | as §7 | gain `advance` and `refundDeadlineMinutes` (optional in the PUT: left out, it stays); a service also answers `advancePaise` (read-only, from today's price) |
| `POST /api/bots/:botId/bookings/:id/refund` | bookings:setup | `{}` → the booking; refunds what is left of its advance; `409 nothing_to_refund` |
| `POST .../bookings/:id/approve` | as §7 | with an advance not yet paid → `pending_payment` and the link to the customer; `409 payments_unavailable`, `502 razorpay_failed` |
| `POST /webhooks/razorpay/bookings/:publicId` | Razorpay | raw body, signature checked with that account's webhook secret (`401` for a bad signature or an unknown address, alike); `x-razorpay-event-id` required |

`Booking` gains `advancePaise`, `paymentStatus`, `paidAt`. Audit: `booking_payments.connected` and
`.disconnected` (the masked key id only), `booking.refunded`. The fake Razorpay
(apps/mock-channels) gains businesses' own accounts (a new test key opens one on first use; then
only its own secret works), payment links (create, fetch, find by reference, cancel, expiry; a
hosted page with "Pay with test card"), refunds (with the idempotency key), and webhook delivery
to an address set per account through its control API, which also pays late or twice, expires a
link, and makes refunds fail.

# Milestone 3 — reminders and reports

## 15. Reminders

- Per bot: `remindDayBefore` (default on: 24 hours before the start) and `remindHoursBefore`
  (default 2; 0–12, 0 = off). Both are optional in `PUT /booking-setup/settings`: left out, they
  stay as they were.
- The worker, every five minutes, finds confirmed bookings entering each window and sends one
  reminder each in the customer's chat: "Reminder: 5-a-side match tomorrow, Mon 30 Nov, 6–7 pm ·
  Turf A (BK-UCAZ). To cancel or move it, reply here." ("today" when it is today.) Sent once (a
  timestamp per reminder on the booking, with how it went), never for a booking made less than
  an hour before the window, never after the start. Once the second window has opened, the first
  reminder is no longer sent (a worker back from an outage sends one reminder, the closer one).
  A booking with no chat (taken by phone) has none. Only `confirmed` bookings: one still waiting
  for its advance (`pending_payment`, milestone 2) isn't reminded; once paid it is, for the windows
  still ahead.
- **Channels:** Telegram any time. Web chat: the reminder is saved in the chat and seen when they
  open it (no push; a known limit). WhatsApp: a normal message inside the 24-hour window;
  outside it, a **template message** (`booking_reminder`), the only kind WhatsApp allows. The
  WhatsApp adapter gains template sending; the fake accepts it. Template names and language are
  set per account (they need Meta's approval in real life). With no template set, the reminder is
  skipped and the dashboard shows "not reminded". A message queued inside the 24 hours carries the
  template too, and the send queue sends the template if the 24 hours ran out before it went.
- The same template path (`booking_update`) lets the team's approve / decline / cancel reach a
  WhatsApp customer outside the 24-hour window, instead of "customer not told — call them". It
  carries milestone 2's news the same way, through the one helper that messages a booking's chat:
  an approval whose advance is now due (the amount, the deadline and the payment link), the
  advance paid, a link that ran out, and refunds (a slot taken meanwhile, a second payment, a
  booking cancelled meanwhile; the team's decline or cancel says the advance is refunded) — a
  customer approved a day later pays on Razorpay's page without writing in the chat, so "paid"
  would otherwise never reach them.
- **The templates' words** (category Utility; positional blanks, filled in the language the
  template was approved in, one line each, as Meta requires; the dashboard shows these with
  sample values):
  - `booking_reminder`: "Reminder: {{1}} {{2}} · {{3}} ({{4}}). To cancel or move it, reply
    here." — service, when ("tomorrow, Mon 30 Nov, 6–7 pm"), resource, reference.
  - `booking_update`: "Your booking {{1}} ({{2}}, {{3}}) has been {{4}}. Reply here if you have
    any questions." — reference, service, when, what happened ("confirmed", "declined",
    "cancelled. Reason: …", "accepted. Pay the advance of ₹500 by … to confirm it: <link>",
    "confirmed: we received the advance of ₹500", "released: the advance wasn't paid in time",
    "… is being refunded in full").
- An owner email when a request has waited 30 minutes for approval (once), counted from when it
  was made (the hold).
- Meeting milestone 2: recording a reminder updates the booking's row, so for a paid booking
  milestone 2's half-hour "late payment" check (which looks for rows changed lately) asks Razorpay
  about its link again for half an hour. Harmless (a payment is believed once), but extra calls:
  that check could look at when a booking was paid or ended instead of `updated_at`.
- API: `GET /api/booking-templates` (bookings:read) → `{ reminder, update, guide }` (each
  `{ name, language } | null`; `guide`: the words and samples above); `PUT /api/booking-templates`
  (bookings:setup) `{ reminder?, update? }`, null takes one away. `Booking` gains
  `reminders?: { kind: 'day' | 'hours', at, outcome: 'sent' | 'no_template' | 'not_allowed',
  delivery? }[]`, there once one was dealt with.

## 16. Reports

Insights gains a Bookings section, per bot and period like the rest: bookings made (chat and
team), cancellations by who cancelled, no-shows, completed, how full each resource was (busy
minutes over open minutes), the busiest hours, and advance collected and refunded. CSV download.

- **Made** and **cancelled** count what happened in the period (made: confirmed in a chat, a
  request waiting for approval too, or added by the team; a move is neither a new booking nor a
  cancellation). A booking that takes an advance counts as made once its advance is paid:
  `pending_payment`, or never paid (a link that ran out, cancelled before paying), it isn't a
  booking yet, nor is its cancellation counted. **No-shows** and **completed** count bookings
  starting in the period.
- **How full:** booked time (confirmed, completed, no-show; not the buffer) inside open time
  (the resource's opening hours in the period, from when it was added until it was removed, less
  blocks), worked out by a pure function on the opening-hours code. **Busiest hours:** the same
  by hour of the day on each bot's clock, with the bookings started in each hour.
- The period's days are the account's, as for the rest of Insights; the app filter doesn't apply.
- **Advance** collected and refunded (milestone 2's `booking_payments`): payments Replyo believed
  in the period, and refunds Razorpay made in it (one still being tried isn't counted yet), by
  the resource of the booking each pays for now. `advance` is null when no service in view takes
  an advance and nothing was paid, so a business without advances sees nothing about them.
- `GET /api/insights/bookings` and `GET /api/insights/bookings.csv` (insights:read; `days`,
  `botId`): the CSV has a row per resource, with the advance collected and refunded in rupees.
