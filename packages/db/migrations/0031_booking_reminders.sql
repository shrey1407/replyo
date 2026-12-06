-- 0031_booking_reminders.sql
-- Bookings, milestone 3 (docs/BOOKINGS.md §15): reminders before a booking, in the customer's
-- own chat; WhatsApp templates for when WhatsApp allows nothing else (more than 24 hours since
-- the customer last wrote); and an email to the owners when a request has waited 30 minutes for
-- approval. Each reminder and each email goes once: the booking remembers it.
-- Design: docs/BOOKINGS.md §15–§16.

-- Per bot (§15): a reminder 24 hours before, and one this many hours before (0: none). At most
-- 12, so the second always comes after the first.
ALTER TABLE booking_settings
  ADD COLUMN remind_day_before   boolean NOT NULL DEFAULT true,
  ADD COLUMN remind_hours_before integer NOT NULL DEFAULT 2
                                 CHECK (remind_hours_before BETWEEN 0 AND 12);

-- Each reminder, dealt with once (the worker's five-minute job, core/bookings/reminders.ts):
-- when, and how it went —
--   sent         a message in their chat (on WhatsApp after 24 hours, a template); the message
--                says how it was delivered.
--   no_template  WhatsApp, more than 24 hours since they last wrote, and no reminder template
--                set for the account: WhatsApp would refuse anything else.
--   not_allowed  their chat can't take it now: they blocked the bot or turned automated
--                messages off, its channel is off, or the account is paused.
-- The message goes when its chat or the person goes (erasure, retention); the outcome stays.
-- approval_alerted_at: the owners were emailed that it has waited 30 minutes for approval.
ALTER TABLE bookings
  ADD COLUMN day_reminder_at            timestamptz,
  ADD COLUMN day_reminder               text
                                        CHECK (day_reminder IN ('sent', 'no_template', 'not_allowed')),
  ADD COLUMN day_reminder_message_id    uuid,
  ADD COLUMN hours_reminder_at          timestamptz,
  ADD COLUMN hours_reminder             text
                                        CHECK (hours_reminder IN ('sent', 'no_template', 'not_allowed')),
  ADD COLUMN hours_reminder_message_id  uuid,
  ADD COLUMN approval_alerted_at        timestamptz,
  ADD CONSTRAINT bookings_day_reminder_pair_check
    CHECK ((day_reminder_at IS NULL) = (day_reminder IS NULL)),
  ADD CONSTRAINT bookings_hours_reminder_pair_check
    CHECK ((hours_reminder_at IS NULL) = (hours_reminder IS NULL)),
  ADD CONSTRAINT bookings_day_reminder_message_fkey
    FOREIGN KEY (tenant_id, day_reminder_message_id) REFERENCES messages (tenant_id, id)
    ON DELETE SET NULL (day_reminder_message_id),
  ADD CONSTRAINT bookings_hours_reminder_message_fkey
    FOREIGN KEY (tenant_id, hours_reminder_message_id) REFERENCES messages (tenant_id, id)
    ON DELETE SET NULL (hours_reminder_message_id);

-- A deleted message finds the booking that points at it by these (0026's rule).
CREATE INDEX bookings_day_reminder_message_idx ON bookings (tenant_id, day_reminder_message_id)
  WHERE day_reminder_message_id IS NOT NULL;
CREATE INDEX bookings_hours_reminder_message_idx ON bookings (tenant_id, hours_reminder_message_id)
  WHERE hours_reminder_message_id IS NOT NULL;
-- The five-minute job: confirmed bookings from a chat, by start.
CREATE INDEX bookings_reminders_idx ON bookings (starts_at)
  WHERE status = 'confirmed' AND kind = 'booking' AND conversation_id IS NOT NULL;

-- The WhatsApp templates an account set up for bookings (§15), per account: templates belong to
-- the business's WhatsApp account at Meta, approved there under a name and a language. Only
-- what to send: the text is Meta's (the dashboard shows the words to submit for approval).
--   booking_reminder  the reminder before a booking
--   booking_update    the team approved, declined or cancelled a booking
CREATE TABLE whatsapp_templates (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('booking_reminder', 'booking_update')),
  -- As WhatsApp Manager has it: lowercase letters, digits and underscores, up to 512 (a
  -- PostgreSQL pattern can't count past 255, so the length is checked apart).
  name        text NOT NULL CHECK (name ~ '^[a-z0-9_]+$' AND length(name) <= 512),
  -- The language it was approved in: en, en_US, hi.
  language    text NOT NULL CHECK (language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, purpose)
);

CREATE TRIGGER whatsapp_templates_set_updated_at BEFORE UPDATE ON whatsapp_templates
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE whatsapp_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON whatsapp_templates TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON whatsapp_templates TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- The owners hear when a request has waited 30 minutes for their approval (§15): booking_waiting,
-- the subject is the booking, once. Another migration of the same weeks (0030, milestone 2) may
-- add kinds of its own, so the ones already allowed are kept, whatever they are.
DO $$
DECLARE
  allowed text[];
BEGIN
  SELECT array_agg(DISTINCT m.parts[1]) INTO allowed
    FROM pg_constraint c,
         regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m (parts)
   WHERE c.conrelid = 'notifications'::regclass AND c.conname = 'notifications_kind_check';
  IF allowed IS NULL OR NOT 'booking_new' = ANY (allowed) THEN
    RAISE EXCEPTION 'notifications_kind_check is not what 0029 left: check it by hand';
  END IF;
  allowed := array_append(array_remove(allowed, 'booking_waiting'), 'booking_waiting');
  ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
  -- Written as a list again (kind IN (…)), so the next migration can read it the same way.
  EXECUTE format(
    'ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (%s))',
    (SELECT string_agg(quote_literal(k), ', ' ORDER BY k) FROM unnest(allowed) AS k));
END
$$;

-- The five-minute job, across accounts, IDs only (like bookings_work):
--   day      confirmed bookings from a chat entering the 24 hours before their start, not yet
--            reminded, made at least an hour before that (someone who books for tomorrow
--            evening at 5 pm today has just read the confirmation), and not yet inside the
--            second reminder's hours (late, after an outage: one reminder, the closer one);
--   hours    the same for the bot's hours-before reminder;
--   waiting  requests waiting 30 minutes for approval, the owners not yet told.
-- Never after the start. Bots without a settings row use the defaults (on, 2 hours); deleted
-- bots are left alone. The app checks each one again in its own account.
CREATE FUNCTION booking_reminders_work(
  p_limit integer DEFAULT 200,
  -- Only these accounts; null: every account (the worker's normal run). Tests share a database.
  p_tenants uuid[] DEFAULT NULL
)
RETURNS TABLE (kind text, tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH ahead AS (
    SELECT b.tenant_id, b.id, b.starts_at, b.created_at, b.day_reminder_at, b.hours_reminder_at,
           coalesce(s.remind_day_before, true) AS day_on,
           make_interval(hours => coalesce(s.remind_hours_before, 2)) AS hours_before,
           coalesce(s.remind_hours_before, 2) > 0 AS hours_on
      FROM bookings b
      JOIN bots bot ON bot.tenant_id = b.tenant_id AND bot.id = b.bot_id AND bot.deleted_at IS NULL
      LEFT JOIN booking_settings s ON s.tenant_id = b.tenant_id AND s.bot_id = b.bot_id
     WHERE b.status = 'confirmed' AND b.kind = 'booking' AND b.conversation_id IS NOT NULL
       AND b.starts_at > now() AND b.starts_at <= now() + interval '24 hours'
       AND (b.day_reminder_at IS NULL OR b.hours_reminder_at IS NULL)
       AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
  )
  (SELECT 'day'::text, a.tenant_id, a.id
     FROM ahead a
    WHERE a.day_on AND a.day_reminder_at IS NULL
      AND a.created_at <= a.starts_at - interval '25 hours'
      AND NOT (a.hours_on AND a.starts_at - a.hours_before <= now())
    ORDER BY a.starts_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'hours'::text, a.tenant_id, a.id
     FROM ahead a
    WHERE a.hours_on AND a.hours_reminder_at IS NULL
      AND a.starts_at - a.hours_before <= now()
      AND a.created_at <= a.starts_at - a.hours_before - interval '1 hour'
    ORDER BY a.starts_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'waiting'::text, b.tenant_id, b.id
     FROM bookings b
    WHERE b.status = 'pending_approval' AND b.approval_alerted_at IS NULL
      AND b.created_at <= now() - interval '30 minutes'
      AND (p_tenants IS NULL OR b.tenant_id = ANY (p_tenants))
    ORDER BY b.created_at
    LIMIT p_limit)
$$;

-- The app role's, like every lookup across accounts (0017 keeps PUBLIC out by default).
REVOKE ALL ON FUNCTION booking_reminders_work(integer, uuid[]) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION booking_reminders_work(integer, uuid[]) TO replyo_app;
