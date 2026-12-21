-- Stage S4, phase 0009 (docs/STAGE-5-S4-PROPOSAL.md, revision 4): trustworthy authorship, the
-- one-shot authorization that links a human decision to its event, the global hash chain of the
-- moderation history, and the read-only functions the external anchor exporter uses.
--
-- It ENABLES NOTHING: every permission stays 'reserved', no moderation operation exists, no role
-- gets EXECUTE on any function created here and no application role gets a table privilege. The
-- operations arrive one at a time in later, separately reviewed migrations. Applied only by an
-- explicit db:migrate, never to a persistent database by this stage.
--
-- Contents: (0) preflight and the exporter role; (1) tables; (2) helper functions; (3) event
-- columns and constraints; (4) triggers (authorization, chain, adult guard, reviewer guards);
-- (5) the authorization primitives owned by megagrupos_definer, and the clock_timestamp() fix of
-- auth_resolve_session; (6) privileges.

-- 0. Preflight and the read-only role of the anchor exporter (cluster-wide, NOLOGIN here).
DO $pre$
BEGIN
  IF to_regclass('public.rbac_permissions') IS NULL OR to_regprocedure('auth_authorize(bytea, text, text, integer)') IS NULL THEN
    RAISE EXCEPTION 'migration 0008 (RBAC) must be applied first' USING ERRCODE = '55000';
  END IF;
  -- Historic rows cannot be reclassified (the history is append-only), so only rows that can be
  -- 'structural' with certainty are accepted: no actor, and synthetic data only.
  IF EXISTS (SELECT 1 FROM moderation_events WHERE actor_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM verification_logs WHERE actor_id IS NOT NULL) THEN
    RAISE EXCEPTION 'moderation or verification history already names an actor: it cannot be classified automatically'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM moderation_events e JOIN communities c ON c.id = e.community_id WHERE NOT c.is_synthetic)
     OR EXISTS (SELECT 1 FROM verification_logs v JOIN communities c ON c.id = v.community_id WHERE NOT c.is_synthetic) THEN
    RAISE EXCEPTION 'history of real (non-synthetic) data exists: it cannot be classified as structural'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM submissions WHERE reviewed_by IS NOT NULL)
     OR EXISTS (SELECT 1 FROM reports WHERE reviewed_by IS NOT NULL) THEN
    RAISE EXCEPTION 'submissions or reports already name a reviewer: they cannot be tied to users automatically'
      USING ERRCODE = '55000';
  END IF;
END
$pre$;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'megagrupos_chain_exporter') THEN
    BEGIN
      CREATE ROLE megagrupos_chain_exporter NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
    EXCEPTION
      WHEN duplicate_object OR unique_violation THEN
        NULL;
      WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'role megagrupos_chain_exporter does not exist and this role cannot create it: run "pnpm db:roles" with an administrator connection first'
          USING ERRCODE = '42501';
    END;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'megagrupos_chain_exporter'
       AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role megagrupos_chain_exporter has a privileged attribute; refusing to continue' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
     WHERE u.rolname = 'megagrupos_chain_exporter'
  ) THEN
    RAISE EXCEPTION 'megagrupos_chain_exporter must not be a member of any role' USING ERRCODE = '42501';
  END IF;
END
$roles$;
--> statement-breakpoint

-- 1. Tables. Maintained by triggers and by the definer functions only.
--
-- The head of the global chain: ONE row, locked last by every writer of the history.
CREATE TABLE moderation_chain_head (
  id smallint PRIMARY KEY,
  chain_id uuid NOT NULL DEFAULT gen_random_uuid(),
  epoch integer NOT NULL DEFAULT 1,
  length bigint NOT NULL DEFAULT 0,
  last_hash bytea NOT NULL,
  -- Events with an id up to this value predate the chain (all 'structural'); they have no chain_seq.
  legacy_event_id bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT moderation_chain_head_single_row CHECK (id = 1),
  CONSTRAINT moderation_chain_head_epoch_valid CHECK (epoch >= 1),
  CONSTRAINT moderation_chain_head_length_valid CHECK (length >= 0),
  CONSTRAINT moderation_chain_head_hash_length CHECK (octet_length(last_hash) = 32)
);
--> statement-breakpoint
INSERT INTO moderation_chain_head (id, last_hash, legacy_event_id)
  VALUES (1, sha256(convert_to('megagrupos.moderation-chain.v1', 'UTF8')), coalesce((SELECT max(id) FROM moderation_events), 0));
--> statement-breakpoint
-- The one-shot authorization of a human decision: opened by moderation_open_authorization from the
-- database's own answer (never from a parameter), consumed exactly once by the event it authorizes.
CREATE TABLE moderation_authorizations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txid bigint NOT NULL,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  role text NOT NULL,
  permission text NOT NULL REFERENCES rbac_permissions (permission) ON DELETE RESTRICT,
  scope text NOT NULL,
  session_id bigint NOT NULL REFERENCES sessions (id) ON DELETE RESTRICT,
  role_assignment_id bigint NOT NULL REFERENCES role_assignments (id) ON DELETE RESTRICT,
  event_table text NOT NULL,
  target_kind text NOT NULL,
  target_id bigint NOT NULL,
  action text NOT NULL,
  payload_hash bytea NOT NULL,
  second_actor_id bigint REFERENCES users (id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  consumed boolean NOT NULL DEFAULT false,
  CONSTRAINT moderation_authorizations_event_table CHECK (event_table IN ('moderation_events', 'verification_logs')),
  CONSTRAINT moderation_authorizations_target CHECK (target_kind = 'community'),
  CONSTRAINT moderation_authorizations_scope CHECK (scope = 'general'),
  CONSTRAINT moderation_authorizations_payload_length CHECK (octet_length(payload_hash) = 32),
  CONSTRAINT moderation_authorizations_two_people CHECK (second_actor_id IS NULL OR second_actor_id <> user_id),
  CONSTRAINT moderation_authorizations_validity CHECK (valid_until > opened_at AND valid_until <= opened_at + interval '1 hour')
);
--> statement-breakpoint
CREATE INDEX moderation_authorizations_txid_idx ON moderation_authorizations (txid);
--> statement-breakpoint

-- 2. Helper functions (pure, IMMUTABLE, no locale and no time zone).
-- One canonical field: a type byte, then (unless NULL) an 8-byte big-endian length and UTF-8 bytes.
-- Types: 1 = text, 2 = integer (ASCII decimal), 3 = timestamp (UTC microseconds, ASCII decimal).
CREATE FUNCTION moderation_chain_field(p_type smallint, p_value text) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT CASE
    WHEN p_value IS NULL THEN '\x00'::bytea
    ELSE set_byte('\x00'::bytea, 0, p_type::integer)
         || int8send(octet_length(convert_to(p_value, 'UTF8'))::bigint)
         || convert_to(p_value, 'UTF8')
  END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_chain_micros(p_at timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT CASE WHEN p_at IS NULL THEN NULL ELSE ((extract(epoch FROM p_at) * 1000000)::numeric)::bigint::text END
$fn$;
--> statement-breakpoint
-- Canonical bytes of one history row, in a fixed order (chain version 1). The same encoding is
-- implemented independently in TypeScript (src/db/chain.ts) and checked against fixed vectors.
CREATE FUNCTION moderation_event_canonical(
  p_version smallint, p_seq bigint, p_id bigint, p_community_id bigint, p_category_id bigint,
  p_action text, p_from text, p_to text, p_reason text, p_kind text, p_actor bigint, p_role text,
  p_permission text, p_second bigint, p_authorization bigint, p_created timestamptz
) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT set_byte('\x00'::bytea, 0, p_version::integer)
    || moderation_chain_field(2::smallint, p_seq::text)
    || moderation_chain_field(2::smallint, p_id::text)
    || moderation_chain_field(2::smallint, p_community_id::text)
    || moderation_chain_field(2::smallint, p_category_id::text)
    || moderation_chain_field(1::smallint, p_action)
    || moderation_chain_field(1::smallint, p_from)
    || moderation_chain_field(1::smallint, p_to)
    || moderation_chain_field(1::smallint, p_reason)
    || moderation_chain_field(1::smallint, p_kind)
    || moderation_chain_field(2::smallint, p_actor::text)
    || moderation_chain_field(1::smallint, p_role)
    || moderation_chain_field(1::smallint, p_permission)
    || moderation_chain_field(2::smallint, p_second::text)
    || moderation_chain_field(2::smallint, p_authorization::text)
    || moderation_chain_field(3::smallint, moderation_chain_micros(p_created))
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_payload_hash(VARIADIC p_values text[]) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  acc bytea := moderation_chain_field(2::smallint, coalesce(array_length(p_values, 1), 0)::text);
  v text;
BEGIN
  IF p_values IS NOT NULL THEN
    FOREACH v IN ARRAY p_values LOOP
      acc := acc || moderation_chain_field(1::smallint, v);
    END LOOP;
  END IF;
  RETURN sha256(acc);
END
$fn$;
--> statement-breakpoint
-- What an operation binds into its authorization, and what the event trigger recomputes.
CREATE FUNCTION moderation_event_payload_hash(p_from text, p_to text, p_reason text) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$ SELECT moderation_payload_hash('moderation_event', p_from, p_to, p_reason) $fn$;
--> statement-breakpoint
CREATE FUNCTION verification_payload_hash(p_outcome text, p_method text, p_evidence text, p_checked_at timestamptz) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$ SELECT moderation_payload_hash('verification_log', p_outcome, p_method, p_evidence, moderation_chain_micros(p_checked_at)) $fn$;
--> statement-breakpoint
-- The only permission that may authorize each recorded action. Human events exist only for the
-- actions listed here; age reclassification, category moves and slug changes have no human path.
CREATE FUNCTION moderation_action_permission(p_action text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT CASE p_action
    WHEN 'approve' THEN 'submission.approve'
    WHEN 'reject' THEN 'submission.approve'
    WHEN 'suspend' THEN 'community.suspend'
    WHEN 'restore' THEN 'community.restore'
    WHEN 'archive' THEN 'community.archive'
    WHEN 'confirm_age_rating' THEN 'age.confirm'
    WHEN 'record_verification' THEN 'verification.record'
    ELSE NULL
  END
$fn$;
--> statement-breakpoint

-- 3. Authorship columns and constraints on the two history tables.
ALTER TABLE moderation_events
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'structural',
  ADD COLUMN actor_role text,
  ADD COLUMN permission text,
  ADD COLUMN authorization_id bigint,
  ADD COLUMN second_actor_id bigint,
  ADD COLUMN chain_seq bigint,
  ADD COLUMN chain_version smallint,
  ADD COLUMN prev_hash bytea,
  ADD COLUMN row_hash bytea;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_actor_fk FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT moderation_events_second_actor_fk FOREIGN KEY (second_actor_id) REFERENCES users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT moderation_events_authorization_fk FOREIGN KEY (authorization_id) REFERENCES moderation_authorizations (id) ON DELETE RESTRICT,
  ADD CONSTRAINT moderation_events_authorization_key UNIQUE (authorization_id),
  ADD CONSTRAINT moderation_events_chain_seq_key UNIQUE (chain_seq),
  ADD CONSTRAINT moderation_events_actor_kind_valid CHECK (actor_kind IN ('human', 'structural')),
  ADD CONSTRAINT moderation_events_authorship CHECK (
    CASE actor_kind
      WHEN 'human' THEN num_nonnulls(actor_id, actor_role, permission, authorization_id) = 4
      ELSE num_nonnulls(actor_id, actor_role, permission, authorization_id, second_actor_id) = 0
    END),
  ADD CONSTRAINT moderation_events_human_not_adult CHECK (
    actor_kind <> 'human'
    OR (action <> 'reclassify_age' AND from_value IS DISTINCT FROM 'adult' AND to_value IS DISTINCT FROM 'adult')),
  ADD CONSTRAINT moderation_events_chain_columns CHECK (
    num_nonnulls(chain_seq, chain_version, prev_hash, row_hash) IN (0, 4)
    AND (chain_seq IS NULL OR chain_seq >= 1)
    AND (prev_hash IS NULL OR octet_length(prev_hash) = 32)
    AND (row_hash IS NULL OR octet_length(row_hash) = 32));
--> statement-breakpoint
ALTER TABLE verification_logs
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'structural',
  ADD COLUMN actor_role text,
  ADD COLUMN permission text,
  ADD COLUMN authorization_id bigint,
  ADD COLUMN second_actor_id bigint;
--> statement-breakpoint
ALTER TABLE verification_logs
  ADD CONSTRAINT verification_logs_actor_fk FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT verification_logs_second_actor_fk FOREIGN KEY (second_actor_id) REFERENCES users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT verification_logs_authorization_fk FOREIGN KEY (authorization_id) REFERENCES moderation_authorizations (id) ON DELETE RESTRICT,
  ADD CONSTRAINT verification_logs_authorization_key UNIQUE (authorization_id),
  ADD CONSTRAINT verification_logs_actor_kind_valid CHECK (actor_kind IN ('human', 'structural')),
  ADD CONSTRAINT verification_logs_authorship CHECK (
    CASE actor_kind
      WHEN 'human' THEN num_nonnulls(actor_id, actor_role, permission, authorization_id) = 4
      ELSE num_nonnulls(actor_id, actor_role, permission, authorization_id, second_actor_id) = 0
    END);
--> statement-breakpoint
ALTER TABLE submissions
  ADD CONSTRAINT submissions_reviewed_by_fk FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE reports
  ADD CONSTRAINT reports_reviewed_by_fk FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE RESTRICT;
--> statement-breakpoint

-- 4. Triggers.
--
-- 4.1 moderation_authorizations: the database stamps txid, time and 'unconsumed' itself; the only
-- later change is consumed false -> true, inside the same transaction; nothing is deleted.
CREATE FUNCTION moderation_authorizations_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_consumed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.txid := txid_current();
    NEW.opened_at := clock_timestamp();
    NEW.consumed := false;
    IF NEW.permission IS DISTINCT FROM moderation_action_permission(NEW.action) THEN
      RAISE EXCEPTION 'the permission does not authorize the action %', NEW.action
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_action_permission';
    END IF;
    IF NEW.event_table IS DISTINCT FROM (CASE WHEN NEW.action = 'record_verification' THEN 'verification_logs' ELSE 'moderation_events' END) THEN
      RAISE EXCEPTION 'the event table does not match the action %', NEW.action
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_event_table_matches';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.consumed OR NOT NEW.consumed OR OLD.txid <> txid_current() THEN
      RAISE EXCEPTION 'an authorization is consumed once, by the transaction that opened it'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_single_use';
    END IF;
    v_consumed := NEW.consumed;
    NEW.consumed := OLD.consumed;
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'only the consumed flag of an authorization can change'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_immutable';
    END IF;
    NEW.consumed := v_consumed;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'authorizations are never deleted or truncated'
    USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_immutable';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_authorizations_guard BEFORE INSERT OR UPDATE OR DELETE ON moderation_authorizations
  FOR EACH ROW EXECUTE FUNCTION moderation_authorizations_guard();
--> statement-breakpoint
CREATE TRIGGER moderation_authorizations_no_truncate BEFORE TRUNCATE ON moderation_authorizations
  FOR EACH STATEMENT EXECUTE FUNCTION moderation_authorizations_guard();
--> statement-breakpoint
-- At commit: every authorization of the transaction is consumed AND has exactly one event in the
-- table it names. Reads the final state, so it needs no deferred foreign key and does not depend on
-- the order of the BEFORE INSERT triggers; it also catches a consumed flag whose INSERT was dropped.
CREATE FUNCTION moderation_authorizations_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
  n integer;
BEGIN
  SELECT * INTO a FROM moderation_authorizations WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT a.consumed THEN
    RAISE EXCEPTION 'authorization % was opened and never used by an event', a.id
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_used';
  END IF;
  IF a.event_table = 'moderation_events' THEN
    SELECT count(*) INTO n FROM moderation_events WHERE authorization_id = a.id;
  ELSE
    SELECT count(*) INTO n FROM verification_logs WHERE authorization_id = a.id;
  END IF;
  IF n <> 1 THEN
    RAISE EXCEPTION 'authorization % must have exactly one event (found %)', a.id, n
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_one_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER moderation_authorizations_settle
  AFTER INSERT ON moderation_authorizations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION moderation_authorizations_settle();
--> statement-breakpoint

-- 4.2 The chain head: one row, changed only by length -> length + 1 with the hash of the event that
-- was just chained; verified again at commit.
CREATE FUNCTION moderation_chain_head_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM moderation_chain_head) THEN
      RAISE EXCEPTION 'the chain head exists once' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.length <> OLD.length + 1 OR NEW.id <> OLD.id OR NEW.chain_id <> OLD.chain_id
       OR NEW.epoch <> OLD.epoch OR NEW.legacy_event_id <> OLD.legacy_event_id THEN
      RAISE EXCEPTION 'the chain head only moves from length n to n + 1' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the chain head is never deleted or truncated' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_chain_head_guard BEFORE INSERT OR UPDATE OR DELETE ON moderation_chain_head
  FOR EACH ROW EXECUTE FUNCTION moderation_chain_head_guard();
--> statement-breakpoint
CREATE TRIGGER moderation_chain_head_no_truncate BEFORE TRUNCATE ON moderation_chain_head
  FOR EACH STATEMENT EXECUTE FUNCTION moderation_chain_head_guard();
--> statement-breakpoint
CREATE FUNCTION moderation_chain_head_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM moderation_events WHERE chain_seq = NEW.length AND row_hash = NEW.last_hash
  ) THEN
    RAISE EXCEPTION 'the chain head does not match the event at position %', NEW.length
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_matches_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER moderation_chain_head_settle
  AFTER UPDATE ON moderation_chain_head
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION moderation_chain_head_settle();
--> statement-breakpoint

-- 4.3 BEFORE INSERT on moderation_events. PostgreSQL fires triggers of the same kind in the
-- alphabetical order of their names: moderation_events_consume_change (existing), then
-- z1_authorization, then z2_chain, which is always the last one. Each also checks what it needs
-- from the earlier ones, so the result never depends on the names alone.
CREATE FUNCTION moderation_events_consume_authorization() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
BEGIN
  IF NEW.actor_kind = 'structural' THEN
    -- Definer functions are the human paths: they can never write a structural event.
    IF current_user = 'megagrupos_definer' THEN
      RAISE EXCEPTION 'moderation functions write human events only'
        USING ERRCODE = '42501', CONSTRAINT = 'moderation_events_definer_human';
    END IF;
    RETURN NEW;
  END IF;
  IF moderation_action_permission(NEW.action) IS NULL OR NEW.community_id IS NULL THEN
    RAISE EXCEPTION 'no human decision exists for the action %', NEW.action
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_authorization';
  END IF;
  SELECT * INTO a FROM moderation_authorizations
   WHERE txid = txid_current()
     AND event_table = 'moderation_events'
     AND NOT consumed
     AND action = NEW.action
     AND permission = moderation_action_permission(NEW.action)
     AND target_kind = 'community' AND target_id = NEW.community_id
     AND payload_hash = moderation_event_payload_hash(NEW.from_value, NEW.to_value, NEW.reason_code)
   ORDER BY id
   LIMIT 1
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the event has no matching open authorization in this transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_authorization';
  END IF;
  IF clock_timestamp() > a.valid_until THEN
    RAISE EXCEPTION 'the authorization expired' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorization_valid';
  END IF;
  IF (NEW.actor_id IS NOT NULL AND NEW.actor_id <> a.user_id)
     OR (NEW.actor_role IS NOT NULL AND NEW.actor_role <> a.role)
     OR (NEW.permission IS NOT NULL AND NEW.permission <> a.permission)
     OR (NEW.authorization_id IS NOT NULL AND NEW.authorization_id <> a.id)
     OR NEW.second_actor_id IS DISTINCT FROM a.second_actor_id THEN
    RAISE EXCEPTION 'the event names an author different from its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorship_matches';
  END IF;
  UPDATE moderation_authorizations SET consumed = true WHERE id = a.id AND NOT consumed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the authorization was already consumed' USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_single_use';
  END IF;
  NEW.actor_id := a.user_id;
  NEW.actor_role := a.role;
  NEW.permission := a.permission;
  NEW.authorization_id := a.id;
  NEW.second_actor_id := a.second_actor_id;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_events_z1_authorization BEFORE INSERT ON moderation_events
  FOR EACH ROW EXECUTE FUNCTION moderation_events_consume_authorization();
--> statement-breakpoint
CREATE FUNCTION moderation_events_chain() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  h moderation_chain_head;
  v_matched boolean;
  v_valid timestamptz;
BEGIN
  IF NEW.actor_kind = 'human' AND NEW.authorization_id IS NULL THEN
    RAISE EXCEPTION 'a human event must have consumed its authorization first'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_authorization';
  END IF;
  -- The community change of the event must already have been matched by consume_change.
  IF NEW.community_id IS NOT NULL AND NEW.action IN ('approve', 'reject', 'suspend', 'restore', 'archive', 'reclassify_age') THEN
    SELECT p.matched INTO v_matched FROM community_change_pending p
     WHERE p.community_id = NEW.community_id
       AND p.kind = CASE WHEN NEW.action = 'reclassify_age' THEN 'age_rating' ELSE 'status' END
       AND p.txid = txid_current();
    IF v_matched IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'the event of community % has no matched change', NEW.community_id
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_change';
    END IF;
  END IF;
  -- The head is the LAST lock of every writer: no other table is locked after it.
  SELECT * INTO h FROM moderation_chain_head WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the chain head is missing' USING ERRCODE = '55000';
  END IF;
  -- The deadline is checked again after the last wait for a lock.
  IF NEW.authorization_id IS NOT NULL THEN
    SELECT valid_until INTO v_valid FROM moderation_authorizations WHERE id = NEW.authorization_id;
    IF v_valid IS NULL OR clock_timestamp() > v_valid THEN
      RAISE EXCEPTION 'the authorization expired' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorization_valid';
    END IF;
  END IF;
  NEW.chain_seq := h.length + 1;
  NEW.chain_version := 1;
  NEW.prev_hash := h.last_hash;
  NEW.row_hash := sha256(NEW.prev_hash || moderation_event_canonical(
    NEW.chain_version, NEW.chain_seq, NEW.id, NEW.community_id, NEW.category_id, NEW.action,
    NEW.from_value, NEW.to_value, NEW.reason_code, NEW.actor_kind, NEW.actor_id, NEW.actor_role,
    NEW.permission, NEW.second_actor_id, NEW.authorization_id, NEW.created_at));
  UPDATE moderation_chain_head SET length = NEW.chain_seq, last_hash = NEW.row_hash, updated_at = clock_timestamp() WHERE id = 1;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_events_z2_chain BEFORE INSERT ON moderation_events
  FOR EACH ROW EXECUTE FUNCTION moderation_events_chain();
--> statement-breakpoint

-- 4.4 BEFORE INSERT on verification_logs (after the existing verification_logs_check_date). The
-- log is not chained in this phase; the consumption, the unique authorization_id and the check at
-- commit give the same one-event-per-authorization rule.
CREATE FUNCTION verification_logs_consume_authorization() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
BEGIN
  IF NEW.actor_kind = 'structural' THEN
    IF current_user = 'megagrupos_definer' THEN
      RAISE EXCEPTION 'moderation functions write human events only'
        USING ERRCODE = '42501', CONSTRAINT = 'verification_logs_definer_human';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO a FROM moderation_authorizations
   WHERE txid = txid_current()
     AND event_table = 'verification_logs'
     AND NOT consumed
     AND action = 'record_verification'
     AND permission = 'verification.record'
     AND target_kind = 'community' AND target_id = NEW.community_id
     AND payload_hash = verification_payload_hash(NEW.outcome, NEW.method, NEW.evidence_summary, NEW.checked_at)
   ORDER BY id
   LIMIT 1
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the record has no matching open authorization in this transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'verification_logs_has_authorization';
  END IF;
  IF clock_timestamp() > a.valid_until THEN
    RAISE EXCEPTION 'the authorization expired' USING ERRCODE = '23514', CONSTRAINT = 'verification_logs_authorization_valid';
  END IF;
  IF (NEW.actor_id IS NOT NULL AND NEW.actor_id <> a.user_id)
     OR (NEW.actor_role IS NOT NULL AND NEW.actor_role <> a.role)
     OR (NEW.permission IS NOT NULL AND NEW.permission <> a.permission)
     OR (NEW.authorization_id IS NOT NULL AND NEW.authorization_id <> a.id)
     OR NEW.second_actor_id IS DISTINCT FROM a.second_actor_id THEN
    RAISE EXCEPTION 'the record names an author different from its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'verification_logs_authorship_matches';
  END IF;
  UPDATE moderation_authorizations SET consumed = true WHERE id = a.id AND NOT consumed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the authorization was already consumed' USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_single_use';
  END IF;
  NEW.actor_id := a.user_id;
  NEW.actor_role := a.role;
  NEW.permission := a.permission;
  NEW.authorization_id := a.id;
  NEW.second_actor_id := a.second_actor_id;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER verification_logs_z1_authorization BEFORE INSERT ON verification_logs
  FOR EACH ROW EXECUTE FUNCTION verification_logs_consume_authorization();
--> statement-breakpoint

-- 4.5 Reviewers on submissions and reports are set only inside a transaction that holds an open
-- authorization of that very user for a review permission.
CREATE FUNCTION record_reviewer_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NEW.reviewed_by IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM moderation_authorizations a
     WHERE a.txid = txid_current()
       AND a.user_id = NEW.reviewed_by
       AND a.permission IN ('submission.review', 'submission.approve', 'report.resolve', 'report.resolve.grave')
       AND clock_timestamp() <= a.valid_until
  ) THEN
    RAISE EXCEPTION 'a reviewer is recorded only by a moderation function holding that user''s authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'reviewed_by_has_authorization';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER submissions_reviewed_by_guard BEFORE INSERT OR UPDATE OF reviewed_by ON submissions
  FOR EACH ROW EXECUTE FUNCTION record_reviewer_guard();
--> statement-breakpoint
CREATE TRIGGER reports_reviewed_by_guard BEFORE INSERT OR UPDATE OF reviewed_by ON reports
  FOR EACH ROW EXECUTE FUNCTION record_reviewer_guard();
--> statement-breakpoint

-- 4.6 Adult content: a definer (moderation) function can never create an adult community nor
-- change the age rating of one, in any direction. The restriction uses current_user only to REFUSE;
-- it is never taken as proof of anyone's identity.
CREATE FUNCTION communities_adult_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF current_user = 'megagrupos_definer' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.age_rating <> 'general' THEN
        RAISE EXCEPTION 'moderation functions never create or reclassify adult content'
          USING ERRCODE = '42501', CONSTRAINT = 'communities_adult_guard';
      END IF;
    ELSIF NEW.age_rating IS DISTINCT FROM OLD.age_rating THEN
      RAISE EXCEPTION 'moderation functions never create or reclassify adult content'
        USING ERRCODE = '42501', CONSTRAINT = 'communities_adult_guard';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER communities_adult_guard BEFORE INSERT OR UPDATE OF age_rating ON communities
  FOR EACH ROW EXECUTE FUNCTION communities_adult_guard();
--> statement-breakpoint

-- 5. Functions owned by megagrupos_definer. CREATE on the schema is lent for this block only; the
-- migration runner becomes the definer (it holds SET on the role, see pnpm db:roles) so that the
-- existing definer functions can be replaced.
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
-- 5.0 The checks that run AT COMMIT (deferred constraint triggers) run with the privileges of the
-- role that commits, which for an operation is the application login and must have no table
-- privilege. They are therefore SECURITY DEFINER, owned by the definer, with read-only access to
-- exactly the columns they look at. This includes the S1 check community_change_pending_settle,
-- whose body is unchanged: only who runs it changes.
ALTER FUNCTION moderation_authorizations_settle() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION moderation_chain_head_settle() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION community_change_pending_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION moderation_authorizations_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_chain_head_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION community_change_pending_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
SET ROLE megagrupos_definer;
--> statement-breakpoint
-- 5.1 auth_resolve_session (S2): the same logic, with every deadline compared against
-- clock_timestamp() instead of now(). now() is the START of the transaction and does not advance
-- while a statement waits for a lock, so a long wait could have let an expired session or a stale
-- reauthentication pass. The values written (last_used_at) are unchanged.
CREATE OR REPLACE FUNCTION auth_resolve_session(p_hash bytea, p_min_aal smallint, p_recent_seconds integer, p_write boolean, p_touch boolean)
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
  IF s.revoked_at IS NOT NULL OR clock_timestamp() >= s.expires_at THEN RETURN none; END IF;
  IF s.aal = 2 AND clock_timestamp() >= s.last_used_at + interval '30 minutes' THEN RETURN none; END IF;
  IF s.aal < p_min_aal THEN RETURN none; END IF;
  IF s.aal = 2 AND u.state <> 'active' THEN RETURN none; END IF;
  IF s.aal = 1 AND u.state NOT IN ('invited', 'active', 'recovering') THEN RETURN none; END IF;
  IF p_recent_seconds > 0 AND (s.reauthenticated_at IS NULL OR clock_timestamp() >= s.reauthenticated_at + make_interval(secs => p_recent_seconds)) THEN
    RETURN none;
  END IF;
  IF p_touch AND s.last_used_at < now() - interval '1 minute' THEN
    UPDATE sessions SET last_used_at = now() WHERE id = s.id RETURNING * INTO s;
  END IF;
  RETURN s;
END
$fn$;
--> statement-breakpoint
-- 5.2 auth_authorize_detail: the body of the S3 auth_authorize, moved here unchanged except for two
-- more outputs, the session and the role assignment it locked and used. One decision, the same
-- locks in the same order (users, sessions, role_assignments), the catalog never locked. No login
-- role has EXECUTE on it.
CREATE FUNCTION auth_authorize_detail(
  p_token_hash bytea, p_permission text, p_scope text, p_recent_seconds integer,
  OUT out_user_id bigint, OUT out_role text, OUT out_scope text, OUT out_permission text,
  OUT out_session_id bigint, OUT out_role_assignment_id bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  perm rbac_permissions;
  s sessions;
  v_role text;
  v_assignment_scope text;
  v_assignment_id bigint;
BEGIN
  IF p_token_hash IS NULL OR p_permission IS NULL OR p_scope IS NULL THEN RETURN; END IF;
  -- No adult authorization exists in S3, whatever the data says.
  IF p_scope NOT IN ('general', 'global') THEN RETURN; END IF;
  SELECT * INTO perm FROM rbac_permissions WHERE permission = p_permission;
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.assignable THEN RETURN; END IF;
  IF perm.global_ok <> (p_scope = 'global') THEN RETURN; END IF;
  -- The reauthentication window is the catalog's policy (perm.reauth_seconds). p_recent_seconds is
  -- accepted only so the signature stays stable and is IGNORED.
  -- users (FOR SHARE) then sessions (FOR UPDATE), as in S2.
  s := auth_resolve_session(p_token_hash, 2::smallint, perm.reauth_seconds, false, true);
  IF s.id IS NULL THEN RETURN; END IF;
  -- then role_assignments (FOR SHARE): a revocation in flight is waited for, then re-read.
  SELECT ra.id, ra.role, ra.scope INTO v_assignment_id, v_role, v_assignment_scope
    FROM role_assignments ra
    JOIN rbac_roles r ON r.role = ra.role AND r.enabled
    JOIN rbac_role_permissions rp ON rp.role = ra.role AND rp.permission = perm.permission
    JOIN rbac_role_scopes rs ON rs.role = ra.role AND rs.scope = ra.scope
   WHERE ra.user_id = s.user_id
     AND ra.revoked_at IS NULL
     AND ra.expires_at > clock_timestamp()
     AND ra.scope = p_scope
     AND ra.scope IN ('general', 'global')
   ORDER BY ra.id
   LIMIT 1
     FOR SHARE OF ra;
  IF v_role IS NULL THEN RETURN; END IF;
  out_user_id := s.user_id;
  out_role := v_role;
  out_scope := v_assignment_scope;
  out_permission := perm.permission;
  out_session_id := s.id;
  out_role_assignment_id := v_assignment_id;
END
$fn$;
--> statement-breakpoint
-- 5.3 auth_authorize (S3): same signature and same four outputs, now a thin wrapper. Owner and
-- ACL are preserved by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION auth_authorize(
  p_token_hash bytea, p_permission text, p_scope text, p_recent_seconds integer,
  OUT out_user_id bigint, OUT out_role text, OUT out_scope text, OUT out_permission text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  SELECT d.out_user_id, d.out_role, d.out_scope, d.out_permission
    INTO out_user_id, out_role, out_scope, out_permission
    FROM auth_authorize_detail(p_token_hash, p_permission, p_scope, p_recent_seconds) d;
END
$fn$;
--> statement-breakpoint
-- 5.4 moderation_open_authorization: the ONLY writer of moderation_authorizations. SECURITY
-- INVOKER, owned by the definer, no EXECUTE for any login: only the moderation functions (owned by
-- the same role) can call it. It has no parameter for a user, role, session or assignment: it
-- authorizes by itself, from the token hash, and records what the database answered. The scope
-- comes from the community (which the caller has already locked), never from a parameter; an
-- adult or missing community is refused with the same error as any other denial.
CREATE FUNCTION moderation_open_authorization(
  p_token_hash bytea, p_permission text, p_target_kind text, p_target_id bigint, p_action text,
  p_payload_hash bytea)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  perm rbac_permissions;
  d record;
  v_age text;
  sess sessions;
  asg role_assignments;
  v_valid timestamptz;
  v_id bigint;
BEGIN
  IF p_target_kind IS DISTINCT FROM 'community' OR p_target_id IS NULL OR p_action IS NULL
     OR p_payload_hash IS NULL OR octet_length(p_payload_hash) <> 32
     OR p_permission IS DISTINCT FROM moderation_action_permission(p_action) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO perm FROM rbac_permissions WHERE permission = p_permission;
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.moderation OR perm.read_only OR perm.global_ok THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = p_target_id;
  IF v_age IS DISTINCT FROM 'general' THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL OR d.out_role_assignment_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- Both rows are already locked by this transaction (auth_authorize_detail took them).
  SELECT * INTO sess FROM sessions WHERE id = d.out_session_id;
  SELECT * INTO asg FROM role_assignments WHERE id = d.out_role_assignment_id;
  v_valid := least(clock_timestamp() + interval '10 seconds', sess.expires_at, asg.expires_at);
  IF perm.reauth_seconds > 0 THEN
    v_valid := least(v_valid, sess.reauthenticated_at + make_interval(secs => perm.reauth_seconds));
  END IF;
  IF v_valid <= clock_timestamp() THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO moderation_authorizations
    (user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind,
     target_id, action, payload_hash, valid_until)
  VALUES
    (d.out_user_id, d.out_role, d.out_permission, d.out_scope, d.out_session_id, d.out_role_assignment_id,
     CASE WHEN p_action = 'record_verification' THEN 'verification_logs' ELSE 'moderation_events' END,
     p_target_kind, p_target_id, p_action, p_payload_hash, v_valid)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
--> statement-breakpoint
-- 5.5 Read-only functions for the external anchor exporter and verifier.
CREATE FUNCTION moderation_chain_snapshot(
  OUT out_chain_id uuid, OUT out_epoch integer, OUT out_length bigint, OUT out_last_hash bytea)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT h.chain_id, h.epoch, h.length, h.last_hash FROM moderation_chain_head h WHERE h.id = 1
$fn$;
--> statement-breakpoint
-- The row hash of the event at position p_seq (the genesis hash for 0) and the creation time of the
-- first event after it, so a verifier can compare an anchor with the live chain.
CREATE FUNCTION moderation_chain_proof(
  p_seq bigint, OUT out_row_hash bytea, OUT out_first_after timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF p_seq IS NULL OR p_seq < 0 THEN RETURN; END IF;
  IF p_seq = 0 THEN
    out_row_hash := sha256(convert_to('megagrupos.moderation-chain.v1', 'UTF8'));
  ELSE
    SELECT e.row_hash INTO out_row_hash FROM moderation_events e WHERE e.chain_seq = p_seq;
  END IF;
  SELECT min(e.created_at) INTO out_first_after FROM moderation_events e WHERE e.chain_seq > p_seq;
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  auth_authorize_detail(bytea, text, text, integer),
  moderation_open_authorization(bytea, text, text, bigint, text, bytea),
  moderation_chain_snapshot(),
  moderation_chain_proof(bigint)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION moderation_chain_snapshot(), moderation_chain_proof(bigint) TO megagrupos_chain_exporter;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
--> statement-breakpoint

-- 6. Privileges. Nobody but the definer touches the new tables; no login role gets EXECUTE on the
-- authorization primitives; only the exporter role can read the chain snapshot.
GRANT EXECUTE ON FUNCTION
  moderation_chain_field(smallint, text),
  moderation_chain_micros(timestamptz),
  moderation_event_canonical(smallint, bigint, bigint, bigint, bigint, text, text, text, text, text, bigint, text, text, bigint, bigint, timestamptz),
  moderation_payload_hash(text[]),
  moderation_event_payload_hash(text, text, text),
  verification_payload_hash(text, text, text, timestamptz),
  moderation_action_permission(text)
TO megagrupos_definer;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO megagrupos_chain_exporter;
--> statement-breakpoint
GRANT SELECT, INSERT ON moderation_authorizations TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (consumed) ON moderation_authorizations TO megagrupos_definer;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE moderation_authorizations_id_seq TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT ON moderation_chain_head TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (length, last_hash, updated_at) ON moderation_chain_head TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (chain_seq, row_hash, created_at, authorization_id) ON moderation_events TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (authorization_id) ON verification_logs TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, community_id, kind, txid, matched) ON community_change_pending TO megagrupos_definer;
