-- 0029_bookings.sql
-- Bookings, milestone 1 (docs/BOOKINGS.md): any bot can take bookings — a turf, a court, a
-- salon chair, a doctor. What gets busy (resources), what a customer books (services), the
-- bookings themselves (and the owner's blocks, stored as bookings with no customer), and the
-- slots a chat was just shown.
-- Design: docs/BOOKINGS.md §5 · D-125 onwards.

-- The no-double-booking rule below compares IDs with = inside a GiST index, which needs
-- btree_gist. Only the admin role can create extensions, so bootstrap does it
-- (packages/db/src/bootstrap.ts); say so plainly rather than fail on the constraint.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'the btree_gist extension is missing: run the bootstrap (pnpm db:setup) first';
  END IF;
END
$$;

-- How a bot takes bookings, one row per bot (§2). Missing: the defaults below. Whether the bot
-- takes bookings at all is its `bookings` skill (bots.skills), kept in one place.
CREATE TABLE booking_settings (
  id                       uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id                   uuid NOT NULL,
  -- How far ahead people can book, today included.
  window_days              integer NOT NULL DEFAULT 14 CHECK (window_days BETWEEN 1 AND 90),
  -- Nothing starts sooner than this from now.
  min_notice_minutes       integer NOT NULL DEFAULT 60
                           CHECK (min_notice_minutes BETWEEN 0 AND 2880),
  -- How long a picked slot stays the customer's before they confirm it.
  hold_minutes             integer NOT NULL DEFAULT 10 CHECK (hold_minutes BETWEEN 2 AND 30),
  -- Customers can cancel or move until this long before the start.
  cancel_deadline_minutes  integer NOT NULL DEFAULT 120
                           CHECK (cancel_deadline_minutes BETWEEN 0 AND 10080),
  -- Held, waiting and confirmed future bookings one chat may have.
  max_active_per_customer  integer NOT NULL DEFAULT 2
                           CHECK (max_active_per_customer BETWEEN 1 AND 10),
  approval_required        boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, bot_id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);

-- What gets busy: Turf A, Court 2, Dr. Rao. Its own opening hours (core/skills/hours.ts, read
-- in the bot's time zone; checked by the app), or the bot's when null. `active` off: not offered.
-- archived_at: when the owner removed it (it is then off too; switching it on again clears it).
-- Its bookings keep pointing at it either way.
CREATE TABLE booking_resources (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id       uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  hours        jsonb CHECK (hours IS NULL OR jsonb_typeof(hours) = 'object'),
  active       boolean NOT NULL DEFAULT true,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- What a service or a booking points at: a resource of the same bot.
  UNIQUE (tenant_id, bot_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);

-- What a customer books: "5-a-side · 60 min · ₹1,200". A new slot every `step_minutes` from each
-- opening; `buffer_minutes` after each booking (cleaning, changeover) keeps the resource busy.
-- `active` and archived_at as for resources.
CREATE TABLE booking_services (
  id                uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id            uuid NOT NULL,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description       text CHECK (length(description) BETWEEN 1 AND 500),
  duration_minutes  integer NOT NULL CHECK (duration_minutes BETWEEN 5 AND 1440),
  step_minutes      integer NOT NULL CHECK (step_minutes BETWEEN 5 AND 1440),
  buffer_minutes    integer NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 1440),
  -- In paise (EC-E12); 0 is a free service. At most ₹1 crore.
  price_paise       bigint NOT NULL DEFAULT 0 CHECK (price_paise BETWEEN 0 AND 1000000000),
  active            boolean NOT NULL DEFAULT true,
  archived_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, bot_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);

-- Which resources can do a service: always of the same bot (the keys say so).
CREATE TABLE booking_service_resources (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id       uuid NOT NULL,
  service_id   uuid NOT NULL,
  resource_id  uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, service_id, resource_id),
  FOREIGN KEY (tenant_id, bot_id, service_id)
    REFERENCES booking_services (tenant_id, bot_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bot_id, resource_id)
    REFERENCES booking_resources (tenant_id, bot_id, id) ON DELETE CASCADE
);
CREATE INDEX booking_service_resources_resource_idx
  ON booking_service_resources (tenant_id, resource_id);

-- One resource, one time range, one customer, a status (§3). A block is the owner closing a
-- resource for a while: a row with kind 'block' and no customer, so the same rule keeps
-- bookings off it. The service's name and price are copied in when a booking is made, so
-- later edits don't change it.
--
--   held             a slot the customer picked, theirs until hold_expires_at
--   pending_approval confirmed by the customer, waiting for the owner (approval_required)
--   confirmed        booked (a block is always 'confirmed' until it is cancelled)
--   completed, no_show  marked by the team after it started
--   cancelled        by the customer, the team, or the system (an approval not handled)
--   expired          a hold that ran out, or that a newer hold in the same chat replaced
CREATE TABLE bookings (
  id                 uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id             uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('booking', 'block')),
  status             text NOT NULL CHECK (status IN ('held', 'pending_approval', 'confirmed',
                                                     'completed', 'no_show', 'cancelled',
                                                     'expired')),
  -- What people quote: BK- and 4 characters without 0, O, 1 or I. Bookings only.
  reference          text CHECK (reference ~ '^BK-[2-9A-HJ-NP-Z]{4}$'),
  service_id         uuid,
  service_name       text CHECK (length(service_name) BETWEEN 1 AND 80),
  resource_id        uuid NOT NULL,
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL,
  -- The end plus the service's buffer: until when the resource is busy.
  busy_until         timestamptz NOT NULL,
  hold_expires_at    timestamptz,
  price_paise        bigint CHECK (price_paise >= 0),
  -- Whose booking it is: the chat and the person (tools act for them only, like orders, D-082).
  -- A team booking has neither. They clear when the chat or person goes (erasure, retention);
  -- the slot stays, for the owner's records.
  conversation_id    uuid,
  contact_id         uuid,
  customer_name      text CHECK (length(customer_name) BETWEEN 1 AND 120),
  customer_phone     text CHECK (customer_phone ~ '^\+[1-9][0-9]{7,14}$'),
  -- WhatsApp's sender number or a phone shared with Telegram's button; not a typed one.
  phone_verified     boolean NOT NULL DEFAULT false,
  note               text CHECK (length(note) BETWEEN 1 AND 500),
  block_reason       text CHECK (length(block_reason) BETWEEN 1 AND 200),
  source             text NOT NULL CHECK (source IN ('chat', 'dashboard')),
  -- Who from the team made it (a booking taken by phone, a block); null from a chat.
  created_by         uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  -- The booking this one replaced when the customer moved it (§3).
  moved_from         uuid,
  -- The team approved, declined or cancelled it: whether the customer was told in their chat
  -- (false: the app didn't allow it then, so "call them"). Null: nothing to tell.
  customer_notified  boolean,
  cancelled_at       timestamptz,
  cancel_reason      text CHECK (length(cancel_reason) BETWEEN 1 AND 300),
  cancelled_by       text CHECK (cancelled_by IN ('customer', 'team', 'system')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, reference),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bot_id, resource_id)
    REFERENCES booking_resources (tenant_id, bot_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bot_id, service_id)
    REFERENCES booking_services (tenant_id, bot_id, id) ON DELETE SET NULL (service_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE SET NULL (conversation_id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
    ON DELETE SET NULL (contact_id),
  FOREIGN KEY (tenant_id, moved_from) REFERENCES bookings (tenant_id, id)
    ON DELETE SET NULL (moved_from),
  CHECK (ends_at > starts_at),
  CHECK (busy_until >= ends_at),
  CHECK (status <> 'held' OR hold_expires_at IS NOT NULL),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL)),
  -- A booking has a reference, a service's name and a price; a block has a reason instead,
  -- no customer, and is either in force or cancelled.
  CHECK ((kind = 'booking') = (reference IS NOT NULL)),
  CHECK ((kind = 'booking') = (service_name IS NOT NULL)),
  CHECK ((kind = 'booking') = (price_paise IS NOT NULL)),
  CHECK ((kind = 'block') = (block_reason IS NOT NULL)),
  CHECK (kind = 'booking' OR (service_id IS NULL AND conversation_id IS NULL
                              AND contact_id IS NULL AND customer_name IS NULL
                              AND customer_phone IS NULL AND status IN ('confirmed', 'cancelled'))),
  -- No double booking, by the database: two requests for one slot can both pass a check in
  -- code; only one insert survives this. A hold whose time has passed still counts here (now()
  -- can't be in a constraint), so every insert first marks such holds expired, in the same
  -- transaction (core/bookings), and the worker sweeps them every minute.
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (
    tenant_id WITH =,
    resource_id WITH =,
    tstzrange(starts_at, busy_until) WITH &&
  ) WHERE (status IN ('held', 'pending_approval', 'confirmed'))
);

-- A bot's calendar, by time.
CREATE INDEX bookings_calendar_idx ON bookings (tenant_id, bot_id, starts_at);
-- What points at a chat or a person: erasure and retention clear these links (0026).
CREATE INDEX bookings_conversation_idx ON bookings (tenant_id, conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX bookings_contact_idx ON bookings (tenant_id, contact_id, starts_at)
  WHERE contact_id IS NOT NULL;
CREATE INDEX bookings_moved_from_idx ON bookings (tenant_id, moved_from)
  WHERE moved_from IS NOT NULL;
-- One hold per chat at a time: a new hold releases the old one first.
CREATE UNIQUE INDEX bookings_one_hold_per_chat ON bookings (tenant_id, conversation_id)
  WHERE status = 'held';
-- The worker's minute job: holds that ran out, approvals nobody handled in time.
CREATE INDEX bookings_held_idx ON bookings (hold_expires_at) WHERE status = 'held';
CREATE INDEX bookings_pending_idx ON bookings (starts_at) WHERE status = 'pending_approval';

-- The slots a chat was just shown, by label (S1, S2…), so "S3" means the same thing on the next
-- message. Kept 15 minutes; they go with the chat.
CREATE TABLE booking_slot_offers (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL,
  -- [{ "label": "S1", "serviceId": "…", "startsAt": "…", "resourceIds": ["…"], "expiresAt": "…" }]
  slots            jsonb NOT NULL CHECK (jsonb_typeof(slots) = 'array'),
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX booking_slot_offers_expires_idx ON booking_slot_offers (expires_at);

CREATE TRIGGER booking_settings_set_updated_at BEFORE UPDATE ON booking_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER booking_resources_set_updated_at BEFORE UPDATE ON booking_resources
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER booking_services_set_updated_at BEFORE UPDATE ON booking_services
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER bookings_set_updated_at BEFORE UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER booking_slot_offers_set_updated_at BEFORE UPDATE ON booking_slot_offers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE booking_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_settings TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_settings TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_resources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_resources TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_resources TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_services FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_services TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_services TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_service_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_service_resources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_service_resources TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_service_resources TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON bookings TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_slot_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_slot_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_slot_offers TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_slot_offers TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- Owners hear about a new booking from a chat and a customer's cancellation (§8), by email
-- through the outbox (core/skills/housekeeping.ts). The subject is the booking: once each.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check,
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('lead', 'handoff_waiting', 'page_gone', 'booking_new', 'booking_cancelled'));

-- The worker's minute job, across accounts, IDs only (like skills_work): holds whose time has
-- passed, bookings still waiting for approval at their start minus the bot's minimum notice
-- (declined, and the customer told), and accounts with slot labels past their 15 minutes.
CREATE FUNCTION bookings_work(
  p_limit integer DEFAULT 200,
  -- Only these accounts; null: every account (the worker's normal run). Tests share a database.
  p_tenants uuid[] DEFAULT NULL
)
RETURNS TABLE (kind text, tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  (SELECT 'expire_hold'::text, b.tenant_id, b.id
     FROM bookings b
    WHERE b.status = 'held' AND b.hold_expires_at <= now()
      AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
    ORDER BY b.hold_expires_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'decline'::text, b.tenant_id, b.id
     FROM bookings b
     JOIN booking_settings s ON s.tenant_id = b.tenant_id AND s.bot_id = b.bot_id
    WHERE b.status = 'pending_approval'
      AND b.starts_at - make_interval(mins => s.min_notice_minutes) <= now()
      AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
    ORDER BY b.starts_at
    LIMIT p_limit)
  UNION ALL
  (SELECT DISTINCT ON (o.tenant_id) 'old_offers'::text, o.tenant_id, o.id
     FROM booking_slot_offers o
    WHERE o.expires_at <= now()
      AND (p_tenants IS NULL OR o.tenant_id = ANY (p_tenants))
    ORDER BY o.tenant_id, o.id
    LIMIT p_limit)
$$;

-- The app role's, like every lookup across accounts (0017 keeps PUBLIC out by default).
REVOKE ALL ON FUNCTION bookings_work(integer, uuid[]) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION bookings_work(integer, uuid[]) TO replyo_app;
