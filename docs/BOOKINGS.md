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
