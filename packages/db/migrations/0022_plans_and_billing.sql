-- 0022_plans_and_billing.sql
-- Phase 6, step 2: plans and billing, in Razorpay's test mode only (D-110, D-111).
--
--   * Three plans: a 14-day free trial and two paid ones, with demo prices. Each limits bots,
--     AI replies a month and team members.
--   * An account's billing state follows Razorpay's subscription, as Razorpay's own API reports
--     it after a signed webhook (or a "check again"): the browser's word is never taken.
--   * A failed payment is retried by Razorpay; once it gives up, the account has 7 days of
--     grace before its bots stop answering.

-- The plans: global, read by everyone, changed only by migrations and the operator command
-- that registers them with Razorpay (billing:plans).
CREATE TABLE plans (
  id               text PRIMARY KEY CHECK (id ~ '^[a-z]{1,20}$'),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  -- A month's price in paise; 0 for the trial.
  price_paise      integer NOT NULL CHECK (price_paise >= 0),
  bots_max         integer NOT NULL CHECK (bots_max >= 0),
  -- AI replies in a calendar month (UTC).
  ai_replies_max   integer NOT NULL CHECK (ai_replies_max >= 0),
  members_max      integer NOT NULL CHECK (members_max >= 1),
  -- The plan's ID in the Razorpay account, once registered (test mode).
  razorpay_plan_id text UNIQUE,
  sort             integer NOT NULL DEFAULT 0
);
COMMENT ON TABLE plans IS 'What an account may use: bots, AI replies a month, team members. Demo prices.';

-- 'demo' is never offered: Replyo gives it to its demo accounts ("comp"), with room to play.
INSERT INTO plans (id, name, price_paise, bots_max, ai_replies_max, members_max, sort) VALUES
  ('trial',   'Free trial',      0,  10,    500,  10, 0),
  ('starter', 'Starter',     49900,   3,   2000,   3, 1),
  ('growth',  'Growth',     149900,  10,  10000,  10, 2),
  ('demo',    'Demo',            0, 100, 100000, 100, 9);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM replyo_app;

-- The first checkout for a plan registers it with Razorpay; this records the ID, once. The app
-- can't change plans otherwise (prices, limits).
CREATE FUNCTION register_razorpay_plan(p_plan_id text, p_razorpay_plan_id text)
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE plans SET razorpay_plan_id = coalesce(razorpay_plan_id, p_razorpay_plan_id)
   WHERE id = p_plan_id
  RETURNING razorpay_plan_id
$$;
REVOKE ALL ON FUNCTION register_razorpay_plan(text, text) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION register_razorpay_plan(text, text) TO replyo_app;

ALTER TABLE tenants
  ADD COLUMN plan_id       text NOT NULL DEFAULT 'trial' REFERENCES plans (id),
  -- trialing → active ⇄ past_due → halted (7 days' grace) → lapsed; cancelled runs to the end
  -- of the paid month. comp: given by Replyo (the demo accounts), never billed.
  ADD COLUMN billing_state text NOT NULL DEFAULT 'trialing'
    CHECK (billing_state IN ('trialing', 'active', 'past_due', 'halted', 'cancelled', 'lapsed', 'comp')),
  ADD COLUMN trial_ends_at timestamptz NOT NULL DEFAULT now() + interval '14 days',
  -- The end of the month paid for (Razorpay's current_end).
  ADD COLUMN paid_until    timestamptz,
  -- Set when Razorpay gives up retrying a payment: the bots stop after it.
  ADD COLUMN grace_until   timestamptz;

-- Accounts from before billing (the demo accounts, anything made locally) keep working.
UPDATE tenants SET plan_id = 'demo', billing_state = 'comp';

-- An account's subscriptions, newest last. Razorpay's IDs only: no card or payer details.
CREATE TABLE subscriptions (
  id                       uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  plan_id                  text NOT NULL REFERENCES plans (id),
  razorpay_subscription_id text NOT NULL UNIQUE CHECK (razorpay_subscription_id ~ '^sub_[A-Za-z0-9_-]{1,40}$'),
  status                   text NOT NULL
    CHECK (status IN ('created', 'authenticated', 'active', 'pending', 'halted', 'cancelled',
                      'completed', 'expired', 'paused')),
  -- Razorpay's hosted page, where the owner pays.
  short_url                text,
  current_start            timestamptz,
  current_end              timestamptz,
  paid_count               integer NOT NULL DEFAULT 0 CHECK (paid_count >= 0),
  ended_at                 timestamptz,
  -- The owner cancelled: it runs to the end of the month already paid for.
  cancels_at_cycle_end     boolean NOT NULL DEFAULT false,
  created_by               uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  synced_at                timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX subscriptions_tenant_idx ON subscriptions (tenant_id, created_at);
CREATE TRIGGER subscriptions_set_updated_at BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subscriptions TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON subscriptions TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- A webhook names a Razorpay subscription, not an account: the one look across accounts.
CREATE FUNCTION resolve_subscription(p_razorpay_subscription_id text)
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.tenant_id FROM subscriptions s WHERE s.razorpay_subscription_id = p_razorpay_subscription_id
$$;
REVOKE ALL ON FUNCTION resolve_subscription(text) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION resolve_subscription(text) TO replyo_app;

-- Razorpay's webhook deliveries, by their event ID: each is acted on once, however often it
-- comes. Global (a delivery arrives before its account is known); no payload is kept — a
-- payment's carries the payer's email, phone and card digits.
CREATE TABLE razorpay_events (
  event_id                 text PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 100),
  event                    text NOT NULL CHECK (length(event) BETWEEN 1 AND 64),
  razorpay_subscription_id text,
  received_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX razorpay_events_received_idx ON razorpay_events (received_at);
