-- Stage S2 (security plan, sections 4 and 7.2; docs/STAGE-5-S2-PROPOSAL.md): staff users, passkeys,
-- TOTP, recovery codes, invitations, sessions and an append-only authentication log, plus the
-- SECURITY DEFINER functions that are the only way to use them.
-- Additive: no existing table is altered. Applied only by an explicit db:migrate. No data is created.
--
-- Trust model:
--   * megagrupos_app_admin (the web application) can only VALIDATE and END a session: it can never
--     create, renew, elevate or reauthenticate one.
--   * megagrupos_auth_verifier (a separate process with its own login and secrets) is the only role
--     that can issue sessions. It verifies the WebAuthn signature in application code (the database
--     cannot). The database re-checks every fact it CAN check (challenge, credential and user state,
--     origin, counter, user verification) and records them, but those fields are consistency checks
--     and an audit trail, NOT an independent cryptographic proof: if the verifier role is
--     compromised it can still lie about the signature. Hence a separate role, separate secrets,
--     the audit trail and the alerts described in the proposal.
--   * No application role has any privilege on any table created here.
--   * Tokens never reach the database: only their SHA-256 hash (32 bytes) is sent and stored.

-- 1. The verifier role (cluster-wide, like the roles of 0006). NOLOGIN here; an operator enables
--    login, sets the password and restricts its origin in pg_hba outside the repository.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'megagrupos_auth_verifier') THEN
    BEGIN
      CREATE ROLE megagrupos_auth_verifier NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
    EXCEPTION
      WHEN duplicate_object OR unique_violation THEN
        NULL;
      WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'role megagrupos_auth_verifier does not exist and this role cannot create it: run "pnpm db:roles" with an administrator connection first'
          USING ERRCODE = '42501';
    END;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'megagrupos_auth_verifier'
       AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role megagrupos_auth_verifier has a privileged attribute; refusing to continue' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
     WHERE u.rolname = 'megagrupos_auth_verifier'
        OR g.rolname = 'megagrupos_auth_verifier'
  ) THEN
    RAISE EXCEPTION 'megagrupos_auth_verifier must have no role memberships in either direction' USING ERRCODE = '42501';
  END IF;
END
$roles$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO megagrupos_auth_verifier;
--> statement-breakpoint

-- 2. Tables. All owned by the migration runner; nobody else has any privilege on them except the
--    definer role (below), which only the SECURITY DEFINER functions use.
CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL,
  display_name text NOT NULL,
  state text NOT NULL DEFAULT 'invited',
  is_emergency boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  disabled_at timestamptz,
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)) AND email ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND length(email) <= 254),
  CONSTRAINT users_display_name_length CHECK (length(display_name) BETWEEN 1 AND 100),
  CONSTRAINT users_state_valid CHECK (state IN ('invited', 'active', 'recovering', 'disabled')),
  CONSTRAINT users_disabled_has_date CHECK ((state = 'disabled') = (disabled_at IS NOT NULL))
);
--> statement-breakpoint
-- Schema only in S2: the meaning of roles and scopes, and every read of this table, belong to S3.
CREATE TABLE role_assignments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  role text NOT NULL,
  scope text NOT NULL,
  granted_by bigint REFERENCES users (id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT role_assignments_role_length CHECK (length(role) BETWEEN 1 AND 50),
  CONSTRAINT role_assignments_scope_length CHECK (length(scope) BETWEEN 1 AND 50)
);
--> statement-breakpoint
-- Origins and relying-party id the deployment accepts (filled by the operator). Empty table: every
-- login completion is refused.
CREATE TABLE auth_config (
  id smallint PRIMARY KEY DEFAULT 1,
  rp_id text NOT NULL,
  origins text[] NOT NULL,
  CONSTRAINT auth_config_single_row CHECK (id = 1),
  CONSTRAINT auth_config_origins_count CHECK (cardinality(origins) BETWEEN 1 AND 10),
  CONSTRAINT auth_config_rp_id_length CHECK (length(rp_id) BETWEEN 1 AND 253)
);
--> statement-breakpoint
CREATE TABLE webauthn_credentials (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  credential_id bytea NOT NULL,
  public_key bytea NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  device_type text NOT NULL,
  backed_up boolean NOT NULL DEFAULT false,
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  blocked_at timestamptz,
  blocked_reason text,
  CONSTRAINT webauthn_credentials_credential_id_key UNIQUE (credential_id),
  CONSTRAINT webauthn_credentials_credential_id_length CHECK (length(credential_id) BETWEEN 16 AND 1023),
  CONSTRAINT webauthn_credentials_public_key_length CHECK (length(public_key) BETWEEN 32 AND 2048),
  CONSTRAINT webauthn_credentials_sign_count_range CHECK (sign_count BETWEEN 0 AND 4294967295),
  CONSTRAINT webauthn_credentials_device_type_valid CHECK (device_type IN ('singleDevice', 'multiDevice')),
  CONSTRAINT webauthn_credentials_label_length CHECK (length(label) BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE INDEX webauthn_credentials_user_idx ON webauthn_credentials (user_id);
--> statement-breakpoint
CREATE TABLE totp_factors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  secret_enc bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  last_step bigint NOT NULL DEFAULT 0,
  revoked_at timestamptz,
  CONSTRAINT totp_factors_secret_length CHECK (length(secret_enc) BETWEEN 28 AND 512)
);
--> statement-breakpoint
CREATE UNIQUE INDEX totp_factors_one_live_per_user ON totp_factors (user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE recovery_codes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  code_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT recovery_codes_hash_key UNIQUE (code_hash),
  CONSTRAINT recovery_codes_hash_length CHECK (length(code_hash) = 32)
);
--> statement-breakpoint
CREATE TABLE invitations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL,
  purpose text NOT NULL,
  created_by text NOT NULL DEFAULT 'operator',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT invitations_token_hash_key UNIQUE (token_hash),
  CONSTRAINT invitations_token_hash_length CHECK (length(token_hash) = 32),
  CONSTRAINT invitations_purpose_valid CHECK (purpose IN ('enroll', 'recovery')),
  CONSTRAINT invitations_expiry_after_creation CHECK (expires_at > created_at)
);
--> statement-breakpoint
CREATE TABLE sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash bytea NOT NULL,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  aal smallint NOT NULL,
  method text NOT NULL,
  login_verification_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  reauthenticated_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT sessions_token_hash_length CHECK (length(token_hash) = 32),
  CONSTRAINT sessions_verification_key UNIQUE (login_verification_id),
  CONSTRAINT sessions_aal_valid CHECK (aal IN (1, 2)),
  CONSTRAINT sessions_method_matches_aal CHECK ((aal = 2) = (method = 'passkey')),
  CONSTRAINT sessions_method_valid CHECK (method IN ('passkey', 'invitation', 'totp', 'recovery_code')),
  CONSTRAINT sessions_absolute_lifetime CHECK (
    (aal = 2 AND expires_at <= created_at + interval '8 hours')
    OR (aal = 1 AND expires_at <= created_at + interval '15 minutes')
  )
);
--> statement-breakpoint
CREATE INDEX sessions_user_idx ON sessions (user_id);
--> statement-breakpoint
CREATE TABLE webauthn_challenges (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  challenge bytea NOT NULL,
  purpose text NOT NULL,
  user_id bigint REFERENCES users (id) ON DELETE RESTRICT,
  session_id bigint REFERENCES sessions (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT webauthn_challenges_challenge_key UNIQUE (challenge),
  CONSTRAINT webauthn_challenges_challenge_length CHECK (length(challenge) = 32),
  CONSTRAINT webauthn_challenges_purpose_valid CHECK (purpose IN ('login', 'registration', 'reauth')),
  CONSTRAINT webauthn_challenges_lifetime CHECK (expires_at > created_at AND expires_at <= created_at + interval '5 minutes'),
  CONSTRAINT webauthn_challenges_bound_to_session CHECK ((purpose = 'login') OR session_id IS NOT NULL)
);
--> statement-breakpoint
-- What the verifier reported for each session it issued. Consistency checks and an audit trail, not
-- a cryptographic proof (see the header). The CHECK ties the shape of the facts to the level: a
-- level-2 session needs a consumed challenge, a credential and user verification on record.
CREATE TABLE login_verifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  kind text NOT NULL,
  aal smallint NOT NULL,
  credential_id bigint REFERENCES webauthn_credentials (id) ON DELETE RESTRICT,
  challenge_id bigint REFERENCES webauthn_challenges (id) ON DELETE RESTRICT,
  user_verified boolean NOT NULL,
  origin text,
  counter_before bigint,
  counter_after bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT login_verifications_challenge_key UNIQUE (challenge_id),
  CONSTRAINT login_verifications_kind_valid CHECK (kind IN ('login', 'reauth', 'invitation', 'totp', 'recovery_code')),
  CONSTRAINT login_verifications_shape CHECK (
    (kind IN ('login', 'reauth') AND aal = 2 AND credential_id IS NOT NULL AND challenge_id IS NOT NULL AND user_verified AND origin IS NOT NULL)
    OR (kind IN ('invitation', 'totp', 'recovery_code') AND aal = 1 AND credential_id IS NULL AND challenge_id IS NULL AND NOT user_verified)
  )
);
--> statement-breakpoint
ALTER TABLE sessions
  ADD CONSTRAINT sessions_login_verification_fk
  FOREIGN KEY (login_verification_id) REFERENCES login_verifications (id) ON DELETE RESTRICT;
--> statement-breakpoint
-- Responsible people who run the administrator-recovery procedure (operator side, not users). Each
-- holds a high-entropy proof token delivered out of band; only its SHA-256 is stored. Registering or
-- revoking one is an owner action recorded in auth_events. The identity is controlled data, not free text.
CREATE TABLE operator_identities (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  label text NOT NULL,
  kind text NOT NULL,
  proof_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT operator_identities_label_key UNIQUE (label),
  CONSTRAINT operator_identities_proof_key UNIQUE (proof_hash),
  CONSTRAINT operator_identities_label_length CHECK (length(label) BETWEEN 1 AND 50),
  CONSTRAINT operator_identities_kind_valid CHECK (kind IN ('responsible', 'emergency_authorizer')),
  CONSTRAINT operator_identities_proof_length CHECK (length(proof_hash) = 32)
);
--> statement-breakpoint
-- opener_proof and authorizer_proof carry a presented proof token only for the INSERT: the BEFORE INSERT
-- trigger verifies them and clears them, and the CHECKs prove nothing is ever stored.
CREATE TABLE recovery_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject_user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  opened_by bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  emergency boolean NOT NULL DEFAULT false,
  emergency_authorized_by bigint REFERENCES operator_identities (id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT now(),
  not_before timestamptz NOT NULL,
  cancelled_at timestamptz,
  cancelled_by bigint REFERENCES users (id) ON DELETE RESTRICT,
  completed_at timestamptz,
  opener_proof bytea,
  authorizer_proof bytea,
  CONSTRAINT recovery_requests_security_delay CHECK (not_before >= opened_at + interval '24 hours'),
  CONSTRAINT recovery_requests_not_both CHECK (cancelled_at IS NULL OR completed_at IS NULL),
  CONSTRAINT recovery_requests_emergency_authorized CHECK (emergency = (emergency_authorized_by IS NOT NULL)),
  CONSTRAINT recovery_requests_proofs_not_stored CHECK (opener_proof IS NULL AND authorizer_proof IS NULL)
);
--> statement-breakpoint
CREATE TABLE recovery_approvals (
  request_id bigint NOT NULL REFERENCES recovery_requests (id) ON DELETE RESTRICT,
  approver_user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  approved_at timestamptz NOT NULL DEFAULT now(),
  -- The registered responsible person who validated this approver out of band (D4).
  validated_by bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  validator_proof bytea,
  PRIMARY KEY (request_id, approver_user_id),
  CONSTRAINT recovery_approvals_proof_not_stored CHECK (validator_proof IS NULL)
);
--> statement-breakpoint
CREATE TABLE auth_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  user_id bigint REFERENCES users (id) ON DELETE RESTRICT,
  session_id bigint REFERENCES sessions (id) ON DELETE RESTRICT,
  credential_id bigint REFERENCES webauthn_credentials (id) ON DELETE RESTRICT,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT auth_events_kind_length CHECK (length(kind) BETWEEN 1 AND 60),
  CONSTRAINT auth_events_detail_small_object CHECK (jsonb_typeof(detail) = 'object' AND pg_column_size(detail) < 2048)
);
--> statement-breakpoint
CREATE INDEX auth_events_user_kind_at_idx ON auth_events (user_id, kind, at);
--> statement-breakpoint

-- 3. Triggers (plain functions owned by the migration runner; they do not use any privilege).
CREATE FUNCTION forbid_auth_events_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'auth_events is append-only' USING ERRCODE = '23514';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER auth_events_append_only BEFORE UPDATE OR DELETE ON auth_events
  FOR EACH ROW EXECUTE FUNCTION forbid_auth_events_change();
--> statement-breakpoint
CREATE TRIGGER auth_events_no_truncate BEFORE TRUNCATE ON auth_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_auth_events_change();
--> statement-breakpoint
CREATE FUNCTION forbid_login_verifications_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'login_verifications is append-only' USING ERRCODE = '23514';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER login_verifications_append_only BEFORE UPDATE OR DELETE ON login_verifications
  FOR EACH ROW EXECUTE FUNCTION forbid_login_verifications_change();
--> statement-breakpoint
CREATE TRIGGER login_verifications_no_truncate BEFORE TRUNCATE ON login_verifications
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_login_verifications_change();
--> statement-breakpoint
-- A session must match the facts recorded for it: same user, same level, and a method that fits the
-- kind of verification.
CREATE FUNCTION check_session_matches_verification() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v login_verifications;
  v_method text;
BEGIN
  SELECT * INTO v FROM login_verifications WHERE id = NEW.login_verification_id;
  v_method := CASE WHEN v.kind = 'login' THEN 'passkey' ELSE v.kind END;
  IF NOT FOUND OR v.user_id <> NEW.user_id OR v.aal <> NEW.aal OR NEW.method <> v_method THEN
    RAISE EXCEPTION 'a session must match its recorded verification' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER sessions_match_verification BEFORE INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION check_session_matches_verification();
--> statement-breakpoint
-- Administrative recovery is OPERATOR-ONLY until S3 (RBAC) defines who may approve. Only the owner
-- (the migration role, used from a trusted machine) can touch these tables: the web role, the public
-- role and the verifier have neither a privilege nor a function for it, so an ordinary account with
-- valid passkeys can never approve or complete a recovery. The database still enforces, against the
-- owner too:
--   * the operator side is authenticated by registered identities with proof tokens (never free text);
--   * the normal procedure needs two DIFFERENT responsible people to validate the two approvers, and
--     neither may be the person who opened the request;
--   * the emergency procedure (emergency = true) needs a third identity of kind emergency_authorizer,
--     who is a different person by construction, and is the only way one responsible person may
--     validate both approvers; it is flagged on the request and in the audit trail;
--   * the subject cannot approve, approvers are active users, completion needs two distinct approvers
--     and the 24-hour delay, and opened_at / not_before / subject / opener / emergency never change.
CREATE FUNCTION check_operator_identity_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'operator identities are never deleted' USING ERRCODE = '23514';
  END IF;
  IF NEW.label IS DISTINCT FROM OLD.label OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.proof_hash IS DISTINCT FROM OLD.proof_hash OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'an operator identity can only be revoked' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER operator_identities_guarded BEFORE UPDATE OR DELETE ON operator_identities
  FOR EACH ROW EXECUTE FUNCTION check_operator_identity_change();
--> statement-breakpoint
CREATE FUNCTION check_recovery_open() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  -- The clock cannot be set back: the 24 hours start now.
  IF NEW.opened_at <> now() THEN
    RAISE EXCEPTION 'a recovery request opens now' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operator_identities o
     WHERE o.id = NEW.opened_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
       AND o.proof_hash = sha256(NEW.opener_proof)
  ) THEN
    RAISE EXCEPTION 'the opener is not an authenticated responsible person' USING ERRCODE = '23514';
  END IF;
  IF NEW.emergency THEN
    IF NOT EXISTS (
      SELECT 1 FROM operator_identities o
       WHERE o.id = NEW.emergency_authorized_by AND o.kind = 'emergency_authorizer' AND o.revoked_at IS NULL
         AND o.proof_hash = sha256(NEW.authorizer_proof)
    ) THEN
      RAISE EXCEPTION 'the emergency procedure needs an authenticated emergency authorizer' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.opener_proof := NULL;
  NEW.authorizer_proof := NULL;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER recovery_requests_open BEFORE INSERT ON recovery_requests
  FOR EACH ROW EXECUTE FUNCTION check_recovery_open();
--> statement-breakpoint
CREATE FUNCTION check_recovery_approver() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  r recovery_requests;
BEGIN
  SELECT * INTO r FROM recovery_requests WHERE id = NEW.request_id;
  IF NOT FOUND OR r.cancelled_at IS NOT NULL OR r.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the recovery request is not open' USING ERRCODE = '23514';
  END IF;
  IF r.subject_user_id = NEW.approver_user_id THEN
    RAISE EXCEPTION 'the subject of a recovery cannot approve it' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.approver_user_id AND u.state = 'active') THEN
    RAISE EXCEPTION 'an approver must be an active user' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operator_identities o
     WHERE o.id = NEW.validated_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
       AND o.proof_hash = sha256(NEW.validator_proof)
  ) THEN
    RAISE EXCEPTION 'the validator is not an authenticated responsible person' USING ERRCODE = '23514';
  END IF;
  IF NOT r.emergency THEN
    IF NEW.validated_by = r.opened_by THEN
      RAISE EXCEPTION 'the person who opened the request cannot validate its approvers' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM recovery_approvals a WHERE a.request_id = NEW.request_id AND a.validated_by = NEW.validated_by) THEN
      RAISE EXCEPTION 'the two validations must come from different responsible people' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.validator_proof := NULL;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER recovery_approvals_checked BEFORE INSERT ON recovery_approvals
  FOR EACH ROW EXECUTE FUNCTION check_recovery_approver();
--> statement-breakpoint
CREATE FUNCTION check_recovery_completion() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_approvers integer;
  v_validators integer;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.subject_user_id IS DISTINCT FROM OLD.subject_user_id
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by OR NEW.emergency IS DISTINCT FROM OLD.emergency
     OR NEW.emergency_authorized_by IS DISTINCT FROM OLD.emergency_authorized_by
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at OR NEW.not_before IS DISTINCT FROM OLD.not_before THEN
    RAISE EXCEPTION 'the subject, opener, emergency flag and the 24-hour window of a recovery never change' USING ERRCODE = '23514';
  END IF;
  IF OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL THEN
    IF OLD.cancelled_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'a cancelled recovery cannot be completed' USING ERRCODE = '23514';
    END IF;
    IF now() < OLD.not_before THEN
      RAISE EXCEPTION 'the recovery security delay has not elapsed' USING ERRCODE = '23514';
    END IF;
    SELECT count(DISTINCT a.approver_user_id), count(DISTINCT a.validated_by) INTO v_approvers, v_validators
      FROM recovery_approvals a
      JOIN users u ON u.id = a.approver_user_id
      JOIN operator_identities o ON o.id = a.validated_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
     WHERE a.request_id = OLD.id AND a.approver_user_id <> OLD.subject_user_id AND u.state = 'active';
    IF v_approvers < 2 THEN
      RAISE EXCEPTION 'a recovery needs two independent active approvers' USING ERRCODE = '23514';
    END IF;
    IF NOT OLD.emergency AND v_validators < 2 THEN
      RAISE EXCEPTION 'a normal recovery needs validations from two different responsible people' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION 'a completed recovery cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER recovery_requests_checked BEFORE UPDATE ON recovery_requests
  FOR EACH ROW EXECUTE FUNCTION check_recovery_completion();
--> statement-breakpoint

-- 4. The definer role uses these tables only inside the functions below. No DELETE or TRUNCATE for
--    anyone; the log and the verification records are insert-only.
GRANT SELECT, INSERT, UPDATE ON users, webauthn_credentials, webauthn_challenges, sessions,
  totp_factors, recovery_codes, invitations TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT, INSERT ON login_verifications, auth_events TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT ON auth_config TO megagrupos_definer;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE users_id_seq, webauthn_credentials_id_seq, webauthn_challenges_id_seq,
  sessions_id_seq, totp_factors_id_seq, recovery_codes_id_seq, invitations_id_seq,
  login_verifications_id_seq, auth_events_id_seq TO megagrupos_definer;
--> statement-breakpoint

-- 5. Internal helpers (nobody has EXECUTE; other definer functions call them as their owner).
CREATE FUNCTION auth_record_event(p_kind text, p_user bigint, p_session bigint, p_credential bigint, p_detail jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  INSERT INTO auth_events (kind, user_id, session_id, credential_id, detail)
  VALUES (p_kind, p_user, p_session, p_credential, coalesce(p_detail, '{}'::jsonb));
END
$fn$;
--> statement-breakpoint
-- Finds, locks and validates a session by the hash of its token. Returns an all-null row when the
-- session is unknown, revoked, expired, idle for 30 minutes (level 2), too weak or not recently
-- reauthenticated, or when its user is not in a state that allows it. The user row is locked first
-- (exclusive for writers, shared for readers) and the session second: a revocation, a disable or a
-- recovery that runs concurrently is either seen here or waits for this transaction.
CREATE FUNCTION auth_resolve_session(p_hash bytea, p_min_aal smallint, p_recent_seconds integer, p_write boolean, p_touch boolean)
RETURNS sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_user bigint;
  u users;
  s sessions;
  none sessions;
BEGIN
  IF p_hash IS NULL OR length(p_hash) <> 32 THEN RETURN none; END IF;
  SELECT x.user_id INTO v_user FROM sessions x WHERE x.token_hash = p_hash;
  IF v_user IS NULL THEN RETURN none; END IF;
  IF p_write THEN
    SELECT * INTO u FROM users WHERE id = v_user FOR UPDATE;
  ELSE
    SELECT * INTO u FROM users WHERE id = v_user FOR SHARE;
  END IF;
  SELECT * INTO s FROM sessions WHERE token_hash = p_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN none; END IF;
  IF s.revoked_at IS NOT NULL OR now() >= s.expires_at THEN RETURN none; END IF;
  IF s.aal = 2 AND now() >= s.last_used_at + interval '30 minutes' THEN RETURN none; END IF;
  IF s.aal < p_min_aal THEN RETURN none; END IF;
  IF s.aal = 2 AND u.state <> 'active' THEN RETURN none; END IF;
  IF s.aal = 1 AND u.state NOT IN ('invited', 'active', 'recovering') THEN RETURN none; END IF;
  IF p_recent_seconds > 0 AND (s.reauthenticated_at IS NULL OR now() >= s.reauthenticated_at + make_interval(secs => p_recent_seconds)) THEN
    RETURN none;
  END IF;
  IF p_touch AND s.last_used_at < now() - interval '1 minute' THEN
    UPDATE sessions SET last_used_at = now() WHERE id = s.id RETURNING * INTO s;
  END IF;
  RETURN s;
END
$fn$;
--> statement-breakpoint
-- An invited or recovering user becomes active only with two live passkeys and a confirmed TOTP.
CREATE FUNCTION auth_try_activate(p_user bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = p_user AND state IN ('invited', 'recovering'))
     AND (SELECT count(*) FROM webauthn_credentials WHERE user_id = p_user AND revoked_at IS NULL AND blocked_at IS NULL) >= 2
     AND EXISTS (SELECT 1 FROM totp_factors WHERE user_id = p_user AND revoked_at IS NULL AND confirmed_at IS NOT NULL) THEN
    UPDATE users SET state = 'active', activated_at = coalesce(activated_at, now()) WHERE id = p_user;
    PERFORM auth_record_event('user_activated', p_user, NULL, NULL, '{}'::jsonb);
  END IF;
END
$fn$;
--> statement-breakpoint
-- True when the user already failed 5 secret-based attempts in the last 15 minutes.
CREATE FUNCTION auth_is_locked(p_user bigint)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT count(*) >= 5 FROM auth_events
   WHERE user_id = p_user AND at > now() - interval '15 minutes'
     AND kind IN ('totp_rejected', 'recovery_code_rejected');
$fn$;
--> statement-breakpoint

-- 6. Functions for the web application: validate and end a session. Nothing else.
CREATE FUNCTION auth_validate_session(p_token_hash bytea)
RETURNS TABLE (out_user_id bigint, out_aal smallint, out_reauthenticated_at timestamptz, out_expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
BEGIN
  s := auth_resolve_session(p_token_hash, 1::smallint, 0, false, true);
  IF s.id IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT s.user_id, s.aal, s.reauthenticated_at, s.expires_at;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_revoke_session(p_token_hash bytea)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
BEGIN
  s := auth_resolve_session(p_token_hash, 1::smallint, 0, true, false);
  IF s.id IS NULL THEN RETURN false; END IF;
  UPDATE sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = s.id;
  PERFORM auth_record_event('session_revoked', s.user_id, s.id, NULL, '{"reason":"logout"}'::jsonb);
  RETURN true;
END
$fn$;
--> statement-breakpoint

-- 7. Functions for the verifier. Rejections RETURN a status (so the audit event is committed);
--    only programming errors raise.

-- Issues a challenge. Login challenges are anonymous; registration and reauthentication challenges
-- are bound to a valid session (registration: level 1, or level 2 reauthenticated in the last 10
-- minutes; reauthentication: level 2).
CREATE FUNCTION auth_verifier_issue_challenge(p_challenge bytea, p_purpose text, p_user bigint, p_session_hash bytea)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
  v_id bigint;
BEGIN
  IF p_challenge IS NULL OR length(p_challenge) <> 32 THEN RETURN NULL; END IF;
  IF p_purpose = 'login' THEN
    INSERT INTO webauthn_challenges (challenge, purpose, user_id, expires_at)
    VALUES (p_challenge, 'login', p_user, now() + interval '2 minutes') RETURNING id INTO v_id;
  ELSIF p_purpose = 'registration' THEN
    s := auth_resolve_session(p_session_hash, 1::smallint, 0, true, false);
    IF s.id IS NULL OR (s.aal = 2 AND (s.reauthenticated_at IS NULL OR now() >= s.reauthenticated_at + interval '10 minutes')) THEN
      RETURN NULL;
    END IF;
    INSERT INTO webauthn_challenges (challenge, purpose, user_id, session_id, expires_at)
    VALUES (p_challenge, 'registration', s.user_id, s.id, now() + interval '2 minutes') RETURNING id INTO v_id;
  ELSIF p_purpose = 'reauth' THEN
    s := auth_resolve_session(p_session_hash, 2::smallint, 0, true, false);
    IF s.id IS NULL THEN RETURN NULL; END IF;
    INSERT INTO webauthn_challenges (challenge, purpose, user_id, session_id, expires_at)
    VALUES (p_challenge, 'reauth', s.user_id, s.id, now() + interval '2 minutes') RETURNING id INTO v_id;
  ELSE
    RETURN NULL;
  END IF;
  RETURN v_id;
END
$fn$;
--> statement-breakpoint
-- Consumes a challenge in ONE statement that commits on its own (the caller must not wrap it in a
-- transaction that can roll back): a challenge is spent whether or not the verification that follows
-- succeeds, so it can never be tried twice.
CREATE FUNCTION auth_verifier_consume_challenge(p_challenge bytea, p_purpose text)
RETURNS TABLE (out_id bigint, out_user_id bigint, out_session_id bigint)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  UPDATE webauthn_challenges c
     SET consumed_at = now()
   WHERE c.challenge = p_challenge
     AND c.purpose = p_purpose
     AND c.consumed_at IS NULL
     AND c.expires_at > now()
  RETURNING c.id, c.user_id, c.session_id;
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_get_credential(p_credential_id bytea)
RETURNS TABLE (out_id bigint, out_user_id bigint, out_public_key bytea, out_sign_count bigint, out_transports text[], out_usable boolean, out_user_state text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT c.id, c.user_id, c.public_key, c.sign_count, c.transports,
         (c.revoked_at IS NULL AND c.blocked_at IS NULL), u.state
    FROM webauthn_credentials c JOIN users u ON u.id = c.user_id
   WHERE c.credential_id = p_credential_id;
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_session_info(p_session_hash bytea)
RETURNS TABLE (out_user_id bigint, out_email text, out_display_name text, out_aal smallint, out_recently_reauthenticated boolean, out_credential_ids bytea[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
BEGIN
  s := auth_resolve_session(p_session_hash, 1::smallint, 0, false, false);
  IF s.id IS NULL THEN RETURN; END IF;
  RETURN QUERY
    SELECT u.id, u.email, u.display_name, s.aal,
           (s.reauthenticated_at IS NOT NULL AND now() < s.reauthenticated_at + interval '10 minutes'),
           coalesce((SELECT array_agg(c.credential_id ORDER BY c.id) FROM webauthn_credentials c
                      WHERE c.user_id = u.id AND c.revoked_at IS NULL), ARRAY[]::bytea[])
      FROM users u WHERE u.id = s.user_id;
END
$fn$;
--> statement-breakpoint
-- Completes a passkey login: re-checks what the database can check and issues a level-2 session.
-- The WebAuthn signature itself was checked by the verifier process (not provable here).
CREATE FUNCTION auth_verifier_complete_login(
  p_challenge_id bigint, p_credential_row bigint, p_user_verified boolean, p_origin text, p_new_count bigint, p_token_hash bytea,
  OUT out_status text, OUT out_session_id bigint)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  ch webauthn_challenges;
  cr webauthn_credentials;
  u users;
  cfg auth_config;
  v_verification bigint;
  v_reason text;
BEGIN
  IF p_token_hash IS NULL OR length(p_token_hash) <> 32 OR p_new_count IS NULL OR p_new_count NOT BETWEEN 0 AND 4294967295 THEN
    out_status := 'rejected_bad_request'; RETURN;
  END IF;
  SELECT * INTO cr FROM webauthn_credentials WHERE id = p_credential_row;
  IF NOT FOUND THEN
    PERFORM auth_record_event('login_rejected', NULL, NULL, NULL, '{"reason":"credential_unknown"}'::jsonb);
    out_status := 'rejected_credential'; RETURN;
  END IF;
  SELECT * INTO u FROM users WHERE id = cr.user_id FOR UPDATE;
  SELECT * INTO cr FROM webauthn_credentials WHERE id = p_credential_row FOR UPDATE;
  SELECT * INTO ch FROM webauthn_challenges WHERE id = p_challenge_id FOR UPDATE;
  SELECT * INTO cfg FROM auth_config WHERE id = 1;

  v_reason := CASE
    WHEN ch.id IS NULL OR ch.purpose <> 'login' OR ch.consumed_at IS NULL
         OR (ch.user_id IS NOT NULL AND ch.user_id <> cr.user_id)
         OR EXISTS (SELECT 1 FROM login_verifications WHERE challenge_id = ch.id) THEN 'challenge'
    WHEN cr.revoked_at IS NOT NULL OR cr.blocked_at IS NOT NULL THEN 'credential'
    WHEN u.state <> 'active' THEN 'user'
    WHEN NOT coalesce(p_user_verified, false) THEN 'user_verification'
    WHEN cfg.id IS NULL OR p_origin IS NULL OR NOT (p_origin = ANY (cfg.origins)) THEN 'origin'
    ELSE NULL
  END;
  IF v_reason IS NOT NULL THEN
    PERFORM auth_record_event('login_rejected', cr.user_id, NULL, cr.id, jsonb_build_object('reason', v_reason));
    out_status := 'rejected_' || v_reason; RETURN;
  END IF;

  -- Counters: an authenticator that keeps no counter reports 0 forever and is accepted only while
  -- the stored value is also 0. Otherwise the new value must be strictly greater; anything else is a
  -- possible clone and blocks the credential.
  IF NOT ((cr.sign_count = 0 AND p_new_count = 0) OR p_new_count > cr.sign_count) THEN
    UPDATE webauthn_credentials SET blocked_at = now(), blocked_reason = 'counter_regression' WHERE id = cr.id;
    PERFORM auth_record_event('credential_clone_suspected', cr.user_id, NULL, cr.id,
      jsonb_build_object('stored', cr.sign_count, 'reported', p_new_count));
    out_status := 'rejected_counter'; RETURN;
  END IF;

  UPDATE webauthn_credentials SET sign_count = p_new_count, last_used_at = now() WHERE id = cr.id;
  INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin, counter_before, counter_after)
  VALUES (cr.user_id, 'login', 2, cr.id, ch.id, true, p_origin, cr.sign_count, p_new_count)
  RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, reauthenticated_at)
  VALUES (p_token_hash, cr.user_id, 2, 'passkey', v_verification, now() + interval '8 hours', now())
  RETURNING id INTO out_session_id;
  PERFORM auth_record_event('login_verified', cr.user_id, out_session_id, cr.id, '{}'::jsonb);
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
-- Reauthentication: a fresh passkey assertion for the user of an existing level-2 session.
CREATE FUNCTION auth_verifier_complete_reauth(
  p_challenge_id bigint, p_session_hash bytea, p_credential_row bigint, p_user_verified boolean, p_origin text, p_new_count bigint,
  OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  ch webauthn_challenges;
  cr webauthn_credentials;
  u users;
  s sessions;
  cfg auth_config;
  v_verification bigint;
  v_reason text;
BEGIN
  IF p_new_count IS NULL OR p_new_count NOT BETWEEN 0 AND 4294967295 THEN out_status := 'rejected_bad_request'; RETURN; END IF;
  SELECT * INTO cr FROM webauthn_credentials WHERE id = p_credential_row;
  IF NOT FOUND THEN out_status := 'rejected_credential'; RETURN; END IF;
  SELECT * INTO u FROM users WHERE id = cr.user_id FOR UPDATE;
  SELECT * INTO cr FROM webauthn_credentials WHERE id = p_credential_row FOR UPDATE;
  SELECT * INTO ch FROM webauthn_challenges WHERE id = p_challenge_id FOR UPDATE;
  IF ch.id IS NOT NULL THEN SELECT * INTO s FROM sessions WHERE id = ch.session_id FOR UPDATE; END IF;
  SELECT * INTO cfg FROM auth_config WHERE id = 1;

  v_reason := CASE
    WHEN ch.id IS NULL OR ch.purpose <> 'reauth' OR ch.consumed_at IS NULL
         OR EXISTS (SELECT 1 FROM login_verifications WHERE challenge_id = ch.id) THEN 'challenge'
    WHEN s.id IS NULL OR s.token_hash IS DISTINCT FROM p_session_hash OR s.user_id <> cr.user_id OR s.aal <> 2 OR s.revoked_at IS NOT NULL
         OR now() >= s.expires_at OR now() >= s.last_used_at + interval '30 minutes' THEN 'session'
    WHEN cr.revoked_at IS NOT NULL OR cr.blocked_at IS NOT NULL THEN 'credential'
    WHEN u.state <> 'active' THEN 'user'
    WHEN NOT coalesce(p_user_verified, false) THEN 'user_verification'
    WHEN cfg.id IS NULL OR p_origin IS NULL OR NOT (p_origin = ANY (cfg.origins)) THEN 'origin'
    ELSE NULL
  END;
  IF v_reason IS NOT NULL THEN
    PERFORM auth_record_event('reauth_rejected', cr.user_id, s.id, cr.id, jsonb_build_object('reason', v_reason));
    out_status := 'rejected_' || v_reason; RETURN;
  END IF;
  IF NOT ((cr.sign_count = 0 AND p_new_count = 0) OR p_new_count > cr.sign_count) THEN
    UPDATE webauthn_credentials SET blocked_at = now(), blocked_reason = 'counter_regression' WHERE id = cr.id;
    PERFORM auth_record_event('credential_clone_suspected', cr.user_id, s.id, cr.id,
      jsonb_build_object('stored', cr.sign_count, 'reported', p_new_count));
    out_status := 'rejected_counter'; RETURN;
  END IF;
  UPDATE webauthn_credentials SET sign_count = p_new_count, last_used_at = now() WHERE id = cr.id;
  INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin, counter_before, counter_after)
  VALUES (cr.user_id, 'reauth', 2, cr.id, ch.id, true, p_origin, cr.sign_count, p_new_count)
  RETURNING id INTO v_verification;
  UPDATE sessions SET reauthenticated_at = now(), last_used_at = now() WHERE id = s.id;
  PERFORM auth_record_event('reauthenticated', cr.user_id, s.id, cr.id, '{}'::jsonb);
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
-- Registers a passkey for the user of the session the challenge was issued for. User verification is
-- mandatory. A level-2 session needs a reauthentication in the last 10 minutes.
CREATE FUNCTION auth_verifier_complete_registration(
  p_challenge_id bigint, p_session_hash bytea, p_credential_id bytea, p_public_key bytea, p_new_count bigint, p_transports text[],
  p_device_type text, p_backed_up boolean, p_user_verified boolean, p_origin text, p_label text,
  OUT out_status text, OUT out_credential_row bigint, OUT out_user_state text)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  ch webauthn_challenges;
  s sessions;
  u users;
  cfg auth_config;
  v_reason text;
BEGIN
  IF p_new_count IS NULL OR p_new_count NOT BETWEEN 0 AND 4294967295 THEN out_status := 'rejected_bad_request'; RETURN; END IF;
  SELECT * INTO ch FROM webauthn_challenges WHERE id = p_challenge_id FOR UPDATE;
  IF ch.id IS NULL OR ch.purpose <> 'registration' OR ch.consumed_at IS NULL OR ch.session_id IS NULL THEN
    PERFORM auth_record_event('registration_rejected', NULL, NULL, NULL, '{"reason":"challenge"}'::jsonb);
    out_status := 'rejected_challenge'; RETURN;
  END IF;
  SELECT * INTO u FROM users WHERE id = ch.user_id FOR UPDATE;
  SELECT * INTO s FROM sessions WHERE id = ch.session_id FOR UPDATE;
  SELECT * INTO cfg FROM auth_config WHERE id = 1;
  v_reason := CASE
    WHEN s.id IS NULL OR s.token_hash IS DISTINCT FROM p_session_hash OR s.user_id <> u.id OR s.revoked_at IS NOT NULL OR now() >= s.expires_at
         OR (s.aal = 2 AND now() >= s.last_used_at + interval '30 minutes') THEN 'session'
    WHEN s.aal = 2 AND (s.reauthenticated_at IS NULL OR now() >= s.reauthenticated_at + interval '10 minutes') THEN 'reauthentication'
    WHEN u.state NOT IN ('invited', 'active', 'recovering') THEN 'user'
    WHEN NOT coalesce(p_user_verified, false) THEN 'user_verification'
    WHEN cfg.id IS NULL OR p_origin IS NULL OR NOT (p_origin = ANY (cfg.origins)) THEN 'origin'
    ELSE NULL
  END;
  IF v_reason IS NOT NULL THEN
    PERFORM auth_record_event('registration_rejected', u.id, s.id, NULL, jsonb_build_object('reason', v_reason));
    out_status := 'rejected_' || v_reason; RETURN;
  END IF;
  BEGIN
    INSERT INTO webauthn_credentials (user_id, credential_id, public_key, sign_count, transports, device_type, backed_up, label)
    VALUES (u.id, p_credential_id, p_public_key, p_new_count, coalesce(p_transports, '{}'), p_device_type, coalesce(p_backed_up, false), p_label)
    RETURNING id INTO out_credential_row;
  EXCEPTION
    WHEN unique_violation OR check_violation THEN
      PERFORM auth_record_event('registration_rejected', u.id, s.id, NULL, '{"reason":"credential_invalid_or_duplicate"}'::jsonb);
      out_status := 'rejected_credential'; RETURN;
  END;
  PERFORM auth_record_event('credential_registered', u.id, s.id, out_credential_row, '{}'::jsonb);
  PERFORM auth_try_activate(u.id);
  SELECT state INTO out_user_state FROM users WHERE id = u.id;
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
-- An invitation (shown once, out of band) opens a limited level-1 session, only good for enrolling.
CREATE FUNCTION auth_verifier_redeem_invitation(p_invitation_hash bytea, p_token_hash bytea, OUT out_status text, OUT out_user_id bigint)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_user bigint;
  u users;
  v_verification bigint;
  v_invitation bigint;
BEGIN
  IF p_invitation_hash IS NULL OR length(p_invitation_hash) <> 32 OR p_token_hash IS NULL OR length(p_token_hash) <> 32 THEN
    out_status := 'rejected_bad_request'; RETURN;
  END IF;
  SELECT i.user_id INTO v_user FROM invitations i WHERE i.token_hash = p_invitation_hash;
  IF v_user IS NULL THEN
    PERFORM auth_record_event('invitation_rejected', NULL, NULL, NULL, '{"reason":"unknown"}'::jsonb);
    out_status := 'rejected_invitation'; RETURN;
  END IF;
  SELECT * INTO u FROM users WHERE id = v_user FOR UPDATE;
  IF u.state IN ('invited', 'recovering') THEN
    UPDATE invitations SET used_at = now()
     WHERE token_hash = p_invitation_hash AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
    RETURNING id INTO v_invitation;
  END IF;
  IF v_invitation IS NULL THEN
    PERFORM auth_record_event('invitation_rejected', v_user, NULL, NULL, '{"reason":"used_expired_revoked_or_user_state"}'::jsonb);
    out_status := 'rejected_invitation'; RETURN;
  END IF;
  INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (v_user, 'invitation', 1, false)
  RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at)
  VALUES (p_token_hash, v_user, 1, 'invitation', v_verification, now() + interval '15 minutes');
  PERFORM auth_record_event('invitation_redeemed', v_user, NULL, NULL, '{}'::jsonb);
  out_user_id := v_user;
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_find_user(p_email text)
RETURNS TABLE (out_id bigint, out_state text, out_locked boolean)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT u.id, u.state, auth_is_locked(u.id) FROM users u WHERE u.email = lower(btrim(p_email));
$fn$;
--> statement-breakpoint
-- The encrypted TOTP secret of a session's user (pending or confirmed), for enrollment confirmation.
CREATE FUNCTION auth_verifier_session_totp(p_session_hash bytea)
RETURNS TABLE (out_secret_enc bytea, out_last_step bigint, out_confirmed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
BEGIN
  s := auth_resolve_session(p_session_hash, 1::smallint, 0, false, false);
  IF s.id IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT t.secret_enc, t.last_step, t.confirmed_at IS NOT NULL
    FROM totp_factors t WHERE t.user_id = s.user_id AND t.revoked_at IS NULL;
END
$fn$;
--> statement-breakpoint
-- The confirmed TOTP secret of a user, for the fallback login (level 1 only).
CREATE FUNCTION auth_verifier_user_totp(p_user bigint)
RETURNS TABLE (out_secret_enc bytea, out_last_step bigint)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT t.secret_enc, t.last_step FROM totp_factors t
   WHERE t.user_id = p_user AND t.revoked_at IS NULL AND t.confirmed_at IS NOT NULL;
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_verifier_begin_totp(p_session_hash bytea, p_secret_enc bytea)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
BEGIN
  IF p_secret_enc IS NULL OR length(p_secret_enc) NOT BETWEEN 28 AND 512 THEN RETURN false; END IF;
  s := auth_resolve_session(p_session_hash, 1::smallint, 0, true, false);
  IF s.id IS NULL OR (s.aal = 2 AND (s.reauthenticated_at IS NULL OR now() >= s.reauthenticated_at + interval '10 minutes')) THEN
    RETURN false;
  END IF;
  -- A confirmed factor can only be replaced from a recently reauthenticated level-2 session.
  IF s.aal = 1 AND EXISTS (SELECT 1 FROM totp_factors WHERE user_id = s.user_id AND revoked_at IS NULL AND confirmed_at IS NOT NULL) THEN
    RETURN false;
  END IF;
  UPDATE totp_factors SET revoked_at = now() WHERE user_id = s.user_id AND revoked_at IS NULL;
  INSERT INTO totp_factors (user_id, secret_enc) VALUES (s.user_id, p_secret_enc);
  PERFORM auth_record_event('totp_enrollment_started', s.user_id, s.id, NULL, '{}'::jsonb);
  RETURN true;
END
$fn$;
--> statement-breakpoint
-- Confirms the pending factor after the verifier checked a code for the given time step.
CREATE FUNCTION auth_verifier_confirm_totp(p_session_hash bytea, p_step bigint)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
  v_factor bigint;
BEGIN
  IF p_step IS NULL OR p_step <= 0 THEN RETURN 'rejected_bad_request'; END IF;
  s := auth_resolve_session(p_session_hash, 1::smallint, 0, true, false);
  IF s.id IS NULL THEN RETURN 'rejected_session'; END IF;
  UPDATE totp_factors SET confirmed_at = now(), last_step = p_step
   WHERE user_id = s.user_id AND revoked_at IS NULL AND confirmed_at IS NULL AND last_step < p_step
  RETURNING id INTO v_factor;
  IF v_factor IS NULL THEN RETURN 'rejected_no_pending_factor'; END IF;
  PERFORM auth_record_event('totp_enrolled', s.user_id, s.id, NULL, '{}'::jsonb);
  PERFORM auth_try_activate(s.user_id);
  RETURN 'ok';
END
$fn$;
--> statement-breakpoint
-- Fallback sign-in with TOTP: a LIMITED level-1 session, never a privileged one. The step is spent
-- atomically, so a code cannot be used twice.
CREATE FUNCTION auth_verifier_accept_totp(p_user bigint, p_step bigint, p_token_hash bytea, OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  u users;
  v_factor bigint;
  v_verification bigint;
BEGIN
  IF p_token_hash IS NULL OR length(p_token_hash) <> 32 OR p_step IS NULL OR p_step <= 0 THEN out_status := 'rejected_bad_request'; RETURN; END IF;
  SELECT * INTO u FROM users WHERE id = p_user FOR UPDATE;
  IF NOT FOUND OR u.state <> 'active' THEN out_status := 'rejected_user'; RETURN; END IF;
  IF auth_is_locked(p_user) THEN out_status := 'rejected_locked'; RETURN; END IF;
  UPDATE totp_factors SET last_step = p_step
   WHERE user_id = p_user AND revoked_at IS NULL AND confirmed_at IS NOT NULL AND last_step < p_step
  RETURNING id INTO v_factor;
  IF v_factor IS NULL THEN
    PERFORM auth_record_event('totp_rejected', p_user, NULL, NULL, '{"reason":"replay_or_no_factor"}'::jsonb);
    out_status := 'rejected_replay'; RETURN;
  END IF;
  INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (p_user, 'totp', 1, false) RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at)
  VALUES (p_token_hash, p_user, 1, 'totp', v_verification, now() + interval '15 minutes');
  PERFORM auth_record_event('totp_session_issued', p_user, NULL, NULL, '{"aal":1}'::jsonb);
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
-- Failures the database cannot see by itself (wrong code, bad signature, unknown credential).
CREATE FUNCTION auth_verifier_log_rejection(p_kind text, p_user bigint, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF p_kind NOT IN ('totp_rejected', 'recovery_code_rejected', 'login_rejected', 'registration_rejected', 'reauth_rejected', 'verification_failed') THEN
    RAISE EXCEPTION 'unknown rejection kind' USING ERRCODE = '22023';
  END IF;
  IF p_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = p_user) THEN p_user := NULL; END IF;
  PERFORM auth_record_event(p_kind, p_user, NULL, NULL, jsonb_build_object('reason', left(coalesce(p_reason, ''), 100)));
END
$fn$;
--> statement-breakpoint
-- Recovery code sign-in: a LIMITED level-1 session. A code works once.
CREATE FUNCTION auth_verifier_redeem_recovery_code(p_user bigint, p_code_hash bytea, p_token_hash bytea, OUT out_status text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  u users;
  v_code bigint;
  v_verification bigint;
BEGIN
  IF p_token_hash IS NULL OR length(p_token_hash) <> 32 OR p_code_hash IS NULL OR length(p_code_hash) <> 32 THEN out_status := 'rejected_bad_request'; RETURN; END IF;
  SELECT * INTO u FROM users WHERE id = p_user FOR UPDATE;
  IF NOT FOUND OR u.state <> 'active' THEN out_status := 'rejected_user'; RETURN; END IF;
  IF auth_is_locked(p_user) THEN out_status := 'rejected_locked'; RETURN; END IF;
  UPDATE recovery_codes SET used_at = now()
   WHERE user_id = p_user AND code_hash = p_code_hash AND used_at IS NULL AND revoked_at IS NULL
  RETURNING id INTO v_code;
  IF v_code IS NULL THEN
    PERFORM auth_record_event('recovery_code_rejected', p_user, NULL, NULL, '{"reason":"unknown_or_used"}'::jsonb);
    out_status := 'rejected_code'; RETURN;
  END IF;
  INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (p_user, 'recovery_code', 1, false) RETURNING id INTO v_verification;
  INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at)
  VALUES (p_token_hash, p_user, 1, 'recovery_code', v_verification, now() + interval '15 minutes');
  PERFORM auth_record_event('recovery_code_session_issued', p_user, NULL, NULL, '{"aal":1}'::jsonb);
  out_status := 'ok';
END
$fn$;
--> statement-breakpoint
-- Replaces the recovery codes (exactly 10 hashes) from a recently reauthenticated level-2 session.
CREATE FUNCTION auth_verifier_replace_recovery_codes(p_session_hash bytea, p_hashes bytea[])
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s sessions;
  h bytea;
BEGIN
  IF p_hashes IS NULL OR cardinality(p_hashes) <> 10 THEN RETURN false; END IF;
  s := auth_resolve_session(p_session_hash, 2::smallint, 600, true, false);
  IF s.id IS NULL THEN RETURN false; END IF;
  UPDATE recovery_codes SET revoked_at = now() WHERE user_id = s.user_id AND used_at IS NULL AND revoked_at IS NULL;
  FOREACH h IN ARRAY p_hashes LOOP
    INSERT INTO recovery_codes (user_id, code_hash) VALUES (s.user_id, h);
  END LOOP;
  PERFORM auth_record_event('recovery_codes_replaced', s.user_id, s.id, NULL, '{}'::jsonb);
  RETURN true;
END
$fn$;
--> statement-breakpoint

-- Administrative recovery has no verifier or application function: it is operator-only (above).

-- 8. Execution rights: closed by default; only these.
REVOKE ALL ON FUNCTION
  auth_record_event(text, bigint, bigint, bigint, jsonb),
  auth_resolve_session(bytea, smallint, integer, boolean, boolean),
  auth_try_activate(bigint),
  auth_is_locked(bigint),
  auth_validate_session(bytea),
  auth_revoke_session(bytea),
  auth_verifier_issue_challenge(bytea, text, bigint, bytea),
  auth_verifier_consume_challenge(bytea, text),
  auth_verifier_get_credential(bytea),
  auth_verifier_session_info(bytea),
  auth_verifier_complete_login(bigint, bigint, boolean, text, bigint, bytea),
  auth_verifier_complete_reauth(bigint, bytea, bigint, boolean, text, bigint),
  auth_verifier_complete_registration(bigint, bytea, bytea, bytea, bigint, text[], text, boolean, boolean, text, text),
  auth_verifier_redeem_invitation(bytea, bytea),
  auth_verifier_find_user(text),
  auth_verifier_session_totp(bytea),
  auth_verifier_user_totp(bigint),
  auth_verifier_begin_totp(bytea, bytea),
  auth_verifier_confirm_totp(bytea, bigint),
  auth_verifier_accept_totp(bigint, bigint, bytea),
  auth_verifier_log_rejection(text, bigint, text),
  auth_verifier_redeem_recovery_code(bigint, bytea, bytea),
  auth_verifier_replace_recovery_codes(bytea, bytea[])
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_validate_session(bytea), auth_revoke_session(bytea) TO megagrupos_app_admin;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  auth_verifier_issue_challenge(bytea, text, bigint, bytea),
  auth_verifier_consume_challenge(bytea, text),
  auth_verifier_get_credential(bytea),
  auth_verifier_session_info(bytea),
  auth_verifier_complete_login(bigint, bigint, boolean, text, bigint, bytea),
  auth_verifier_complete_reauth(bigint, bytea, bigint, boolean, text, bigint),
  auth_verifier_complete_registration(bigint, bytea, bytea, bytea, bigint, text[], text, boolean, boolean, text, text),
  auth_verifier_redeem_invitation(bytea, bytea),
  auth_verifier_find_user(text),
  auth_verifier_session_totp(bytea),
  auth_verifier_user_totp(bigint),
  auth_verifier_begin_totp(bytea, bytea),
  auth_verifier_confirm_totp(bytea, bigint),
  auth_verifier_accept_totp(bigint, bigint, bytea),
  auth_verifier_log_rejection(text, bigint, text),
  auth_verifier_redeem_recovery_code(bigint, bytea, bytea),
  auth_verifier_replace_recovery_codes(bytea, bytea[])
TO megagrupos_auth_verifier;
--> statement-breakpoint

-- 9. Hand every auth_* function to megagrupos_definer. CREATE on the schema is lent for the
--    ownership change only and taken back immediately.
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
DO $own$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'auth\_%'
       AND pg_get_userbyid(p.proowner) <> 'megagrupos_definer'
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO megagrupos_definer', f.sig);
  END LOOP;
END
$own$;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
