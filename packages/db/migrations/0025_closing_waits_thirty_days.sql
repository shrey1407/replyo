-- 0025_closing_waits_thirty_days.sql
-- Review fix: the database itself keeps an account's 30 days (D-108). delete_closed_account
-- (0021) deletes an account once its closes_at has passed, and the app role may write
-- closes_at: a bug, or a stolen app connection, could set it to yesterday and have the account
-- deleted that night. Now the app role may only set it at least 30 days ahead (a few minutes'
-- slack for clocks), or clear it (the owner keeps the account). Replyo's operators and the
-- migrator are not held to it.

CREATE FUNCTION tenants_closing_waits_thirty_days()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user = 'replyo_app'
     AND NEW.closes_at IS NOT NULL
     AND NEW.closes_at IS DISTINCT FROM OLD.closes_at
     AND NEW.closes_at < now() + interval '30 days' - interval '5 minutes' THEN
    RAISE EXCEPTION 'an account can only be set to close 30 days from now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenants_closing_waits_thirty_days BEFORE UPDATE OF closes_at ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenants_closing_waits_thirty_days();
