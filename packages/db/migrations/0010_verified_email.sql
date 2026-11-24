-- 0010_verified_email.sql
-- Prepared before Phases 3 and 5 are built in parallel (docs/TRACKS.md, D-058): where a
-- verified email lives. A logged-in web user's identity token, signed by the owner's server,
-- may carry an email (ARCHITECTURE §18.10, Phase 3), and order tools may match orders on it
-- (D-015, Phase 5). Phone numbers already have the same pair: phone_e164, phone_verified_at.
ALTER TABLE contacts
  ADD COLUMN email text CHECK (length(email) BETWEEN 3 AND 320),
  ADD COLUMN email_verified_at timestamptz,
  ADD CONSTRAINT contacts_verified_email_has_email
    CHECK (email_verified_at IS NULL OR email IS NOT NULL);
