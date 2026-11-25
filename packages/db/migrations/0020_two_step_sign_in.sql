-- 0020_two_step_sign_in.sql
-- Phase 6, step 1b: two-step sign-in (D-107). After the password, a six-digit code from an
-- authenticator app on the person's phone, or one of ten one-time backup codes. Optional for
-- everyone; owners are nudged to turn it on. Both tables are the sign-in library's (Better
-- Auth's two-factor plugin), so they are global like the other auth_ tables (D-070).

-- On only once the first code from the app has been checked (setting up is not turning on).
ALTER TABLE auth_users ADD COLUMN two_factor_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE auth_two_factors (
  id                        uuid PRIMARY KEY DEFAULT uuid_v7(),
  -- One per person: setting up again replaces an unfinished set-up.
  user_id                   uuid NOT NULL UNIQUE REFERENCES auth_users (id) ON DELETE CASCADE,
  -- The authenticator app's secret, encrypted by the sign-in library with a key derived from
  -- AUTH_SECRET: a database reader alone can't make codes.
  secret                    text NOT NULL,
  -- The backup codes still unused, a JSON list encrypted the same way.
  backup_codes              text NOT NULL,
  -- False while set-up waits for the first code from the app.
  verified                  boolean NOT NULL DEFAULT true,
  -- Wrong codes in a row at sign-in; ten lock the second step for 15 minutes.
  failed_verification_count integer NOT NULL DEFAULT 0 CHECK (failed_verification_count >= 0),
  locked_until              timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE auth_two_factors IS
  'Two-step sign-in: an authenticator app''s secret and backup codes, both encrypted.';

CREATE TRIGGER auth_two_factors_set_updated_at BEFORE UPDATE ON auth_two_factors
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
