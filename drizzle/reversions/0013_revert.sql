-- Reverses drizzle/0013_s5_durable_attempts.sql. NOT in the journal: db:migrate never applies it.
-- Order: disable TOTP and recovery sign-in, deploy the previous verifier, wait 15 minutes, then run
-- this as the migrator. The two tables stay (dropping them is destructive and not authorised), and so
-- does the journal row: applying the change again needs a new forward migration.
BEGIN;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM auth_attempts
              WHERE outcome <> 'succeeded' AND created_at > clock_timestamp() - interval '15 minutes') THEN
    RAISE EXCEPTION 'attempts of the last 15 minutes still count: wait before reverting';
  END IF;
END
$guard$;
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
SET ROLE megagrupos_definer;
CREATE OR REPLACE FUNCTION auth_is_locked(p_user bigint)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT count(*) >= 5 FROM auth_events
   WHERE user_id = p_user AND at > now() - interval '15 minutes'
     AND kind IN ('totp_rejected', 'recovery_code_rejected');
$fn$;
DROP FUNCTION
  auth_verifier_begin_secret_login(text, text, integer),
  auth_verifier_begin_totp_confirm(bytea, integer),
  auth_verifier_finish_totp_login(bigint, bigint, bytea),
  auth_verifier_finish_totp_confirm(bigint, bytea, bigint),
  auth_verifier_finish_recovery_login(bigint, bytea, bytea),
  auth_reserve_attempt(bigint, text, integer),
  auth_close_attempt(bigint, text),
  auth_lockout_count(bigint);
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
REVOKE SELECT, INSERT, UPDATE ON auth_throttle, auth_attempts FROM megagrupos_definer;
COMMIT;
