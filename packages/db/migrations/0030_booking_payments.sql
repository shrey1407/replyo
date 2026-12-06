-- 0030_booking_payments.sql
-- Bookings, milestone 2 (docs/BOOKINGS.md §11–§14): an advance the owner chooses per service,
-- paid through the business's own Razorpay account (test mode only), with refunds by the rules
-- of §11. The money goes to the business, never to Replyo: Replyo keeps the business's keys
-- (sealed), makes a payment link per booking, believes a payment only once Razorpay's own API
-- says so, and refunds through Razorpay.
-- Design: docs/BOOKINGS.md §11–§14.

-- The business's own Razorpay account, one per Replyo account (its bots share it). The key
-- secret and the webhook secret are envelope-encrypted and bound to this row (D-044), like an
-- order connector's: booking_payment_accounts.key_secret:<id> and …webhook_secret:<id>.
CREATE TABLE booking_payment_accounts (
  id                         uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id                  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  provider                   text NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  -- Names the account in its webhook's address (/webhooks/razorpay/bookings/<public_id>):
  -- random, and never the account's own ID. It stays the same when the keys are replaced.
  public_id                  text NOT NULL UNIQUE CHECK (public_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  -- Test mode only (D-111): a live key is refused here too, not only in the app.
  key_id                     text NOT NULL CHECK (key_id ~ '^rzp_test_[A-Za-z0-9]{6,40}$'),
  key_secret_ciphertext      bytea NOT NULL,
  webhook_secret_ciphertext  bytea NOT NULL,
  key_version                integer NOT NULL,
  mode                       text NOT NULL DEFAULT 'test' CHECK (mode = 'test'),
  -- failing: Razorpay refused the keys (revoked, regenerated); advances stop until the owner
  -- connects again.
  status                     text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failing')),
  last_error                 text CHECK (length(last_error) <= 200),
  connected_by               uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  connected_at               timestamptz NOT NULL DEFAULT now(),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id),
  UNIQUE (tenant_id, id)
);

-- Per service, the advance (§11): none, the full price, a fixed amount (paise, ₹1 up to the
-- price) or a percentage (1–100, rounded up to whole rupees by the app). Anything but none
-- needs a price of at least ₹1: Razorpay takes nothing smaller.
ALTER TABLE booking_services
  ADD COLUMN advance_kind  text NOT NULL DEFAULT 'none'
                           CHECK (advance_kind IN ('none', 'full', 'fixed', 'percent')),
  ADD COLUMN advance_value bigint,
  ADD CONSTRAINT booking_services_advance_value_check
    CHECK ((advance_kind IN ('none', 'full')) = (advance_value IS NULL)),
  ADD CONSTRAINT booking_services_advance_fixed_check
    CHECK (advance_kind <> 'fixed' OR advance_value BETWEEN 100 AND price_paise),
  ADD CONSTRAINT booking_services_advance_percent_check
    CHECK (advance_kind <> 'percent' OR advance_value BETWEEN 1 AND 100),
  ADD CONSTRAINT booking_services_advance_price_check
    CHECK (advance_kind = 'none' OR price_paise >= 100);

-- Per bot (§11): a customer who cancels at least this long before the start gets the whole
-- advance back; later, it is kept.
ALTER TABLE booking_settings
  ADD COLUMN refund_deadline_minutes integer NOT NULL DEFAULT 1440
                                     CHECK (refund_deadline_minutes BETWEEN 0 AND 10080);

-- A booking's advance and its payment (§12, §13).
--
--   pending_payment  the customer said yes; the slot is theirs until hold_expires_at, the
--                    payment link's own expiry. Busy, like confirmed.
--
-- payment_status sums up its payments (booking_payments): none, awaiting (a link to pay),
-- paid, refund_pending, refunded, refund_failed (the owners were emailed), kept (cancelled late,
-- or a no-show: the business keeps the advance).
ALTER TABLE bookings DROP CONSTRAINT bookings_status_check,
  ADD CONSTRAINT bookings_status_check
    CHECK (status IN ('held', 'pending_payment', 'pending_approval', 'confirmed', 'completed',
                      'no_show', 'cancelled', 'expired'));

ALTER TABLE bookings
  -- Worked out when the slot is held, from the service's advance, and kept like the price.
  ADD COLUMN advance_paise    bigint NOT NULL DEFAULT 0 CHECK (advance_paise >= 0),
  ADD COLUMN payment_status   text NOT NULL DEFAULT 'none'
                              CHECK (payment_status IN ('none', 'awaiting', 'paid', 'refund_pending',
                                                        'refunded', 'refund_failed', 'kept')),
  -- The Razorpay payment link sent for it, and where it opens (the chat gets the address).
  ADD COLUMN payment_link_id  text CHECK (payment_link_id ~ '^plink_[A-Za-z0-9_-]{1,40}$'),
  ADD COLUMN payment_link_url text CHECK (payment_link_url ~ '^https?://[^\s]+$'
                                          AND length(payment_link_url) <= 300),
  ADD COLUMN paid_at          timestamptz,
  -- When the customer was told that cancelling now keeps the advance (§11): a cancellation
  -- goes ahead only once they answered that.
  ADD COLUMN cancel_warned_at timestamptz,
  ADD CONSTRAINT bookings_advance_kind_check CHECK (kind = 'booking' OR advance_paise = 0),
  ADD CONSTRAINT bookings_advance_price_check
    CHECK (price_paise IS NULL OR advance_paise <= price_paise),
  ADD CONSTRAINT bookings_pending_payment_check
    CHECK (status <> 'pending_payment' OR (hold_expires_at IS NOT NULL
                                           AND payment_link_id IS NOT NULL
                                           AND payment_link_url IS NOT NULL));

-- No double booking, with the new busy status: a booking waiting for its payment keeps the slot.
ALTER TABLE bookings DROP CONSTRAINT bookings_no_overlap;
ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap EXCLUDE USING gist (
  tenant_id WITH =,
  resource_id WITH =,
  tstzrange(starts_at, busy_until) WITH &&
) WHERE (status IN ('held', 'pending_payment', 'pending_approval', 'confirmed'));

-- A link is one booking's: a payment names its link, and the link its booking.
CREATE UNIQUE INDEX bookings_payment_link_idx ON bookings (tenant_id, payment_link_id)
  WHERE payment_link_id IS NOT NULL;
-- The worker's minute check: links waiting to be paid.
CREATE INDEX bookings_pending_payment_idx ON bookings (hold_expires_at)
  WHERE status = 'pending_payment';

-- One row per payment Replyo believed (Razorpay's API said it was captured): kept by the
-- business, or refunded. Razorpay's IDs and amounts only: never the payer's card, phone or email.
CREATE TABLE booking_payments (
  id                   uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id               uuid NOT NULL,
  -- The booking it pays for (a move carries it to the new booking).
  booking_id           uuid NOT NULL,
  provider             text NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  provider_payment_id  text NOT NULL CHECK (provider_payment_id ~ '^pay_[A-Za-z0-9_-]{1,40}$'),
  payment_link_id      text CHECK (payment_link_id ~ '^plink_[A-Za-z0-9_-]{1,40}$'),
  amount_paise         bigint NOT NULL CHECK (amount_paise > 0),
  --   captured        kept by the business (the booking's advance)
  --   refund_pending  to be refunded: tried now, then by the worker until Razorpay takes it
  --   refunded        Razorpay took the refund
  --   refund_failed   it kept failing: the owners were emailed; the dashboard can try again
  status               text NOT NULL
                       CHECK (status IN ('captured', 'refund_pending', 'refunded', 'refund_failed')),
  refund_reason        text CHECK (refund_reason IN ('customer_cancelled', 'team_cancelled',
                                                     'booking_gone', 'slot_taken',
                                                     'double_payment', 'manual')),
  refund_id            text CHECK (refund_id ~ '^rfnd_[A-Za-z0-9_-]{1,40}$'),
  refunded_paise       bigint NOT NULL DEFAULT 0
                       CHECK (refunded_paise >= 0 AND refunded_paise <= amount_paise),
  refund_attempts      integer NOT NULL DEFAULT 0 CHECK (refund_attempts >= 0),
  -- refund_pending: when to try next (also a short lease while one try runs).
  next_refund_at       timestamptz,
  last_error           text CHECK (length(last_error) <= 200),
  paid_at              timestamptz NOT NULL,
  refunded_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Believed once, however often Razorpay or the minute check reports it.
  UNIQUE (tenant_id, provider_payment_id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, booking_id) REFERENCES bookings (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'refund_pending') = (next_refund_at IS NOT NULL)),
  CHECK ((status = 'refunded') = (refunded_at IS NOT NULL)),
  CHECK ((status = 'captured') = (refund_reason IS NULL))
);
CREATE INDEX booking_payments_booking_idx ON booking_payments (tenant_id, booking_id);
CREATE INDEX booking_payments_refund_idx ON booking_payments (next_refund_at)
  WHERE status = 'refund_pending';

-- Razorpay's webhook deliveries to an account, by event ID: each is acted on once, however
-- often it comes. No payload is kept (a payment's carries the payer's email and phone).
CREATE TABLE booking_payment_events (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  event_id     text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  event        text NOT NULL CHECK (length(event) BETWEEN 1 AND 64),
  received_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, event_id)
);
CREATE INDEX booking_payment_events_received_idx ON booking_payment_events (received_at);

CREATE TRIGGER booking_payment_accounts_set_updated_at BEFORE UPDATE ON booking_payment_accounts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER booking_payments_set_updated_at BEFORE UPDATE ON booking_payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE booking_payment_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_payment_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_payment_accounts TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_payment_accounts TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_payments TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_payments TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE booking_payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_payment_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_payment_events TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON booking_payment_events TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- The owners hear when a refund keeps failing (§12): once per booking, through the outbox.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check,
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('lead', 'handoff_waiting', 'page_gone', 'booking_new', 'booking_cancelled',
                    'booking_refund_failed'));

-- A webhook names the payment account by its public ID, not the account: the one look across
-- accounts (like resolve_subscription).
CREATE FUNCTION resolve_booking_payment_account(p_public_id text)
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.tenant_id FROM booking_payment_accounts a WHERE a.public_id = p_public_id
$$;
REVOKE ALL ON FUNCTION resolve_booking_payment_account(text) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION resolve_booking_payment_account(text) TO replyo_app;

-- The worker's minute check, across accounts, IDs only (like bookings_work): links waiting to
-- be paid; for half an hour more, links of bookings that were paid or ended since (a payment
-- that was on its way when the link ran out or the booking was cancelled still counts, and so
-- does a second one); refunds due; and accounts with webhook events older than 90 days
-- (Razorpay retries for a day).
CREATE FUNCTION booking_payments_work(
  p_limit integer DEFAULT 200,
  -- Only these accounts; null: every account (the worker's normal run). Tests share a database.
  p_tenants uuid[] DEFAULT NULL
)
RETURNS TABLE (kind text, tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  (SELECT 'check_link'::text, b.tenant_id, b.id
     FROM bookings b
    WHERE b.status = 'pending_payment'
      AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
    ORDER BY b.hold_expires_at
    LIMIT p_limit)
  UNION ALL
  -- "Since" is when it stopped waiting for its payment (paid, cancelled, or its link ran out),
  -- not updated_at: a reminder or any later edit of the row must not restart the half hour.
  (SELECT 'check_late'::text, b.tenant_id, b.id
     FROM bookings b
    WHERE b.status <> 'pending_payment'
      AND b.payment_link_id IS NOT NULL
      AND GREATEST(b.paid_at, b.cancelled_at,
                   CASE WHEN b.status = 'expired' THEN b.hold_expires_at END)
          > now() - interval '30 minutes'
      AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
    ORDER BY GREATEST(b.paid_at, b.cancelled_at,
                      CASE WHEN b.status = 'expired' THEN b.hold_expires_at END)
    LIMIT p_limit)
  UNION ALL
  (SELECT 'refund'::text, p.tenant_id, p.id
     FROM booking_payments p
    WHERE p.status = 'refund_pending' AND p.next_refund_at <= now()
      AND (p_tenants IS NULL OR p.tenant_id = ANY (p_tenants))
    ORDER BY p.next_refund_at
    LIMIT p_limit)
  UNION ALL
  (SELECT DISTINCT ON (e.tenant_id) 'old_events'::text, e.tenant_id, e.id
     FROM booking_payment_events e
    WHERE e.received_at < now() - interval '90 days'
      AND (p_tenants IS NULL OR e.tenant_id = ANY (p_tenants))
    ORDER BY e.tenant_id, e.id
    LIMIT p_limit)
$$;

-- The app role's, like every lookup across accounts (0017 keeps PUBLIC out by default).
REVOKE ALL ON FUNCTION booking_payments_work(integer, uuid[]) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION booking_payments_work(integer, uuid[]) TO replyo_app;
