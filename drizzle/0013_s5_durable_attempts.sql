-- EXPERIMENTAL (docs/STAGE-5-S5-TOTP-ARCHITECTURE-PROPOSAL.md). Authorised for disposable databases
-- only. A guess at a secret is RESERVED (committed) before the verifier compares it, and counts as a
-- failure until the same transaction that issues the session marks it as succeeded.
-- Reversal: drizzle/reversions/0013_revert.sql (never applied by db:migrate).

-- No foreign key to users: inserting one would wait for whoever holds the user row FOR UPDATE.
CREATE TABLE auth_throttle (
  -- users.id, or 0: the one row updated for unknown accounts, so they fail the same way.
  user_id bigint PRIMARY KEY,
  reservations bigint NOT NULL DEFAULT 1
);
--> statement-breakpoint
CREATE TABLE auth_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('totp_login', 'totp_confirm', 'recovery_login')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'succeeded', 'rejected', 'expired')),
  decided_at timestamptz
);
--> statement-breakpoint
CREATE INDEX auth_attempts_user_created_idx ON auth_attempts (user_id, created_at);
--> statement-breakpoint
CREATE FUNCTION forbid_auth_attempts_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.outcome = 'pending' AND NEW.outcome <> 'pending'
     AND (NEW.id, NEW.user_id, NEW.kind, NEW.created_at, NEW.deadline_at)
         IS NOT DISTINCT FROM (OLD.id, OLD.user_id, OLD.kind, OLD.created_at, OLD.deadline_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'auth_attempts: a reservation is only ever decided once' USING ERRCODE = '42501';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER auth_attempts_decided_once BEFORE UPDATE OR DELETE ON auth_attempts
  FOR EACH ROW EXECUTE FUNCTION forbid_auth_attempts_change();
--> statement-breakpoint
CREATE TRIGGER auth_attempts_no_truncate BEFORE TRUNCATE ON auth_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_auth_attempts_change();
--> statement-breakpoint

-- What counts towards the lockout: the old events AND the reservations that did not succeed. The new
-- functions write event kinds that are NOT counted here, so nothing is counted twice.
CREATE FUNCTION auth_lockout_count(p_user bigint)
RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT (SELECT count(*) FROM auth_events
           WHERE user_id = p_user AND at > now() - interval '15 minutes'
             AND kind IN ('totp_rejected', 'recovery_code_rejected'))
       + (SELECT count(*) FROM auth_attempts
           WHERE user_id = p_user AND created_at > clock_timestamp() - interval '15 minutes'
             AND outcome <> 'succeeded');
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_reserve_attempt(p_user bigint, p_kind text, p_ttl_ms integer, OUT out_attempt bigint, OUT out_locked boolean)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  out_locked := false;
  -- The count below must see what the previous holder of the row committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'reservations require read committed' USING ERRCODE = '25001';
  END IF;
  IF p_ttl_ms IS NULL OR p_ttl_ms NOT BETWEEN 1 AND 3000 THEN
    RAISE EXCEPTION 'invalid reservation time' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('synchronous_commit', 'on', true);
  -- An UPDATE, not only a lock: it serialises every reservation of one user until COMMIT.
  INSERT INTO auth_throttle (user_id) VALUES (coalesce(p_user, 0))
    ON CONFLICT (user_id) DO UPDATE SET reservations = auth_throttle.reservations + 1;
  IF p_user IS NULL THEN RETURN; END IF;
  IF auth_lockout_count(p_user) >= 5 THEN out_locked := true; RETURN; END IF;
  INSERT INTO auth_attempts (user_id, kind, deadline_at)
  VALUES (p_user, p_kind, clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0))
  RETURNING id INTO out_attempt;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_close_attempt(p_attempt bigint, p_outcome text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  UPDATE auth_attempts SET outcome = p_outcome, decided_at = clock_timestamp()
   WHERE id = p_attempt AND outcome = 'pending';
$fn$;
--> statement-breakpoint

-- Reservation for a sign-in by secret. 'ok' | 'locked' | 'none' (unknown, inactive or no factor).
CREATE FUNCTION auth_verifier_begin_secret_login(p_email text, p_kind text, p_ttl_ms integer,
  OUT out_status text, OUT out_attempt bigint, OUT out_secret_enc bytea, OUT out_last_step bigint)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_user bigint;
  r record;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('totp_login', 'recovery_login') THEN
    RAISE EXCEPTION 'unknown attempt kind' USING ERRCODE = '22023';
  END IF;
  SELECT u.id INTO v_user FROM users u WHERE u.email = lower(btrim(p_email)) AND u.state = 'active';
  IF v_user IS NOT NULL AND p_kind = 'totp_login' THEN
    SELECT t.secret_enc, t.last_step INTO out_secret_enc, out_last_step FROM totp_factors t
     WHERE t.user_id = v_user AND t.revoked_at IS NULL AND t.confirmed_at IS NOT NULL;
    IF NOT FOUND THEN v_user := NULL; END IF;
  END IF;
  SELECT * INTO r FROM auth_reserve_attempt(v_user, p_kind, p_ttl_ms);
  out_attempt := r.out_attempt;
  out_status := CASE WHEN v_user IS NULL THEN 'none' WHEN r.out_locked THEN 'locked' ELSE 'ok' END;
  IF out_status <> 'ok' THEN out_secret_enc := NULL; out_last_step := NULL; END IF;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_begin_totp_confirm(p_session_hash bytea, p_ttl_ms integer,
  OUT out_status text, OUT out_attempt bigint, OUT out_secret_enc bytea, OUT out_last_step bigint)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
  v_user bigint;
  r record;
BEGIN
  -- Read only and without locking the user row: the decision re-checks the session under lock.
  SELECT x.* INTO s FROM sessions x
   WHERE x.token_hash = p_session_hash AND x.revoked_at IS NULL AND x.expires_at > now();
  IF s.id IS NOT NULL THEN
    SELECT t.user_id, t.secret_enc, t.last_step INTO v_user, out_secret_enc, out_last_step
      FROM totp_factors t WHERE t.user_id = s.user_id AND t.revoked_at IS NULL AND t.confirmed_at IS NULL;
  END IF;
  SELECT * INTO r FROM auth_reserve_attempt(v_user, 'totp_confirm', p_ttl_ms);
  out_attempt := r.out_attempt;
  out_status := CASE WHEN v_user IS NULL THEN 'none' WHEN r.out_locked THEN 'locked' ELSE 'ok' END;
  IF out_status <> 'ok' THEN out_secret_enc := NULL; out_last_step := NULL; END IF;
END
$fn$;
--> statement-breakpoint

-- The single decision of a TOTP sign-in, for a right code (p_step) and a wrong one (NULL) alike.
CREATE FUNCTION auth_verifier_finish_totp_login(p_attempt bigint, p_step bigint, p_token_hash bytea, OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a auth_attempts;
  u users;
  v_factor bigint;
  v_verification bigint;
BEGIN
  SELECT * INTO a FROM auth_attempts WHERE id = p_attempt FOR UPDATE;
  IF NOT FOUND OR a.kind <> 'totp_login' OR a.outcome <> 'pending' THEN out_status := 'rejected_attempt'; RETURN; END IF;
  SELECT * INTO u FROM users WHERE id = a.user_id FOR UPDATE;
  IF clock_timestamp() >= a.deadline_at THEN
    PERFORM auth_close_attempt(a.id, 'expired'); out_status := 'rejected_deadline'; RETURN;
  END IF;
  IF u.state = 'active' AND p_step > 0 AND length(p_token_hash) = 32 THEN
    UPDATE totp_factors SET last_step = p_step
     WHERE user_id = a.user_id AND revoked_at IS NULL AND confirmed_at IS NOT NULL AND last_step < p_step
    RETURNING id INTO v_factor;
  END IF;
  IF v_factor IS NULL THEN
    PERFORM auth_close_attempt(a.id, 'rejected');
    PERFORM auth_record_event('totp_attempt_rejected', a.user_id, NULL, NULL, '{}'::jsonb);
    out_status := 'rejected_code'; RETURN;
  END IF;
  INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (a.user_id, 'totp', 1, false) RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at)
  VALUES (p_token_hash, a.user_id, 1, 'totp', v_verification, now() + interval '15 minutes');
  PERFORM auth_record_event('totp_session_issued', a.user_id, NULL, NULL, '{"aal":1}'::jsonb);
  PERFORM auth_close_attempt(a.id, 'succeeded');
  -- Again, after the last statement that could have waited: a late session is rolled back.
  IF clock_timestamp() >= a.deadline_at THEN
    RAISE EXCEPTION 'attempt deadline passed' USING ERRCODE = 'MG001';
  END IF;
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_finish_totp_confirm(p_attempt bigint, p_session_hash bytea, p_step bigint, OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a auth_attempts;
  s sessions;
BEGIN
  SELECT * INTO a FROM auth_attempts WHERE id = p_attempt FOR UPDATE;
  IF NOT FOUND OR a.kind <> 'totp_confirm' OR a.outcome <> 'pending' THEN out_status := 'rejected_attempt'; RETURN; END IF;
  -- Locks the user row, then the session.
  s := auth_resolve_session(p_session_hash, 1::smallint, 0, true, false);
  IF clock_timestamp() >= a.deadline_at THEN
    PERFORM auth_close_attempt(a.id, 'expired'); out_status := 'rejected_deadline'; RETURN;
  END IF;
  out_status := 'rejected_code';
  IF s.id IS NOT NULL AND s.user_id = a.user_id AND p_step > 0 THEN
    out_status := auth_verifier_confirm_totp(p_session_hash, p_step);
  END IF;
  IF out_status <> 'ok' THEN
    PERFORM auth_close_attempt(a.id, 'rejected');
    PERFORM auth_record_event('totp_attempt_rejected', a.user_id, NULL, NULL, '{"reason":"enrollment"}'::jsonb);
    RETURN;
  END IF;
  PERFORM auth_close_attempt(a.id, 'succeeded');
  IF clock_timestamp() >= a.deadline_at THEN
    RAISE EXCEPTION 'attempt deadline passed' USING ERRCODE = 'MG001';
  END IF;
END
$fn$;
--> statement-breakpoint
-- The recovery code is still compared inside the database; the reservation is already committed.
CREATE FUNCTION auth_verifier_finish_recovery_login(p_attempt bigint, p_code_hash bytea, p_token_hash bytea, OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a auth_attempts;
  u users;
  v_code bigint;
  v_verification bigint;
BEGIN
  SELECT * INTO a FROM auth_attempts WHERE id = p_attempt FOR UPDATE;
  IF NOT FOUND OR a.kind <> 'recovery_login' OR a.outcome <> 'pending' THEN out_status := 'rejected_attempt'; RETURN; END IF;
  SELECT * INTO u FROM users WHERE id = a.user_id FOR UPDATE;
  IF clock_timestamp() >= a.deadline_at THEN
    PERFORM auth_close_attempt(a.id, 'expired'); out_status := 'rejected_deadline'; RETURN;
  END IF;
  IF u.state = 'active' AND length(p_code_hash) = 32 AND length(p_token_hash) = 32 THEN
    UPDATE recovery_codes SET used_at = now()
     WHERE user_id = a.user_id AND code_hash = p_code_hash AND used_at IS NULL AND revoked_at IS NULL
    RETURNING id INTO v_code;
  END IF;
  IF v_code IS NULL THEN
    PERFORM auth_close_attempt(a.id, 'rejected');
    PERFORM auth_record_event('recovery_attempt_rejected', a.user_id, NULL, NULL, '{}'::jsonb);
    out_status := 'rejected_code'; RETURN;
  END IF;
  INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (a.user_id, 'recovery_code', 1, false) RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at)
  VALUES (p_token_hash, a.user_id, 1, 'recovery_code', v_verification, now() + interval '15 minutes');
  PERFORM auth_record_event('recovery_code_session_issued', a.user_id, NULL, NULL, '{"aal":1}'::jsonb);
  PERFORM auth_close_attempt(a.id, 'succeeded');
  IF clock_timestamp() >= a.deadline_at THEN
    RAISE EXCEPTION 'attempt deadline passed' USING ERRCODE = 'MG001';
  END IF;
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE ON auth_throttle, auth_attempts TO megagrupos_definer;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  forbid_auth_attempts_change(),
  auth_lockout_count(bigint),
  auth_reserve_attempt(bigint, text, integer),
  auth_close_attempt(bigint, text),
  auth_verifier_begin_secret_login(text, text, integer),
  auth_verifier_begin_totp_confirm(bytea, integer),
  auth_verifier_finish_totp_login(bigint, bigint, bytea),
  auth_verifier_finish_totp_confirm(bigint, bytea, bigint),
  auth_verifier_finish_recovery_login(bigint, bytea, bytea)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  auth_verifier_begin_secret_login(text, text, integer),
  auth_verifier_begin_totp_confirm(bytea, integer),
  auth_verifier_finish_totp_login(bigint, bigint, bytea),
  auth_verifier_finish_totp_confirm(bigint, bytea, bigint),
  auth_verifier_finish_recovery_login(bigint, bytea, bytea)
TO megagrupos_auth_verifier;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_lockout_count(bigint) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_reserve_attempt(bigint, text, integer) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_close_attempt(bigint, text) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_verifier_begin_secret_login(text, text, integer) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_verifier_begin_totp_confirm(bytea, integer) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_verifier_finish_totp_login(bigint, bigint, bytea) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_verifier_finish_totp_confirm(bigint, bytea, bigint) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_verifier_finish_recovery_login(bigint, bytea, bytea) OWNER TO megagrupos_definer;
--> statement-breakpoint
SET ROLE megagrupos_definer;
--> statement-breakpoint
-- The old sign-in functions (still granted: removing them is a later migration) also see the
-- reservations, so an old and a new verifier share one limit.
CREATE OR REPLACE FUNCTION auth_is_locked(p_user bigint)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT auth_lockout_count(p_user) >= 5;
$fn$;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
