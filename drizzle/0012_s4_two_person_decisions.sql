-- S4, phase 0012 (docs/STAGE-5-S4-0012-PROPOSAL.md, revision 4, approved; D26 to D34).
-- The decisions that need two people or a special review, left out of 0011 on purpose:
--   age.confirm, legal_hold.release, report.resolve.grave and the NEW report.dismiss.grave become
--   'enabled' here and nowhere else. The mechanism is the two-person approval request
--   (moderation_approval_requests); the review of a legal hold lives in two operator-only tables
--   (legal_review_records, legal_preservation_orders). The chain stays version 3 (D26).
-- Never applied to a persistent database by this stage. No route, no Server Action, no real user.
-- The functions of 0011 are NOT touched (D32); only the shared helpers they call are extended.

-- 0. Preflight: phase 0011 must be there and no authorization may be open.
DO $preflight$
BEGIN
  IF to_regclass('public.report_change_pending') IS NULL OR to_regclass('public.moderation_authorizations') IS NULL THEN
    RAISE EXCEPTION 'migration 0011 is required' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM moderation_authorizations WHERE NOT consumed) THEN
    RAISE EXCEPTION 'an authorization is open; run this migration with no human operation in flight' USING ERRCODE = '55000';
  END IF;
END
$preflight$;
--> statement-breakpoint

-- 1. The new permission (D33): sensitive, two people, 600 s, trust_safety only. Created reserved; the
-- four permissions of this phase are enabled at the very end of this file.
INSERT INTO rbac_permissions (permission, description, sensitive, needs_two_people, global_ok, moderation, read_only, assignable, reauth_seconds)
  VALUES ('report.dismiss.grave', 'Dismiss a serious sensitive report (two people)', true, true, false, true, false, true, 600);
--> statement-breakpoint
INSERT INTO rbac_role_permissions (role, permission) VALUES ('trust_safety', 'report.dismiss.grave');
--> statement-breakpoint

-- 2. Reports: the release mark and the consistency constraints (section 7 of the proposal).
ALTER TABLE reports ADD COLUMN legal_hold_released_at timestamptz;
--> statement-breakpoint
ALTER TABLE reports DROP CONSTRAINT reports_grave_reason_has_legal_hold;
--> statement-breakpoint
ALTER TABLE reports
  ADD CONSTRAINT reports_legal_hold_release_consistent CHECK (legal_hold_released_at IS NULL OR NOT legal_hold),
  ADD CONSTRAINT reports_grave_reason_has_hold_or_release CHECK (
    reason NOT IN ('illegal', 'minors', 'non_consensual_intimate') OR legal_hold OR legal_hold_released_at IS NOT NULL),
  ADD CONSTRAINT reports_release_only_terminal CHECK (legal_hold_released_at IS NULL OR status IN ('actioned', 'dismissed'));
--> statement-breakpoint

-- The tracker of a report change now has two kinds (status, legal_hold) and remembers, derived from
-- the real row, whether the transition needs a second approval (D29, D33).
ALTER TABLE report_change_pending
  ADD COLUMN kind text NOT NULL DEFAULT 'status',
  ADD COLUMN requires_second_approval boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE report_change_pending DROP CONSTRAINT report_change_pending_one_per_report;
--> statement-breakpoint
ALTER TABLE report_change_pending
  ADD CONSTRAINT report_change_pending_kind_valid CHECK (kind IN ('status', 'legal_hold')),
  ADD CONSTRAINT report_change_pending_one_per_report_kind UNIQUE (report_id, kind);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reports_track_decision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF current_user = 'megagrupos_definer' THEN
    INSERT INTO report_change_pending (report_id, from_value, to_value, kind, requires_second_approval)
      VALUES (NEW.id, OLD.status, NEW.status, 'status',
              NEW.status = 'dismissed' AND OLD.reason IN ('minors', 'non_consensual_intimate'));
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION reports_track_legal_hold() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF current_user = 'megagrupos_definer' THEN
    INSERT INTO report_change_pending (report_id, from_value, to_value, kind, requires_second_approval)
      VALUES (NEW.id, 'held', 'released', 'legal_hold', false);
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER reports_zz_track_legal_hold BEFORE UPDATE OF legal_hold ON reports
  FOR EACH ROW WHEN (OLD.legal_hold IS DISTINCT FROM NEW.legal_hold)
  EXECUTE FUNCTION reports_track_legal_hold();
--> statement-breakpoint

-- The strict exception of the guard (section 7): a legal hold is released only by the definer, on a
-- terminal report, with an open two-person authorization of THIS transaction, changing nothing else.
CREATE OR REPLACE FUNCTION reports_guard_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT report_status_transition_allowed(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'report status cannot change from % to %', OLD.status, NEW.status
      USING ERRCODE = '23514', CONSTRAINT = 'reports_status_transition';
  END IF;
  IF NEW.reason IS DISTINCT FROM OLD.reason AND report_is_grave(OLD.reason, OLD.legal_hold) THEN
    RAISE EXCEPTION 'the reason of a serious report never changes'
      USING ERRCODE = '23514', CONSTRAINT = 'reports_grave_reason_immutable';
  END IF;
  IF NOT OLD.legal_hold AND NEW.legal_hold AND OLD.legal_hold_released_at IS NOT NULL THEN
    RAISE EXCEPTION 'a released report is never held again by an update (a new hold is a preservation order)'
      USING ERRCODE = '23514', CONSTRAINT = 'reports_legal_hold_release_blocked';
  END IF;
  IF OLD.legal_hold AND NOT NEW.legal_hold THEN
    IF OLD.status NOT IN ('actioned', 'dismissed')
       OR current_user <> 'megagrupos_definer'
       OR OLD.legal_hold_released_at IS NOT NULL
       OR NOT EXISTS (
         SELECT 1 FROM moderation_authorizations a
           JOIN moderation_approval_requests q ON q.id = a.approval_request_id
          WHERE a.txid = txid_current() AND NOT a.consumed
            AND a.permission = 'legal_hold.release' AND a.action = 'legal_hold_release'
            AND a.target_kind = 'report' AND a.target_id = OLD.id
            AND a.second_actor_id IS NOT NULL AND q.status = 'open' AND q.target_id = OLD.id)
       OR (to_jsonb(NEW) - 'legal_hold' - 'legal_hold_released_at' - 'updated_at')
          IS DISTINCT FROM (to_jsonb(OLD) - 'legal_hold' - 'legal_hold_released_at' - 'updated_at') THEN
      RAISE EXCEPTION 'a legal hold is only released by a human decision of two people, after authentication and legal review'
        USING ERRCODE = '23514', CONSTRAINT = 'reports_legal_hold_release_blocked';
    END IF;
    NEW.legal_hold_released_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.legal_hold_released_at IS DISTINCT FROM OLD.legal_hold_released_at THEN
    RAISE EXCEPTION 'the release mark is written by the release only'
      USING ERRCODE = '23514', CONSTRAINT = 'reports_legal_hold_release_blocked';
  END IF;

  IF OLD.status IN ('actioned', 'dismissed') THEN
    IF (to_jsonb(NEW) - 'reporter_contact' - 'reporter_contact_purged_at' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'reporter_contact' - 'reporter_contact_purged_at' - 'updated_at') THEN
      RAISE EXCEPTION 'a resolved report is immutable (only the reporter contact can be purged)'
        USING ERRCODE = '23514', CONSTRAINT = 'reports_terminal_immutable';
    END IF;
    IF NEW.reporter_contact IS NOT NULL AND NEW.reporter_contact IS DISTINCT FROM OLD.reporter_contact THEN
      RAISE EXCEPTION 'a resolved report contact can only be purged'
        USING ERRCODE = '23514', CONSTRAINT = 'reports_terminal_immutable';
    END IF;
    IF OLD.reporter_contact IS NOT NULL AND NEW.reporter_contact IS NULL THEN
      IF OLD.legal_hold THEN
        RAISE EXCEPTION 'a report under legal hold keeps its contact'
          USING ERRCODE = '23514', CONSTRAINT = 'reports_legal_hold_keeps_contact';
      END IF;
      NEW.reporter_contact_purged_at := COALESCE(NEW.reporter_contact_purged_at, clock_timestamp());
    END IF;
  ELSE
    IF NEW.reporter_contact_purged_at IS DISTINCT FROM OLD.reporter_contact_purged_at THEN
      RAISE EXCEPTION 'the contact of an open report is never purged'
        USING ERRCODE = '23514', CONSTRAINT = 'reports_open_keeps_contact';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint

-- D28.1: the retention clock of a released report is the later of the resolution and the release.
-- No new period: older_than stays the caller's, and no scheduled routine is created.
CREATE OR REPLACE FUNCTION purge_reporter_contacts(older_than interval) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF older_than IS NULL OR older_than < interval '0' THEN
    RAISE EXCEPTION 'older_than must be a non-negative interval' USING ERRCODE = '22023';
  END IF;
  UPDATE reports
     SET reporter_contact = NULL, reporter_contact_purged_at = clock_timestamp()
   WHERE reporter_contact IS NOT NULL
     AND status IN ('actioned', 'dismissed')
     AND NOT legal_hold
     AND greatest(resolved_at, coalesce(legal_hold_released_at, resolved_at)) < clock_timestamp() - older_than;
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
--> statement-breakpoint

-- 3. The age confirmation: tracker and guard (D27). The definer may write age_rating_reviewed_at only
-- NULL -> now(), once, of a general, non-synthetic community in pending or suspended, with an open
-- two-person authorization of this transaction. Other roles keep the behaviour they had (operator
-- seeds), and the CHECK of 0001 still refuses a published community without the mark.
CREATE TABLE age_confirmation_pending (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  community_id bigint NOT NULL REFERENCES communities (id) ON DELETE RESTRICT,
  txid bigint NOT NULL,
  matched boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT age_confirmation_pending_one_per_community UNIQUE (community_id)
);
--> statement-breakpoint
CREATE FUNCTION age_confirmation_pending_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'age_confirmation_pending is maintained by triggers only'
      USING ERRCODE = '23514', CONSTRAINT = 'age_confirmation_pending_trigger_only';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.matched := false;
    NEW.txid := txid_current();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.matched OR NOT NEW.matched
       OR (to_jsonb(NEW) - 'matched') IS DISTINCT FROM (to_jsonb(OLD) - 'matched') THEN
      RAISE EXCEPTION 'a pending change can only be marked as matched'
        USING ERRCODE = '23514', CONSTRAINT = 'age_confirmation_pending_trigger_only';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a pending change cannot be removed'
    USING ERRCODE = '23514', CONSTRAINT = 'age_confirmation_pending_trigger_only';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER age_confirmation_pending_guard BEFORE INSERT OR UPDATE OR DELETE ON age_confirmation_pending
  FOR EACH ROW EXECUTE FUNCTION age_confirmation_pending_guard();
--> statement-breakpoint
CREATE TRIGGER age_confirmation_pending_no_truncate BEFORE TRUNCATE ON age_confirmation_pending
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE FUNCTION age_confirmation_pending_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  row_matched boolean;
BEGIN
  SELECT matched INTO row_matched FROM age_confirmation_pending WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT row_matched THEN
    RAISE EXCEPTION 'community % was confirmed without a moderation event', NEW.community_id
      USING ERRCODE = '23514', CONSTRAINT = 'communities_age_confirmation_has_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER age_confirmation_pending_settle
  AFTER INSERT ON age_confirmation_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION age_confirmation_pending_settle();
--> statement-breakpoint
-- The age confirmation of a REAL community is written by exactly one path: the definer, inside the open
-- authorization of two people (age.confirm). The guard fires for EVERY role that is not a superuser: the table
-- owner (the migrator), the application logins and the definer outside the flow are all refused, on INSERT
-- (a real community is never born confirmed), on UPDATE of the mark (written once, never changed or cleared)
-- and on UPDATE of is_synthetic (a confirmed synthetic row never becomes real). Synthetic communities can
-- never be public (communities_synthetic_never_published), so they stay free for fixtures. A superuser can
-- already bypass every trigger (the replica replication role, DISABLE TRIGGER); the integrity verifier refuses
-- superuser application roles (docs/DATABASE.md, known limit), so the exemption opens nothing new.
CREATE FUNCTION communities_age_review_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = session_user) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT NEW.is_synthetic AND NEW.age_rating_reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a real community is never created with its age rating confirmed'
        USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.age_rating_reviewed_at IS NOT DISTINCT FROM NEW.age_rating_reviewed_at THEN
    -- the mark is untouched: a synthetic row carrying it cannot be turned into a real one
    IF OLD.is_synthetic AND NOT NEW.is_synthetic AND NEW.age_rating_reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a confirmed synthetic community never becomes real'
        USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.is_synthetic AND NEW.is_synthetic THEN
    RETURN NEW; -- synthetic rows are never public
  END IF;
  IF current_user <> 'megagrupos_definer' THEN
    RAISE EXCEPTION 'the age rating of a real community is confirmed only by the two-person flow'
      USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
  END IF;
  IF OLD.age_rating_reviewed_at IS NOT NULL OR NEW.age_rating_reviewed_at IS NULL THEN
    RAISE EXCEPTION 'the age confirmation is written once and never cleared'
      USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
  END IF;
  IF NEW.age_rating <> 'general' OR NEW.is_synthetic OR NEW.status NOT IN ('pending', 'suspended') THEN
    RAISE EXCEPTION 'only a general, non-synthetic community in pending or suspended can be confirmed'
      USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM moderation_authorizations a
      JOIN moderation_approval_requests q ON q.id = a.approval_request_id
     WHERE a.txid = txid_current() AND NOT a.consumed
       AND a.permission = 'age.confirm' AND a.action = 'confirm_age_rating'
       AND a.target_kind = 'community' AND a.target_id = NEW.id
       AND a.second_actor_id IS NOT NULL AND q.status = 'open' AND q.target_id = NEW.id) THEN
    RAISE EXCEPTION 'the age confirmation needs the open authorization of two people'
      USING ERRCODE = '23514', CONSTRAINT = 'communities_age_review_guard';
  END IF;
  NEW.age_rating_reviewed_at := clock_timestamp();
  INSERT INTO age_confirmation_pending (community_id) VALUES (NEW.id);
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER communities_age_review_guard BEFORE INSERT OR UPDATE OF age_rating_reviewed_at, is_synthetic ON communities
  FOR EACH ROW EXECUTE FUNCTION communities_age_review_guard();
--> statement-breakpoint

-- 4. The legal review and preservation tables (D34). Written only by operators (owner connection with
-- the proof of two registered responsible people); every rule is enforced again by triggers, for every
-- role including superusers (the one known limit is documented in the proposal). Nothing here ever
-- holds the document, a name, a case number or free text.
CREATE TABLE legal_review_records (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref text NOT NULL,
  report_id bigint NOT NULL REFERENCES reports (id) ON DELETE RESTRICT,
  outcome text NOT NULL,
  document_digest bytea NOT NULL,
  custody_slot text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  registered_by_operator bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  countersigned_by_operator bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  registrar_proof bytea,
  countersigner_proof bytea,
  bound_request_id bigint,
  used_authorization_id bigint,
  CONSTRAINT legal_review_records_ref_key UNIQUE (ref),
  CONSTRAINT legal_review_records_ref_format CHECK (ref ~ '^LR-[0-9A-F]{20}$'),
  CONSTRAINT legal_review_records_outcome_valid CHECK (outcome IN ('release_approved', 'preserve_required')),
  CONSTRAINT legal_review_records_digest_length CHECK (octet_length(document_digest) = 32),
  CONSTRAINT legal_review_records_custody_valid CHECK (custody_slot IN ('counsel_vault', 'owner_vault', 'external_escrow')),
  CONSTRAINT legal_review_records_validity CHECK (valid_until > registered_at AND valid_until <= registered_at + interval '30 days'),
  CONSTRAINT legal_review_records_two_operators CHECK (registered_by_operator <> countersigned_by_operator),
  CONSTRAINT legal_review_records_proofs_not_stored CHECK (registrar_proof IS NULL AND countersigner_proof IS NULL),
  CONSTRAINT legal_review_records_bound_key UNIQUE (bound_request_id),
  CONSTRAINT legal_review_records_used_key UNIQUE (used_authorization_id)
);
--> statement-breakpoint
CREATE TABLE legal_preservation_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref text NOT NULL,
  scope text NOT NULL,
  target_id bigint NOT NULL,
  document_digest bytea NOT NULL,
  custody_slot text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  registered_by_operator bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  countersigned_by_operator bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  registrar_proof bytea,
  countersigner_proof bytea,
  lifted_at timestamptz,
  lifted_review_id bigint REFERENCES legal_review_records (id) ON DELETE RESTRICT,
  lifted_by_operator bigint REFERENCES operator_identities (id) ON DELETE RESTRICT,
  lift_countersigned_by_operator bigint REFERENCES operator_identities (id) ON DELETE RESTRICT,
  lift_registrar_proof bytea,
  lift_countersigner_proof bytea,
  CONSTRAINT legal_preservation_orders_ref_key UNIQUE (ref),
  CONSTRAINT legal_preservation_orders_ref_format CHECK (ref ~ '^LP-[0-9A-F]{20}$'),
  CONSTRAINT legal_preservation_orders_scope_valid CHECK (scope IN ('report', 'community')),
  CONSTRAINT legal_preservation_orders_digest_length CHECK (octet_length(document_digest) = 32),
  CONSTRAINT legal_preservation_orders_custody_valid CHECK (custody_slot IN ('counsel_vault', 'owner_vault', 'external_escrow')),
  CONSTRAINT legal_preservation_orders_two_operators CHECK (registered_by_operator <> countersigned_by_operator),
  CONSTRAINT legal_preservation_orders_proofs_not_stored CHECK (registrar_proof IS NULL AND countersigner_proof IS NULL),
  CONSTRAINT legal_preservation_orders_lift_complete CHECK (
    (lifted_at IS NULL) = (lifted_review_id IS NULL)
    AND (lifted_at IS NULL) = (lifted_by_operator IS NULL)
    AND (lifted_at IS NULL) = (lift_countersigned_by_operator IS NULL)),
  CONSTRAINT legal_preservation_orders_lift_two_operators CHECK (lifted_by_operator IS NULL OR lifted_by_operator <> lift_countersigned_by_operator),
  CONSTRAINT legal_preservation_orders_lift_proofs_not_stored CHECK (lift_registrar_proof IS NULL AND lift_countersigner_proof IS NULL)
);
--> statement-breakpoint
CREATE INDEX legal_review_records_report_idx ON legal_review_records (report_id, id);
--> statement-breakpoint
CREATE INDEX legal_preservation_orders_live_idx ON legal_preservation_orders (scope, target_id) WHERE lifted_at IS NULL;
--> statement-breakpoint

-- Both operators must be registered, unrevoked responsible people with a matching proof.
CREATE FUNCTION legal_operators_checked(p_first bigint, p_first_proof bytea, p_second bigint, p_second_proof bytea) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  -- Serialise the validation with the revocation of an identity: both rows are locked FOR SHARE, in
  -- ascending id order (deterministic, so two acts never wait for each other in a cycle), BEFORE they are
  -- read and before any other lock of the act (the community comes after, global order: operators first).
  -- A revocation confirmed before this point is seen below; one that arrives later waits for the end of
  -- this transaction, whose rows then stay valid until its COMMIT or ROLLBACK.
  PERFORM 1 FROM operator_identities o WHERE o.id IN (p_first, p_second) ORDER BY o.id FOR SHARE;
  IF p_first IS NULL OR p_second IS NULL OR p_first = p_second OR p_first_proof IS NULL OR p_second_proof IS NULL
     OR p_first_proof = p_second_proof
     OR NOT EXISTS (
       SELECT 1 FROM operator_identities o
        WHERE o.id = p_first AND o.kind = 'responsible' AND o.revoked_at IS NULL AND o.proof_hash = sha256(p_first_proof))
     OR NOT EXISTS (
       SELECT 1 FROM operator_identities o
        WHERE o.id = p_second AND o.kind = 'responsible' AND o.revoked_at IS NULL AND o.proof_hash = sha256(p_second_proof)) THEN
    RAISE EXCEPTION 'the registration needs two authenticated responsible people'
      USING ERRCODE = '23514', CONSTRAINT = 'legal_records_operators';
  END IF;
END
$fn$;
--> statement-breakpoint
-- The preservation anchor (6.3): the community row. Resolve it, then take it FOR UPDATE as its own
-- command, held until the operator's COMMIT. Order: report (FOR SHARE) -> community (FOR UPDATE).
CREATE FUNCTION legal_lock_community_of_report(p_report bigint) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_community bigint;
BEGIN
  SELECT r.community_id INTO v_community FROM reports r WHERE r.id = p_report FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report % does not exist', p_report USING ERRCODE = '23503';
  END IF;
  PERFORM 1 FROM communities c WHERE c.id = v_community FOR UPDATE;
  RETURN v_community;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION legal_review_records_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  PERFORM legal_operators_checked(NEW.registered_by_operator, NEW.registrar_proof, NEW.countersigned_by_operator, NEW.countersigner_proof);
  NEW.registrar_proof := NULL;
  NEW.countersigner_proof := NULL;
  IF NEW.bound_request_id IS NOT NULL OR NEW.used_authorization_id IS NOT NULL THEN
    RAISE EXCEPTION 'a review record is born unbound and unused' USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
  END IF;
  IF NEW.ref IS NULL THEN
    NEW.ref := 'LR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 20));
  END IF;
  PERFORM legal_lock_community_of_report(NEW.report_id);
  NEW.registered_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER legal_review_records_before_insert BEFORE INSERT ON legal_review_records
  FOR EACH ROW EXECUTE FUNCTION legal_review_records_before_insert();
--> statement-breakpoint
CREATE FUNCTION legal_review_records_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
  v_ok boolean;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'review records are never deleted or truncated'
      USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
  END IF;
  IF (to_jsonb(NEW) - 'bound_request_id' - 'used_authorization_id')
     IS DISTINCT FROM (to_jsonb(OLD) - 'bound_request_id' - 'used_authorization_id') THEN
    RAISE EXCEPTION 'a review record never changes (only its binding and its single use)'
      USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
  END IF;
  IF NEW.bound_request_id IS DISTINCT FROM OLD.bound_request_id THEN
    IF OLD.bound_request_id IS NOT NULL OR NEW.bound_request_id IS NULL THEN
      RAISE EXCEPTION 'a review record is bound once' USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM moderation_approval_requests q
       WHERE q.id = NEW.bound_request_id AND q.permission = 'legal_hold.release'
         AND q.legal_review_id = NEW.id AND q.target_id = NEW.report_id AND q.status = 'open') INTO v_ok;
    IF NOT v_ok OR OLD.outcome <> 'release_approved' THEN
      RAISE EXCEPTION 'a review record is bound only to the open release request that names it'
        USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
    END IF;
  END IF;
  IF NEW.used_authorization_id IS DISTINCT FROM OLD.used_authorization_id THEN
    IF OLD.used_authorization_id IS NOT NULL OR NEW.used_authorization_id IS NULL OR NEW.bound_request_id IS NULL THEN
      RAISE EXCEPTION 'a review record is used once, after being bound' USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
    END IF;
    SELECT * INTO a FROM moderation_authorizations WHERE id = NEW.used_authorization_id;
    IF NOT FOUND OR NOT a.consumed OR a.txid <> txid_current() OR a.approval_request_id IS DISTINCT FROM NEW.bound_request_id
       OR a.action <> 'legal_hold_release' OR a.target_id <> NEW.report_id THEN
      RAISE EXCEPTION 'a review record is used only by the consumed authorization of its own request'
        USING ERRCODE = '23514', CONSTRAINT = 'legal_review_records_immutable';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER legal_review_records_guard BEFORE UPDATE OR DELETE ON legal_review_records
  FOR EACH ROW EXECUTE FUNCTION legal_review_records_guard();
--> statement-breakpoint
CREATE TRIGGER legal_review_records_no_truncate BEFORE TRUNCATE ON legal_review_records
  FOR EACH STATEMENT EXECUTE FUNCTION legal_review_records_guard();
--> statement-breakpoint
CREATE FUNCTION legal_preservation_orders_before() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_community bigint;
  v_rec legal_review_records;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM legal_operators_checked(NEW.registered_by_operator, NEW.registrar_proof, NEW.countersigned_by_operator, NEW.countersigner_proof);
    NEW.registrar_proof := NULL;
    NEW.countersigner_proof := NULL;
    IF NEW.lifted_at IS NOT NULL OR NEW.lifted_review_id IS NOT NULL OR NEW.lifted_by_operator IS NOT NULL
       OR NEW.lift_countersigned_by_operator IS NOT NULL OR NEW.lift_registrar_proof IS NOT NULL
       OR NEW.lift_countersigner_proof IS NOT NULL THEN
      RAISE EXCEPTION 'an order is born in force' USING ERRCODE = '23514', CONSTRAINT = 'legal_preservation_orders_immutable';
    END IF;
    IF NEW.ref IS NULL THEN
      NEW.ref := 'LP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 20));
    END IF;
    IF NEW.scope = 'report' THEN
      v_community := legal_lock_community_of_report(NEW.target_id);
    ELSE
      PERFORM 1 FROM communities c WHERE c.id = NEW.target_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'community % does not exist', NEW.target_id USING ERRCODE = '23503';
      END IF;
    END IF;
    NEW.registered_at := clock_timestamp();
    RETURN NEW;
  END IF;
  -- UPDATE: only lifting, once, by a countersigned release_approved record of the same report or community,
  -- AND by two NEW proofs of two distinct, registered, unrevoked responsible people, checked here, in the very
  -- statement that lifts, for this order and this review. The proofs are cleared before the row is written;
  -- the two operator ids stay as the record of who lifted and who countersigned.
  IF (to_jsonb(NEW) - 'lifted_at' - 'lifted_review_id' - 'lifted_by_operator' - 'lift_countersigned_by_operator'
        - 'lift_registrar_proof' - 'lift_countersigner_proof')
     IS DISTINCT FROM
     (to_jsonb(OLD) - 'lifted_at' - 'lifted_review_id' - 'lifted_by_operator' - 'lift_countersigned_by_operator'
        - 'lift_registrar_proof' - 'lift_countersigner_proof')
     OR OLD.lifted_at IS NOT NULL OR NEW.lifted_at IS NULL OR NEW.lifted_review_id IS NULL
     OR NEW.lifted_by_operator IS NULL OR NEW.lift_countersigned_by_operator IS NULL THEN
    RAISE EXCEPTION 'an order is only lifted, once, with the two operators who lift it' USING ERRCODE = '23514', CONSTRAINT = 'legal_preservation_orders_immutable';
  END IF;
  PERFORM legal_operators_checked(NEW.lifted_by_operator, NEW.lift_registrar_proof, NEW.lift_countersigned_by_operator, NEW.lift_countersigner_proof);
  NEW.lift_registrar_proof := NULL;
  NEW.lift_countersigner_proof := NULL;
  IF OLD.scope = 'report' THEN
    v_community := legal_lock_community_of_report(OLD.target_id);
  ELSE
    PERFORM 1 FROM communities c WHERE c.id = OLD.target_id FOR UPDATE;
    v_community := OLD.target_id;
  END IF;
  SELECT * INTO v_rec FROM legal_review_records WHERE id = NEW.lifted_review_id;
  IF NOT FOUND OR v_rec.outcome <> 'release_approved'
     OR v_rec.valid_until <= clock_timestamp() OR v_rec.registered_at <= OLD.registered_at
     OR NOT (
       (OLD.scope = 'report' AND v_rec.report_id = OLD.target_id)
       OR (OLD.scope = 'community' AND (SELECT r.community_id FROM reports r WHERE r.id = v_rec.report_id) = OLD.target_id)) THEN
    RAISE EXCEPTION 'an order is lifted only by a countersigned release record of its own report or community'
      USING ERRCODE = '23514', CONSTRAINT = 'legal_preservation_orders_immutable';
  END IF;
  NEW.lifted_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER legal_preservation_orders_before BEFORE INSERT OR UPDATE ON legal_preservation_orders
  FOR EACH ROW EXECUTE FUNCTION legal_preservation_orders_before();
--> statement-breakpoint
CREATE FUNCTION legal_preservation_orders_no_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'preservation orders are never deleted or truncated'
    USING ERRCODE = '23514', CONSTRAINT = 'legal_preservation_orders_immutable';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER legal_preservation_orders_no_delete BEFORE DELETE ON legal_preservation_orders
  FOR EACH ROW EXECUTE FUNCTION legal_preservation_orders_no_delete();
--> statement-breakpoint
CREATE TRIGGER legal_preservation_orders_no_truncate BEFORE TRUNCATE ON legal_preservation_orders
  FOR EACH STATEMENT EXECUTE FUNCTION legal_preservation_orders_no_delete();
--> statement-breakpoint

-- 5. The two-person approval request (5.1) and its link to the authorization.
CREATE TABLE moderation_approval_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  permission text NOT NULL REFERENCES rbac_permissions (permission) ON DELETE RESTRICT,
  target_kind text NOT NULL,
  target_id bigint NOT NULL,
  action text NOT NULL,
  from_value text NOT NULL,
  to_value text NOT NULL,
  reason_code text,
  payload_hash bytea NOT NULL,
  binding_hash bytea NOT NULL,
  legal_review_id bigint REFERENCES legal_review_records (id) ON DELETE RESTRICT,
  opened_by bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  opened_session_id bigint NOT NULL REFERENCES sessions (id) ON DELETE RESTRICT,
  opened_role_assignment_id bigint NOT NULL REFERENCES role_assignments (id) ON DELETE RESTRICT,
  opened_reauth_at timestamptz NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open',
  cancelled_at timestamptz,
  completed_at timestamptz,
  completed_authorization_id bigint,
  CONSTRAINT moderation_approval_requests_status_valid CHECK (status IN ('open', 'completed', 'cancelled', 'expired', 'invalidated')),
  CONSTRAINT moderation_approval_requests_kind_action CHECK (
    (permission = 'age.confirm' AND target_kind = 'community' AND action = 'confirm_age_rating' AND legal_review_id IS NULL)
    OR (permission = 'legal_hold.release' AND target_kind = 'report' AND action = 'legal_hold_release' AND legal_review_id IS NOT NULL)
    OR (permission = 'report.dismiss.grave' AND target_kind = 'report' AND action = 'report_grave_dismiss_2p' AND legal_review_id IS NULL)),
  CONSTRAINT moderation_approval_requests_payload_length CHECK (octet_length(payload_hash) = 32 AND octet_length(binding_hash) = 32),
  CONSTRAINT moderation_approval_requests_validity CHECK (expires_at > opened_at AND expires_at <= opened_at + interval '24 hours'),
  CONSTRAINT moderation_approval_requests_completed CHECK ((status = 'completed') = (completed_authorization_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT moderation_approval_requests_cancelled CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT moderation_approval_requests_completed_key UNIQUE (completed_authorization_id)
);
--> statement-breakpoint
-- One open request per (permission, target): the partial unique index is also the arbiter of the
-- opener's INSERT ... ON CONFLICT (a concurrent second opener waits for the first one's outcome).
CREATE UNIQUE INDEX moderation_approval_requests_one_open
  ON moderation_approval_requests (permission, target_kind, target_id) WHERE status = 'open';
--> statement-breakpoint
CREATE INDEX moderation_approval_requests_opened_by_idx ON moderation_approval_requests (opened_by);
--> statement-breakpoint
ALTER TABLE legal_review_records
  ADD CONSTRAINT legal_review_records_bound_request_fk FOREIGN KEY (bound_request_id) REFERENCES moderation_approval_requests (id) ON DELETE RESTRICT,
  ADD CONSTRAINT legal_review_records_used_authorization_fk FOREIGN KEY (used_authorization_id) REFERENCES moderation_authorizations (id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE moderation_authorizations
  ADD COLUMN approval_request_id bigint REFERENCES moderation_approval_requests (id) ON DELETE RESTRICT,
  ADD CONSTRAINT moderation_authorizations_approval_request_key UNIQUE (approval_request_id),
  ADD CONSTRAINT moderation_authorizations_request_has_second CHECK (approval_request_id IS NULL OR second_actor_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE moderation_approval_requests
  ADD CONSTRAINT moderation_approval_requests_completed_authorization_fk
  FOREIGN KEY (completed_authorization_id) REFERENCES moderation_authorizations (id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE moderation_authorizations DROP CONSTRAINT moderation_authorizations_target;
--> statement-breakpoint
ALTER TABLE moderation_authorizations
  ADD CONSTRAINT moderation_authorizations_target CHECK (
    (target_kind = 'community' AND action NOT IN (
       'submission_approve', 'submission_reject', 'report_action', 'report_dismiss',
       'legal_hold_release', 'report_grave_action', 'report_grave_dismiss', 'report_grave_dismiss_2p'))
    OR (target_kind = 'submission' AND action IN ('submission_approve', 'submission_reject'))
    OR (target_kind = 'report' AND action IN (
       'report_action', 'report_dismiss', 'legal_hold_release', 'report_grave_action',
       'report_grave_dismiss', 'report_grave_dismiss_2p')));
--> statement-breakpoint

-- The request is born open, by the definer only, and only its status moves (open -> completed,
-- cancelled, expired or invalidated). completed is the LAST write of a completion and needs the event.
CREATE FUNCTION moderation_approval_requests_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
  keep_status text;
  keep_cancelled timestamptz;
  keep_completed timestamptz;
  keep_auth bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user <> 'megagrupos_definer' OR NEW.status <> 'open'
       OR NEW.completed_authorization_id IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a request is opened by the moderation function, open and unused'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_immutable';
    END IF;
    NEW.opened_at := clock_timestamp();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    keep_status := NEW.status; keep_cancelled := NEW.cancelled_at;
    keep_completed := NEW.completed_at; keep_auth := NEW.completed_authorization_id;
    NEW.status := OLD.status; NEW.cancelled_at := OLD.cancelled_at;
    NEW.completed_at := OLD.completed_at; NEW.completed_authorization_id := OLD.completed_authorization_id;
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'only the status of a request changes'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_immutable';
    END IF;
    NEW.status := keep_status; NEW.cancelled_at := keep_cancelled;
    NEW.completed_at := keep_completed; NEW.completed_authorization_id := keep_auth;
    IF OLD.status <> 'open' OR NEW.status = 'open' OR current_user <> 'megagrupos_definer' THEN
      RAISE EXCEPTION 'a request leaves the open state once, by the moderation function'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_immutable';
    END IF;
    IF NEW.status = 'completed' THEN
      SELECT * INTO a FROM moderation_authorizations WHERE id = NEW.completed_authorization_id;
      IF NOT FOUND OR NOT a.consumed OR a.txid <> txid_current() OR a.approval_request_id IS DISTINCT FROM OLD.id
         OR a.user_id = OLD.opened_by OR a.second_actor_id IS DISTINCT FROM OLD.opened_by
         OR NOT EXISTS (SELECT 1 FROM moderation_events e WHERE e.authorization_id = a.id) THEN
        RAISE EXCEPTION 'a request is completed only after its authorization was consumed by its event'
          USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_completed_needs_event';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'requests are never deleted or truncated'
    USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_immutable';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_approval_requests_guard BEFORE INSERT OR UPDATE OR DELETE ON moderation_approval_requests
  FOR EACH ROW EXECUTE FUNCTION moderation_approval_requests_guard();
--> statement-breakpoint
CREATE TRIGGER moderation_approval_requests_no_truncate BEFORE TRUNCATE ON moderation_approval_requests
  FOR EACH STATEMENT EXECUTE FUNCTION moderation_approval_requests_guard();
--> statement-breakpoint
-- Deferred settles: a completed request has exactly one event naming its authorization and its opener
-- as second actor; an authorization born of a request ends the transaction with that request completed.
CREATE FUNCTION moderation_approval_requests_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM moderation_events e
   WHERE e.authorization_id = NEW.completed_authorization_id AND e.second_actor_id = NEW.opened_by;
  IF n <> 1 THEN
    RAISE EXCEPTION 'request % must have exactly one event naming its two people (found %)', NEW.id, n
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_approval_requests_one_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER moderation_approval_requests_settle
  AFTER UPDATE OF status ON moderation_approval_requests
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'completed' AND OLD.status = 'open')
  EXECUTE FUNCTION moderation_approval_requests_settle();
--> statement-breakpoint
CREATE FUNCTION moderation_authorizations_request_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  q moderation_approval_requests;
BEGIN
  SELECT * INTO q FROM moderation_approval_requests WHERE id = NEW.approval_request_id;
  IF NOT FOUND OR q.status <> 'completed' OR q.completed_authorization_id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'authorization % was born of a request that was not completed by it', NEW.id
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_request_completed';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER moderation_authorizations_request_settle
  AFTER INSERT ON moderation_authorizations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.approval_request_id IS NOT NULL)
  EXECUTE FUNCTION moderation_authorizations_request_settle();
--> statement-breakpoint
-- The authorization of a two-person permission exists only with its request (5.3 link 1, 5.4 layer 2).
-- Runs after the 0009 guard (by name), so txid and consumed are already stamped.
CREATE FUNCTION moderation_authorizations_zz_two_person() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_two boolean;
  q moderation_approval_requests;
BEGIN
  SELECT p.needs_two_people INTO v_two FROM rbac_permissions p WHERE p.permission = NEW.permission;
  IF v_two IS DISTINCT FROM (NEW.approval_request_id IS NOT NULL) THEN
    RAISE EXCEPTION 'a permission that needs two people is authorized through an approval request, and only it'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_needs_two_people';
  END IF;
  IF NEW.approval_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO q FROM moderation_approval_requests WHERE id = NEW.approval_request_id;
  IF NOT FOUND OR q.status <> 'open' OR q.expires_at <= clock_timestamp()
     OR q.permission <> NEW.permission OR q.target_kind <> NEW.target_kind OR q.target_id <> NEW.target_id
     OR q.action <> NEW.action OR q.payload_hash <> NEW.payload_hash
     OR NEW.user_id = q.opened_by OR NEW.second_actor_id IS DISTINCT FROM q.opened_by
     OR NEW.valid_until > q.expires_at THEN
    RAISE EXCEPTION 'the authorization does not match its open approval request'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_authorizations_matches_request';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_authorizations_zz_two_person BEFORE INSERT ON moderation_authorizations
  FOR EACH ROW EXECUTE FUNCTION moderation_authorizations_zz_two_person();
--> statement-breakpoint

-- 6. Events: the four new actions, their targets, and two people on the three two-person ones.
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_targets;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_action_valid;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_reason_valid;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_reason_valid CHECK (reason_code IS NULL OR reason_code IN (
    'policy_violation', 'adult_content', 'illegal_content', 'spam', 'duplicate', 'invalid_link', 'inactive',
    'owner_request', 'other', 'confirmed', 'referred', 'removed', 'no_violation', 'unverifiable',
    'already_resolved', 'legal_review_completed', 'order_expired', 'misclassified', 'retention_period_ended')),
  ADD CONSTRAINT moderation_events_action_valid CHECK (action IN (
    'approve', 'reject', 'suspend', 'restore', 'archive', 'confirm_age_rating', 'reclassify_age',
    'move_category', 'change_slug', 'submission_approve', 'submission_reject',
    'report_action', 'report_dismiss', 'legal_hold_release', 'report_grave_action',
    'report_grave_dismiss', 'report_grave_dismiss_2p')),
  ADD CONSTRAINT moderation_events_targets CHECK (
    CASE
      WHEN action IN ('submission_approve', 'submission_reject') THEN
        submission_id IS NOT NULL AND report_id IS NULL AND category_id IS NULL AND actor_kind = 'human'
        AND (CASE action WHEN 'submission_approve' THEN community_id IS NOT NULL ELSE community_id IS NULL END)
      WHEN action IN ('report_action', 'report_dismiss', 'legal_hold_release', 'report_grave_action',
                      'report_grave_dismiss', 'report_grave_dismiss_2p') THEN
        report_id IS NOT NULL AND community_id IS NOT NULL AND submission_id IS NULL AND category_id IS NULL
        AND actor_kind = 'human'
      ELSE submission_id IS NULL AND report_id IS NULL AND num_nonnulls(community_id, category_id) = 1
    END),
  ADD CONSTRAINT moderation_events_two_people CHECK (
    action NOT IN ('confirm_age_rating', 'legal_hold_release', 'report_grave_dismiss_2p')
    OR actor_kind <> 'human' OR second_actor_id IS NOT NULL),
  ADD CONSTRAINT moderation_events_grave_values CHECK (
    actor_kind <> 'human' OR (
      (action <> 'legal_hold_release' OR (from_value = 'held' AND to_value = 'released'))
      AND (action NOT IN ('report_grave_dismiss', 'report_grave_dismiss_2p') OR to_value = 'dismissed')
      AND (action <> 'report_grave_action' OR to_value = 'actioned')
      AND (action <> 'confirm_age_rating' OR (from_value = 'general' AND to_value = 'general' AND reason_code IS NULL))));
--> statement-breakpoint

-- 7. Actions and permissions (section 10). report_action and report_dismiss keep their 0011 meaning
-- (general reports); the new actions map to the four permissions of this phase.
CREATE OR REPLACE FUNCTION moderation_action_permission(p_action text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT CASE p_action
    WHEN 'approve' THEN 'community.publish'
    WHEN 'submission_approve' THEN 'submission.approve'
    WHEN 'submission_reject' THEN 'submission.approve'
    WHEN 'suspend' THEN 'community.suspend'
    WHEN 'restore' THEN 'community.restore'
    WHEN 'archive' THEN 'community.archive'
    WHEN 'report_action' THEN 'report.resolve'
    WHEN 'report_dismiss' THEN 'report.resolve'
    WHEN 'confirm_age_rating' THEN 'age.confirm'
    WHEN 'legal_hold_release' THEN 'legal_hold.release'
    WHEN 'report_grave_action' THEN 'report.resolve.grave'
    WHEN 'report_grave_dismiss' THEN 'report.resolve.grave'
    WHEN 'report_grave_dismiss_2p' THEN 'report.dismiss.grave'
    WHEN 'record_verification' THEN 'verification.record'
    ELSE NULL
  END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_approval_binding(
  p_permission text, p_kind text, p_target bigint, p_action text, p_from text, p_to text, p_reason text, p_review_ref text)
RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT moderation_payload_hash('approval', p_permission, p_kind, p_target::text, p_action, p_from, p_to, p_reason, p_review_ref)
$fn$;
--> statement-breakpoint

-- 8. The event consumption: now with the two-person links (5.3 links 3 to 5), the report grave actions,
-- the legal hold tracker and the age confirmation tracker. The 0011 behaviour is unchanged for the
-- 0011 actions.
CREATE OR REPLACE FUNCTION moderation_events_consume_authorization() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
  q moderation_approval_requests;
  v_kind text;
  v_target bigint;
  v_two boolean;
  v_tracker text;
  v_to text;
  v_reasons text[];
  s_community bigint;
  rep record;
  p record;
BEGIN
  IF NEW.actor_kind = 'structural' THEN
    IF current_user = 'megagrupos_definer' THEN
      RAISE EXCEPTION 'moderation functions write human events only'
        USING ERRCODE = '42501', CONSTRAINT = 'moderation_events_definer_human';
    END IF;
    RETURN NEW;
  END IF;
  IF moderation_action_permission(NEW.action) IS NULL THEN
    RAISE EXCEPTION 'no human decision exists for the action %', NEW.action
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_authorization';
  END IF;
  v_two := NEW.action IN ('confirm_age_rating', 'legal_hold_release', 'report_grave_dismiss_2p');
  IF NEW.action IN ('submission_approve', 'submission_reject') THEN
    IF NEW.submission_id IS NULL OR NEW.report_id IS NOT NULL THEN
      RAISE EXCEPTION 'a submission decision names its submission' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
    END IF;
    v_kind := 'submission';
    v_target := NEW.submission_id;
  ELSIF NEW.action IN ('report_action', 'report_dismiss', 'legal_hold_release', 'report_grave_action',
                       'report_grave_dismiss', 'report_grave_dismiss_2p') THEN
    IF NEW.report_id IS NULL OR NEW.community_id IS NULL OR NEW.submission_id IS NOT NULL THEN
      RAISE EXCEPTION 'a report decision names its report' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
    END IF;
    v_kind := 'report';
    v_target := NEW.report_id;
  ELSE
    IF NEW.community_id IS NULL OR NEW.submission_id IS NOT NULL OR NEW.report_id IS NOT NULL THEN
      RAISE EXCEPTION 'a community event names its community and nothing else' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
    END IF;
    v_kind := 'community';
    v_target := NEW.community_id;
  END IF;
  SELECT * INTO a FROM moderation_authorizations
   WHERE txid = txid_current()
     AND event_table = 'moderation_events'
     AND NOT consumed
     AND action = NEW.action
     AND permission = moderation_action_permission(NEW.action)
     AND target_kind = v_kind AND target_id = v_target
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
     OR (NEW.second_actor_id IS NOT NULL AND NEW.second_actor_id IS DISTINCT FROM a.second_actor_id) THEN
    RAISE EXCEPTION 'the event names an author different from its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorship_matches';
  END IF;
  -- Link 5: the two-person actions need their open request, linked to this very authorization.
  IF v_two THEN
    SELECT * INTO q FROM moderation_approval_requests WHERE id = a.approval_request_id;
    IF a.approval_request_id IS NULL OR a.second_actor_id IS NULL OR NOT FOUND
       OR q.status <> 'open' OR q.permission <> a.permission OR q.action <> NEW.action
       OR q.target_kind <> v_kind OR q.target_id <> v_target
       OR q.payload_hash <> a.payload_hash OR q.opened_by <> a.second_actor_id OR a.user_id = q.opened_by THEN
      RAISE EXCEPTION 'the two-person event does not match its open approval request'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_request';
    END IF;
  ELSIF a.approval_request_id IS NOT NULL OR a.second_actor_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the two-person actions carry a second person'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_request';
  END IF;
  IF v_kind = 'submission' THEN
    SELECT * INTO p FROM submission_change_pending
     WHERE submission_id = NEW.submission_id AND NOT matched AND txid = txid_current()
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'there is no unrecorded status change of submission % in this transaction (the event must come after the change, once)', NEW.submission_id
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_submission_change';
    END IF;
    SELECT s.community_id INTO s_community FROM submissions s WHERE s.id = NEW.submission_id;
    IF p.from_value <> 'received' OR NEW.from_value IS DISTINCT FROM p.from_value
       OR NEW.to_value IS DISTINCT FROM p.to_value
       OR (NEW.action = 'submission_approve' AND (p.to_value <> 'approved' OR s_community IS DISTINCT FROM NEW.community_id))
       OR (NEW.action = 'submission_reject' AND (p.to_value NOT IN ('rejected', 'duplicate', 'spam') OR NEW.community_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'the event does not match the change of its submission'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_submission';
    END IF;
    UPDATE submission_change_pending SET matched = true WHERE id = p.id;
  ELSIF v_kind = 'report' THEN
    v_tracker := CASE WHEN NEW.action = 'legal_hold_release' THEN 'legal_hold' ELSE 'status' END;
    SELECT * INTO p FROM report_change_pending
     WHERE report_id = NEW.report_id AND kind = v_tracker AND NOT matched AND txid = txid_current()
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'there is no unrecorded change of report % in this transaction (the event must come after the change, once)', NEW.report_id
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_report_change';
    END IF;
    SELECT r.community_id, r.reason, r.legal_hold, r.status INTO rep FROM reports r WHERE r.id = NEW.report_id;
    IF rep.community_id IS DISTINCT FROM NEW.community_id
       OR NEW.from_value IS DISTINCT FROM p.from_value OR NEW.to_value IS DISTINCT FROM p.to_value THEN
      RAISE EXCEPTION 'the event does not match the change of its report'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_report';
    END IF;
    IF v_tracker = 'legal_hold' THEN
      IF rep.status NOT IN ('actioned', 'dismissed') OR rep.legal_hold OR NOT report_is_grave(rep.reason, rep.legal_hold)
         OR NEW.reason_code IS NULL
         OR NEW.reason_code NOT IN ('legal_review_completed', 'order_expired', 'misclassified', 'retention_period_ended') THEN
        RAISE EXCEPTION 'the event does not match the release of its report'
          USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_report';
      END IF;
    ELSE
      v_to := CASE WHEN NEW.action IN ('report_action', 'report_grave_action') THEN 'actioned' ELSE 'dismissed' END;
      v_reasons := CASE
        WHEN NEW.action IN ('report_action', 'report_dismiss') THEN NULL
        WHEN NEW.action = 'report_grave_action' THEN ARRAY['confirmed', 'referred', 'removed']
        ELSE ARRAY['no_violation', 'duplicate', 'unverifiable', 'already_resolved'] END;
      IF p.from_value NOT IN ('open', 'reviewing') OR p.to_value <> v_to
         OR (v_reasons IS NULL AND NEW.reason_code IS NOT NULL)
         OR (v_reasons IS NOT NULL AND (NEW.reason_code IS NULL OR NOT (NEW.reason_code = ANY (v_reasons))))
         OR (NEW.action IN ('report_action', 'report_dismiss') AND report_is_grave(rep.reason, rep.legal_hold))
         OR (NEW.action IN ('report_grave_action', 'report_grave_dismiss', 'report_grave_dismiss_2p')
             AND NOT report_is_grave(rep.reason, rep.legal_hold))
         OR (NEW.action = 'report_grave_dismiss' AND rep.reason <> 'illegal')
         OR (NEW.action = 'report_grave_dismiss_2p' AND rep.reason NOT IN ('minors', 'non_consensual_intimate')) THEN
        RAISE EXCEPTION 'the event does not match the change of its report'
          USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_report';
      END IF;
      -- D29/D33, derived from the REAL transition: whatever the function, the permission or the action
      -- the caller chose, a dismissal of minors / non_consensual_intimate needs the second approval.
      IF p.requires_second_approval AND NEW.action <> 'report_grave_dismiss_2p' THEN
        RAISE EXCEPTION 'this dismissal needs the second approval of report.dismiss.grave'
          USING ERRCODE = '23514', CONSTRAINT = 'reports_grave_dismiss_needs_second_approval';
      END IF;
      IF NEW.action = 'report_grave_dismiss_2p' AND NOT p.requires_second_approval THEN
        RAISE EXCEPTION 'the two-person dismissal is only for minors and non_consensual_intimate'
          USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_report';
      END IF;
    END IF;
    UPDATE report_change_pending SET matched = true WHERE id = p.id;
  ELSIF NEW.action = 'confirm_age_rating' THEN
    SELECT * INTO p FROM age_confirmation_pending
     WHERE community_id = NEW.community_id AND NOT matched AND txid = txid_current()
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'there is no unrecorded age confirmation of community % in this transaction', NEW.community_id
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_change';
    END IF;
    UPDATE age_confirmation_pending SET matched = true WHERE id = p.id;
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

-- The preservation protocol, second line (6.3): checked again at COMMIT, in a new command. It does not
-- replace the locks; it covers a future function that skips them.
CREATE FUNCTION reports_legal_hold_release_final() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_community bigint;
BEGIN
  SELECT r.community_id INTO v_community FROM reports r WHERE r.id = NEW.id;
  IF EXISTS (
    SELECT 1 FROM legal_preservation_orders o
     WHERE o.lifted_at IS NULL AND ((o.scope = 'report' AND o.target_id = NEW.id) OR (o.scope = 'community' AND o.target_id = v_community)))
     OR EXISTS (
    SELECT 1 FROM legal_review_records x
     WHERE x.report_id = NEW.id AND x.outcome = 'preserve_required'
       AND x.id > coalesce((SELECT max(y.id) FROM legal_review_records y WHERE y.report_id = NEW.id AND y.outcome = 'release_approved'
                             AND y.used_authorization_id IS NOT NULL), 0)) THEN
    RAISE EXCEPTION 'report % has a preservation obligation in force', NEW.id
      USING ERRCODE = '23514', CONSTRAINT = 'reports_release_preservation_final';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER reports_legal_hold_release_final
  AFTER UPDATE OF legal_hold ON reports
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.legal_hold AND NOT NEW.legal_hold)
  EXECUTE FUNCTION reports_legal_hold_release_final();
--> statement-breakpoint

-- 8.1 The reviewer guard of 0009 learns the dismissal of two people: the reviewer of a report dismissed
-- under report.dismiss.grave is the completing person, whose authorization is open in this transaction.
CREATE OR REPLACE FUNCTION record_reviewer_guard() RETURNS trigger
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
       AND a.permission IN ('submission.review', 'submission.approve', 'report.resolve', 'report.resolve.grave', 'report.dismiss.grave')
       AND clock_timestamp() <= a.valid_until
  ) THEN
    RAISE EXCEPTION 'a reviewer is recorded only by a moderation function holding that user''s authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'reviewed_by_has_authorization';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint

-- 9. Owners of the commit-time functions (they run at COMMIT as the committing login, so they must be
-- definer-owned and SECURITY DEFINER, as in 0011).
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION age_confirmation_pending_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION moderation_approval_requests_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION moderation_authorizations_request_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION reports_legal_hold_release_final() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION age_confirmation_pending_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_approval_requests_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_authorizations_request_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION reports_legal_hold_release_final() OWNER TO megagrupos_definer;
--> statement-breakpoint

-- 10. Privileges of the definer, column by column. NOTHING here is lent by a test fixture.
GRANT SELECT ON moderation_approval_requests TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (permission, target_kind, target_id, action, from_value, to_value, reason_code, payload_hash,
              binding_hash, legal_review_id, opened_by, opened_session_id, opened_role_assignment_id,
              opened_reauth_at, expires_at)
  ON moderation_approval_requests TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (status, cancelled_at, completed_at, completed_authorization_id) ON moderation_approval_requests TO megagrupos_definer;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE moderation_approval_requests_id_seq TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT, INSERT (community_id), UPDATE (matched) ON age_confirmation_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE age_confirmation_pending_id_seq TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, ref, report_id, outcome, registered_at, valid_until, countersigned_by_operator, bound_request_id, used_authorization_id)
  ON legal_review_records TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (bound_request_id, used_authorization_id) ON legal_review_records TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, scope, target_id, registered_at, lifted_at) ON legal_preservation_orders TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (age_rating_reviewed_at) ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (age_rating_reviewed_at) ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (legal_hold_released_at) ON reports TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (legal_hold, legal_hold_released_at) ON reports TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (kind, requires_second_approval) ON report_change_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (kind, requires_second_approval) ON report_change_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (second_actor_id) ON moderation_events TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, state) ON users TO megagrupos_definer;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION moderation_approval_binding(text, text, bigint, text, text, text, text, text) TO megagrupos_definer;
--> statement-breakpoint

-- 11. Functions owned by megagrupos_definer.
SET ROLE megagrupos_definer;
--> statement-breakpoint

-- 11.1 moderation_open_authorization (0011 helper): a permission that needs two people is never
-- authorized through it (5.4 layer 2). The 0011 operations are not touched.
CREATE OR REPLACE FUNCTION moderation_open_authorization(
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
  v_status text;
  v_reason text;
  v_hold boolean;
  v_community bigint;
  sess sessions;
  asg role_assignments;
  v_valid timestamptz;
  v_id bigint;
  v_family text;
BEGIN
  v_family := CASE
    WHEN p_action IN ('submission_approve', 'submission_reject') THEN 'submission'
    WHEN p_action IN ('report_action', 'report_dismiss') THEN 'report'
    ELSE 'community' END;
  IF p_target_kind IS NULL OR p_target_kind NOT IN ('community', 'submission', 'report')
     OR p_target_id IS NULL OR p_action IS NULL
     OR p_payload_hash IS NULL OR octet_length(p_payload_hash) <> 32
     OR p_permission IS DISTINCT FROM moderation_action_permission(p_action)
     OR p_target_kind <> v_family THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO perm FROM rbac_permissions WHERE permission = p_permission;
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.moderation OR perm.read_only OR perm.global_ok
     OR perm.needs_two_people THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF p_target_kind = 'community' THEN
    SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = p_target_id;
    IF v_age IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
  ELSIF p_target_kind = 'submission' THEN
    SELECT s.proposed_age_rating, s.status INTO v_age, v_status FROM submissions s WHERE s.id = p_target_id;
    IF NOT FOUND OR v_status IS DISTINCT FROM 'received'
       OR (p_action = 'submission_approve' AND v_age IS DISTINCT FROM 'general') THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT r.status, r.reason, r.legal_hold, r.community_id INTO v_status, v_reason, v_hold, v_community
      FROM reports r WHERE r.id = p_target_id;
    IF NOT FOUND OR v_status NOT IN ('open', 'reviewing') OR report_is_grave(v_reason, v_hold) THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = v_community;
    IF v_age IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL OR d.out_role_assignment_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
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

-- 11.2 The authorization of the 0012 decisions: serious reports, the legal hold and the age
-- confirmation. p_request_id is NULL for the one-person serious resolution and set (the open request,
-- already locked by the caller) for the three two-person decisions. The permission, the action and the
-- target must agree with the REAL resource, read here under the caller's locks.
CREATE FUNCTION moderation_open_decision_authorization(
  p_token_hash bytea, p_permission text, p_target_kind text, p_target_id bigint, p_action text,
  p_payload_hash bytea, p_request_id bigint)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  perm rbac_permissions;
  d record;
  q moderation_approval_requests;
  v_age text;
  v_status text;
  v_reason text;
  v_hold boolean;
  v_community bigint;
  sess sessions;
  asg role_assignments;
  v_valid timestamptz;
  v_id bigint;
BEGIN
  IF p_target_kind IS NULL OR p_target_kind NOT IN ('community', 'report')
     OR p_target_id IS NULL OR p_action IS NULL
     OR p_payload_hash IS NULL OR octet_length(p_payload_hash) <> 32
     OR p_permission IS DISTINCT FROM moderation_action_permission(p_action)
     OR p_action NOT IN ('confirm_age_rating', 'legal_hold_release', 'report_grave_action', 'report_grave_dismiss', 'report_grave_dismiss_2p')
     OR p_target_kind <> (CASE WHEN p_action = 'confirm_age_rating' THEN 'community' ELSE 'report' END) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO perm FROM rbac_permissions WHERE permission = p_permission;
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.moderation OR perm.read_only OR perm.global_ok
     OR perm.needs_two_people IS DISTINCT FROM (p_request_id IS NOT NULL) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF p_target_kind = 'community' THEN
    SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = p_target_id;
    IF v_age IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT r.status, r.reason, r.legal_hold, r.community_id INTO v_status, v_reason, v_hold, v_community
      FROM reports r WHERE r.id = p_target_id;
    IF NOT FOUND OR NOT report_is_grave(v_reason, v_hold) THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = v_community;
    IF v_age IS DISTINCT FROM 'general' THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    -- 5.4 layer 2: the combination (report, action) must fit the real report and the permission.
    IF p_action = 'legal_hold_release' THEN
      IF v_status NOT IN ('actioned', 'dismissed') THEN
        RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF v_status NOT IN ('open', 'reviewing')
         OR (p_action = 'report_grave_dismiss' AND v_reason <> 'illegal')
         OR (p_action = 'report_grave_dismiss_2p' AND v_reason NOT IN ('minors', 'non_consensual_intimate'))
         OR (v_reason IN ('minors', 'non_consensual_intimate') AND p_action IN ('report_grave_dismiss', 'report_dismiss')) THEN
        RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL OR d.out_role_assignment_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO sess FROM sessions WHERE id = d.out_session_id;
  SELECT * INTO asg FROM role_assignments WHERE id = d.out_role_assignment_id;
  v_valid := least(clock_timestamp() + interval '10 seconds', sess.expires_at, asg.expires_at);
  IF perm.reauth_seconds > 0 THEN
    v_valid := least(v_valid, sess.reauthenticated_at + make_interval(secs => perm.reauth_seconds));
  END IF;
  IF p_request_id IS NOT NULL THEN
    SELECT * INTO q FROM moderation_approval_requests WHERE id = p_request_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    v_valid := least(v_valid, q.expires_at);
  END IF;
  IF v_valid <= clock_timestamp() THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO moderation_authorizations
    (user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind,
     target_id, action, payload_hash, valid_until, second_actor_id, approval_request_id)
  VALUES
    (d.out_user_id, d.out_role, d.out_permission, d.out_scope, d.out_session_id, d.out_role_assignment_id,
     'moderation_events', p_target_kind, p_target_id, p_action, p_payload_hash, v_valid,
     q.opened_by, p_request_id)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$fn$;
--> statement-breakpoint

-- 11.3 Pure state helpers (no locks; the callers hold the locks that matter).
CREATE FUNCTION moderation_opener_enabled(p_user bigint, p_assignment bigint, p_permission text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM users u
      JOIN role_assignments ra ON ra.id = p_assignment AND ra.user_id = u.id
      JOIN rbac_roles ro ON ro.role = ra.role AND ro.enabled
      JOIN rbac_role_permissions rp ON rp.role = ra.role AND rp.permission = p_permission
     WHERE u.id = p_user AND u.state = 'active'
       AND ra.revoked_at IS NULL AND ra.expires_at > clock_timestamp() AND ra.scope = 'general')
$fn$;
--> statement-breakpoint
-- The review record of a release: NULL when usable, MG028 (absent or insufficient) or MG029 (a
-- preservation obligation in force). p_request is NULL at opening (the record must still be unbound)
-- and the request id at completion (the record must be bound to exactly that request).
CREATE FUNCTION moderation_review_problem(p_record bigint, p_request bigint, p_report bigint, p_community bigint) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  rec record;
BEGIN
  SELECT x.id, x.report_id, x.outcome, x.valid_until, x.countersigned_by_operator, x.bound_request_id, x.used_authorization_id
    INTO rec FROM legal_review_records x WHERE x.id = p_record;
  IF NOT FOUND OR rec.report_id <> p_report OR rec.outcome <> 'release_approved'
     OR rec.countersigned_by_operator IS NULL OR rec.valid_until <= clock_timestamp()
     OR rec.bound_request_id IS DISTINCT FROM p_request OR rec.used_authorization_id IS NOT NULL THEN
    RETURN 'MG028';
  END IF;
  IF EXISTS (SELECT 1 FROM legal_review_records y WHERE y.report_id = p_report AND y.outcome = 'preserve_required' AND y.id > rec.id) THEN
    RETURN 'MG028';
  END IF;
  IF EXISTS (
    SELECT 1 FROM legal_preservation_orders o
     WHERE o.lifted_at IS NULL AND ((o.scope = 'report' AND o.target_id = p_report) OR (o.scope = 'community' AND o.target_id = p_community))) THEN
    RETURN 'MG029';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_raise_approval_error(p_code text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF p_code IS NULL THEN RETURN; END IF;
  RAISE EXCEPTION '%', CASE p_code
    WHEN 'MG028' THEN 'the legal review is missing or insufficient'
    WHEN 'MG029' THEN 'a preservation obligation is in force'
    ELSE 'approval refused' END
    USING ERRCODE = p_code;
END
$fn$;
--> statement-breakpoint
-- The effective state of a request: its stored status, or, while stored open, expired / invalidated
-- when its deadline passed, its opener lost the habilitation it was opened under, or (release) its
-- review record is no longer usable. Never writes.
CREATE FUNCTION moderation_approval_effective_state(p_id bigint) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  r moderation_approval_requests;
  v_community bigint;
BEGIN
  SELECT * INTO r FROM moderation_approval_requests WHERE id = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF r.status <> 'open' THEN RETURN r.status; END IF;
  IF r.expires_at <= clock_timestamp() THEN RETURN 'expired'; END IF;
  IF NOT moderation_opener_enabled(r.opened_by, r.opened_role_assignment_id, r.permission) THEN RETURN 'invalidated'; END IF;
  IF r.permission = 'legal_hold.release' THEN
    SELECT x.community_id INTO v_community FROM reports x WHERE x.id = r.target_id;
    IF moderation_review_problem(r.legal_review_id, r.id, r.target_id, v_community) IS NOT NULL THEN RETURN 'invalidated'; END IF;
  END IF;
  RETURN 'open';
END
$fn$;
--> statement-breakpoint

-- 11.4 Opening a request (5.6: O1 to O7). No EXCEPTION block anywhere: no subtransaction, no
-- half-written state. Locks, in class order: users/sessions/role_assignments, requests of the target,
-- report, community, review record; only then the INSERT of the request.
CREATE FUNCTION moderation_open_approval(
  p_token_hash bytea, p_permission text, p_target_id bigint, p_reason_code text, p_legal_review_ref text,
  OUT out_request_id bigint, OUT out_expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  sess sessions;
  asg role_assignments;
  v_kind text;
  v_action text;
  v_from text;
  v_to text;
  v_reason text;
  r record;
  v_state text;
  rep record;
  com record;
  rec record;
  v_review_id bigint;
  v_review_ref text;
  v_community bigint;
  v_expires timestamptz;
BEGIN
  IF p_token_hash IS NULL OR p_permission IS NULL OR p_target_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'approvals need READ COMMITTED' USING ERRCODE = 'MG018';
  END IF;
  IF p_permission = 'age.confirm' THEN
    IF p_reason_code IS NOT NULL OR p_legal_review_ref IS NOT NULL THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    v_kind := 'community'; v_action := 'confirm_age_rating'; v_from := 'general'; v_to := 'general'; v_reason := NULL;
  ELSIF p_permission = 'legal_hold.release' THEN
    IF p_reason_code IS NULL OR p_reason_code NOT IN ('legal_review_completed', 'order_expired', 'misclassified', 'retention_period_ended')
       OR p_legal_review_ref IS NULL OR p_legal_review_ref !~ '^LR-[0-9A-F]{20}$' THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    v_kind := 'report'; v_action := 'legal_hold_release'; v_from := 'held'; v_to := 'released'; v_reason := p_reason_code;
    v_review_ref := p_legal_review_ref;
  ELSIF p_permission = 'report.dismiss.grave' THEN
    IF p_reason_code IS NULL OR p_reason_code NOT IN ('no_violation', 'duplicate', 'unverifiable', 'already_resolved')
       OR p_legal_review_ref IS NOT NULL THEN
      RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
    END IF;
    v_kind := 'report'; v_action := 'report_grave_dismiss_2p'; v_to := 'dismissed'; v_reason := p_reason_code;
  ELSE
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- O1: users, sessions, role_assignments (inside auth_authorize_detail).
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL OR d.out_role_assignment_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO sess FROM sessions WHERE id = d.out_session_id;
  SELECT * INTO asg FROM role_assignments WHERE id = d.out_role_assignment_id;
  -- O2: the open requests of this very target, in id order. Stale ones are materialised; a usable one
  -- refuses the opening. This comes BEFORE any lock on the target (the order that avoids the inversion
  -- against a completion that holds the request and wants the target).
  FOR r IN
    SELECT q.id FROM moderation_approval_requests q
     WHERE q.permission = p_permission AND q.target_kind = v_kind AND q.target_id = p_target_id AND q.status = 'open'
     ORDER BY q.id FOR UPDATE
  LOOP
    v_state := moderation_approval_effective_state(r.id);
    IF v_state = 'open' THEN
      RAISE EXCEPTION 'an approval request is already open for this target' USING ERRCODE = 'MG026';
    END IF;
    UPDATE moderation_approval_requests SET status = v_state WHERE id = r.id AND status = 'open';
  END LOOP;
  -- O3: the target, per type.
  IF v_kind = 'community' THEN
    SELECT c.id, c.status, c.age_rating, c.is_synthetic, c.age_rating_reviewed_at INTO com
      FROM communities c WHERE c.id = p_target_id FOR SHARE;
    IF NOT FOUND OR com.age_rating <> 'general' THEN
      RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
    END IF;
    IF com.age_rating_reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'the age rating is already confirmed' USING ERRCODE = 'MG024';
    END IF;
    IF com.is_synthetic OR com.status NOT IN ('pending', 'suspended') THEN
      RAISE EXCEPTION 'the community is not in the conditions of a confirmation' USING ERRCODE = 'MG025';
    END IF;
  ELSE
    SELECT x.id, x.community_id, x.reason, x.status, x.legal_hold, x.legal_hold_released_at INTO rep
      FROM reports x WHERE x.id = p_target_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
    END IF;
    v_community := rep.community_id;
    SELECT c.id, c.age_rating INTO com FROM communities c WHERE c.id = v_community FOR SHARE;
    IF NOT FOUND OR com.age_rating <> 'general' THEN
      RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
    END IF;
    IF v_action = 'legal_hold_release' THEN
      IF rep.status NOT IN ('actioned', 'dismissed') OR NOT rep.legal_hold OR rep.legal_hold_released_at IS NOT NULL
         OR NOT report_is_grave(rep.reason, rep.legal_hold) THEN
        RAISE EXCEPTION 'the report is not in the conditions of a release' USING ERRCODE = 'MG025';
      END IF;
    ELSE
      IF rep.status NOT IN ('open', 'reviewing') OR rep.reason NOT IN ('minors', 'non_consensual_intimate') THEN
        RAISE EXCEPTION 'the report is not in the conditions of this dismissal' USING ERRCODE = 'MG025';
      END IF;
      v_from := rep.status;
    END IF;
  END IF;
  -- O4: only the release: the review record, then (new commands) its sufficiency and the preservation.
  IF v_action = 'legal_hold_release' THEN
    SELECT x.id, x.ref INTO rec FROM legal_review_records x
     WHERE x.ref = v_review_ref AND x.report_id = p_target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the legal review is missing or insufficient' USING ERRCODE = 'MG028';
    END IF;
    v_review_id := rec.id;
    PERFORM moderation_raise_approval_error(moderation_review_problem(v_review_id, NULL, p_target_id, v_community));
  END IF;
  -- O5: the request itself. The partial unique index is the arbiter.
  v_expires := least(clock_timestamp() + interval '24 hours', asg.expires_at);
  INSERT INTO moderation_approval_requests
    (permission, target_kind, target_id, action, from_value, to_value, reason_code, payload_hash, binding_hash,
     legal_review_id, opened_by, opened_session_id, opened_role_assignment_id, opened_reauth_at, expires_at)
  VALUES
    (p_permission, v_kind, p_target_id, v_action, v_from, v_to, v_reason,
     moderation_event_payload_hash(v_from, v_to, v_reason),
     moderation_approval_binding(p_permission, v_kind, p_target_id, v_action, v_from, v_to, v_reason, v_review_ref),
     v_review_id, d.out_user_id, d.out_session_id, d.out_role_assignment_id, sess.reauthenticated_at, v_expires)
  ON CONFLICT (permission, target_kind, target_id) WHERE status = 'open' DO NOTHING
  RETURNING id INTO out_request_id;
  IF out_request_id IS NULL THEN
    RAISE EXCEPTION 'an approval request is already open for this target' USING ERRCODE = 'MG026';
  END IF;
  out_expires_at := v_expires;
  -- O6: bind the review record to the request (once).
  IF v_action = 'legal_hold_release' THEN
    UPDATE legal_review_records SET bound_request_id = out_request_id WHERE id = v_review_id AND bound_request_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the legal review is missing or insufficient' USING ERRCODE = 'MG028';
    END IF;
  END IF;
  -- O7: the record of the opening (ids only).
  PERFORM auth_record_event('approval_open', d.out_user_id, d.out_session_id, NULL,
    jsonb_build_object('request', out_request_id, 'target', p_target_id));
END
$fn$;
--> statement-breakpoint

-- 11.5 Cancelling (only the opener): NOWAIT on the request, so a completion in flight is never waited for.
CREATE FUNCTION moderation_cancel_approval(p_token_hash bytea, p_request_id bigint, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_permission text;
  d record;
  r moderation_approval_requests;
BEGIN
  IF p_token_hash IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT q.permission INTO v_permission FROM moderation_approval_requests q WHERE q.id = p_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval request not found' USING ERRCODE = 'MG019';
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, v_permission, 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM moderation_approval_requests WHERE id = p_request_id FOR UPDATE NOWAIT;
  IF r.opened_by <> d.out_user_id THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF r.status <> 'open' THEN
    RAISE EXCEPTION 'the approval request is not open' USING ERRCODE = 'MG020';
  END IF;
  UPDATE moderation_approval_requests SET status = 'cancelled', cancelled_at = clock_timestamp() WHERE id = r.id;
  PERFORM auth_record_event('approval_cancel', d.out_user_id, d.out_session_id, NULL,
    jsonb_build_object('request', r.id, 'target', r.target_id));
  out_status := 'cancelled';
END
$fn$;
--> statement-breakpoint

-- 11.6 Reading requests: never the free text, never a contact. A request about an adult community is
-- indistinguishable from a missing one.
CREATE FUNCTION moderation_get_approval(p_token_hash bytea, p_request_id bigint)
RETURNS TABLE (
  out_id bigint, out_permission text, out_target_kind text, out_target_id bigint, out_action text,
  out_reason_code text, out_opened_by bigint, out_opened_at timestamptz, out_expires_at timestamptz,
  out_state text, out_mine boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_permission text;
  d record;
BEGIN
  IF p_token_hash IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT q.permission INTO v_permission FROM moderation_approval_requests q WHERE q.id = p_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval request not found' USING ERRCODE = 'MG019';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, v_permission, 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT q.id, q.permission, q.target_kind, q.target_id, q.action, q.reason_code, q.opened_by, q.opened_at,
           q.expires_at, moderation_approval_effective_state(q.id), q.opened_by = d.out_user_id
      FROM moderation_approval_requests q
     WHERE q.id = p_request_id
       AND (CASE WHEN q.target_kind = 'community'
                 THEN (SELECT c.age_rating FROM communities c WHERE c.id = q.target_id)
                 ELSE (SELECT c.age_rating FROM reports x JOIN communities c ON c.id = x.community_id WHERE x.id = q.target_id) END) = 'general';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval request not found' USING ERRCODE = 'MG019';
  END IF;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_list_approvals(p_token_hash bytea, p_after bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_permission text, out_target_kind text, out_target_id bigint, out_action text,
  out_reason_code text, out_opened_by bigint, out_opened_at timestamptz, out_expires_at timestamptz,
  out_state text, out_mine boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  d record;
  v_held text[] := ARRAY[]::text[];
  v_perm text;
  v_user bigint;
BEGIN
  IF p_token_hash IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  FOREACH v_perm IN ARRAY ARRAY['age.confirm', 'legal_hold.release', 'report.dismiss.grave'] LOOP
    SELECT * INTO d FROM auth_authorize(p_token_hash, v_perm, 'general', 0);
    IF d.out_user_id IS NOT NULL THEN
      v_held := v_held || v_perm;
      v_user := d.out_user_id;
    END IF;
  END LOOP;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT q.id, q.permission, q.target_kind, q.target_id, q.action, q.reason_code, q.opened_by, q.opened_at,
           q.expires_at, moderation_approval_effective_state(q.id), q.opened_by = v_user
      FROM moderation_approval_requests q
     WHERE q.status = 'open' AND q.permission = ANY (v_held) AND q.id > coalesce(p_after, 0)
       AND (CASE WHEN q.target_kind = 'community'
                 THEN (SELECT c.age_rating FROM communities c WHERE c.id = q.target_id)
                 ELSE (SELECT c.age_rating FROM reports x JOIN communities c ON c.id = x.community_id WHERE x.id = q.target_id) END) = 'general'
     ORDER BY q.id
     LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
END
$fn$;
--> statement-breakpoint

-- 11.7 Completing a request by B (5.7: C1 to C9), one function per permission over one body. The
-- request stays open until the event exists; completed is the last write.
CREATE FUNCTION moderation_complete_approval(p_token_hash bytea, p_request_id bigint, p_permission text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  r moderation_approval_requests;
  rep record;
  com record;
  v_from text;
  v_review_ref text;
  v_community bigint;
  v_auth bigint;
  v_user bigint;
BEGIN
  IF p_token_hash IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'approvals need READ COMMITTED' USING ERRCODE = 'MG018';
  END IF;
  -- C1: B (users, sessions, role_assignments), with B's own reauthentication inside the 600 s window.
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL OR d.out_role_assignment_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- C2: the request, blocking: B waits for a cancellation or another completion in flight.
  SELECT * INTO r FROM moderation_approval_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND OR r.permission <> p_permission THEN
    RAISE EXCEPTION 'approval request not found' USING ERRCODE = 'MG019';
  END IF;
  IF r.status <> 'open' OR r.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'the approval request is not open' USING ERRCODE = 'MG020';
  END IF;
  IF d.out_user_id = r.opened_by OR d.out_session_id = r.opened_session_id
     OR d.out_role_assignment_id = r.opened_role_assignment_id THEN
    RAISE EXCEPTION 'the second approval must come from another person' USING ERRCODE = 'MG021';
  END IF;
  -- C3: A still enabled (the SAME assignment, still granting the permission), NOWAIT: never waited for.
  PERFORM 1 FROM users u WHERE u.id = r.opened_by AND u.state = 'active' FOR SHARE NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the first approver is no longer enabled' USING ERRCODE = 'MG022';
  END IF;
  PERFORM 1 FROM role_assignments ra
    WHERE ra.id = r.opened_role_assignment_id AND ra.user_id = r.opened_by
      AND ra.revoked_at IS NULL AND ra.expires_at > clock_timestamp() AND ra.scope = 'general'
      AND EXISTS (SELECT 1 FROM rbac_roles ro JOIN rbac_role_permissions rp ON rp.role = ro.role
                   WHERE ro.role = ra.role AND ro.enabled AND rp.permission = p_permission)
    FOR SHARE OF ra NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the first approver is no longer enabled' USING ERRCODE = 'MG022';
  END IF;
  -- C4: the target, locked per type, then the state recomputed against the binding.
  IF p_permission = 'age.confirm' THEN
    v_from := 'general';
    SELECT c.id, c.status, c.age_rating, c.is_synthetic, c.age_rating_reviewed_at INTO com
      FROM communities c WHERE c.id = r.target_id FOR NO KEY UPDATE;
    IF NOT FOUND OR com.age_rating <> 'general' THEN
      RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
    END IF;
    IF com.age_rating_reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'the age rating is already confirmed' USING ERRCODE = 'MG024';
    END IF;
    IF com.is_synthetic OR com.status NOT IN ('pending', 'suspended') THEN
      RAISE EXCEPTION 'the state of the target changed' USING ERRCODE = 'MG023';
    END IF;
  ELSE
    SELECT x.id, x.community_id, x.reason, x.status, x.legal_hold, x.legal_hold_released_at INTO rep
      FROM reports x WHERE x.id = r.target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
    END IF;
    v_community := rep.community_id;
    SELECT c.id, c.age_rating INTO com FROM communities c WHERE c.id = v_community FOR SHARE;
    IF NOT FOUND OR com.age_rating <> 'general' THEN
      RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
    END IF;
    IF p_permission = 'legal_hold.release' THEN
      IF rep.legal_hold_released_at IS NOT NULL OR NOT rep.legal_hold THEN
        RAISE EXCEPTION 'the report is not in the conditions of a release' USING ERRCODE = 'MG025';
      END IF;
      IF rep.status NOT IN ('actioned', 'dismissed') THEN
        RAISE EXCEPTION 'the state of the target changed' USING ERRCODE = 'MG023';
      END IF;
      v_from := 'held';
      -- New commands: the review and the preservation, read after the community lock (6.3).
      PERFORM moderation_raise_approval_error(moderation_review_problem(r.legal_review_id, r.id, r.target_id, v_community));
      SELECT x.ref INTO v_review_ref FROM legal_review_records x WHERE x.id = r.legal_review_id;
    ELSE
      IF rep.status NOT IN ('open', 'reviewing') OR rep.reason NOT IN ('minors', 'non_consensual_intimate') THEN
        RAISE EXCEPTION 'the state of the target changed' USING ERRCODE = 'MG023';
      END IF;
      v_from := rep.status;
    END IF;
  END IF;
  IF r.binding_hash <> moderation_approval_binding(r.permission, r.target_kind, r.target_id, r.action, v_from,
                                                   r.to_value, r.reason_code, v_review_ref) THEN
    RAISE EXCEPTION 'the state of the target changed' USING ERRCODE = 'MG023';
  END IF;
  -- C5: the authorization of B, born of the open request.
  v_auth := moderation_open_decision_authorization(
    p_token_hash, p_permission, r.target_kind, r.target_id, r.action, r.payload_hash, r.id);
  v_user := d.out_user_id;
  -- C6, C7 (and C8): the real change, the event, the single use of the review.
  IF p_permission = 'age.confirm' THEN
    UPDATE communities SET age_rating_reviewed_at = clock_timestamp()
     WHERE id = r.target_id AND age_rating_reviewed_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the age rating is already confirmed' USING ERRCODE = 'MG024';
    END IF;
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (r.target_id, 'confirm_age_rating', 'general', 'general', NULL, 'human');
  ELSIF p_permission = 'legal_hold.release' THEN
    UPDATE reports SET legal_hold = false WHERE id = r.target_id AND legal_hold;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the report is not in the conditions of a release' USING ERRCODE = 'MG025';
    END IF;
    INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (v_community, r.target_id, 'legal_hold_release', 'held', 'released', r.reason_code, 'human');
    UPDATE legal_review_records SET used_authorization_id = v_auth WHERE id = r.legal_review_id AND used_authorization_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the legal review is missing or insufficient' USING ERRCODE = 'MG028';
    END IF;
  ELSE
    UPDATE reports SET status = 'dismissed', resolved_at = clock_timestamp(), resolution_note = NULL, reviewed_by = v_user
     WHERE id = r.target_id AND status = v_from;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the state of the target changed' USING ERRCODE = 'MG023';
    END IF;
    INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (v_community, r.target_id, 'report_grave_dismiss_2p', v_from, 'dismissed', r.reason_code, 'human');
  END IF;
  -- C9: the LAST write.
  UPDATE moderation_approval_requests
     SET status = 'completed', completed_authorization_id = v_auth, completed_at = clock_timestamp()
   WHERE id = r.id AND status = 'open';
  RETURN 'completed';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_confirm_age_rating(p_token_hash bytea, p_request_id bigint, OUT out_status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  out_status := moderation_complete_approval(p_token_hash, p_request_id, 'age.confirm');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_release_legal_hold(p_token_hash bytea, p_request_id bigint, OUT out_status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  out_status := moderation_complete_approval(p_token_hash, p_request_id, 'legal_hold.release');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_dismiss_grave_report(p_token_hash bytea, p_request_id bigint, OUT out_status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  out_status := moderation_complete_approval(p_token_hash, p_request_id, 'report.dismiss.grave');
END
$fn$;
--> statement-breakpoint

-- 11.8 Serious reports (report.resolve.grave, one person): the queue, the detail and the resolution.
-- The free text is untrusted: never in the queue, at most 300 characters in the detail, stripped of
-- control and bidirectional characters. The contact is never readable. Dismissing a minors /
-- non_consensual_intimate report is refused here (MG027): its only path is report.dismiss.grave.
CREATE FUNCTION moderation_list_grave_reports(p_token_hash bytea, p_after bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_reason text, out_status text, out_created_at timestamptz,
  out_community_id bigint, out_community_slug text, out_community_title text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  d record;
BEGIN
  IF p_token_hash IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'report.resolve.grave', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.id, r.reason, r.status, r.created_at, c.id, c.slug, c.title
      FROM reports r JOIN communities c ON c.id = r.community_id
     WHERE r.status IN ('open', 'reviewing') AND report_is_grave(r.reason, r.legal_hold)
       AND c.age_rating = 'general' AND r.id > coalesce(p_after, 0)
     ORDER BY r.id
     LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_get_grave_report(p_token_hash bytea, p_id bigint)
RETURNS TABLE (
  out_id bigint, out_reason text, out_status text, out_created_at timestamptz,
  out_community_id bigint, out_community_slug text, out_community_title text,
  out_details text, out_details_truncated boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  d record;
BEGIN
  IF p_token_hash IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'report.resolve.grave', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.id, r.reason, r.status, r.created_at, c.id, c.slug, c.title,
           left(regexp_replace(coalesce(r.details, ''), '[[:cntrl:]\u200B-\u200F\u202A-\u202E\u2066-\u2069]', ' ', 'g'), 300),
           char_length(coalesce(r.details, '')) > 300
      FROM reports r JOIN communities c ON c.id = r.community_id
     WHERE r.id = p_id AND r.status IN ('open', 'reviewing') AND report_is_grave(r.reason, r.legal_hold)
       AND c.age_rating = 'general';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
  END IF;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_resolve_grave_report(
  p_token_hash bytea, p_report_id bigint, p_outcome text, p_reason_code text, p_note text, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  rep record;
  v_age text;
  v_action text;
  v_auth bigint;
  v_user bigint;
BEGIN
  IF p_token_hash IS NULL OR p_report_id IS NULL OR p_outcome IS NULL OR p_reason_code IS NULL
     OR p_outcome NOT IN ('actioned', 'dismissed')
     OR (p_outcome = 'actioned' AND p_reason_code NOT IN ('confirmed', 'referred', 'removed'))
     OR (p_outcome = 'dismissed' AND p_reason_code NOT IN ('no_violation', 'duplicate', 'unverifiable', 'already_resolved'))
     OR (p_note IS NOT NULL AND char_length(p_note) > 500) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, 'report.resolve.grave', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.community_id, r.reason, r.status, r.legal_hold INTO rep FROM reports r WHERE r.id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
  END IF;
  IF rep.status NOT IN ('open', 'reviewing') THEN
    RAISE EXCEPTION 'report already decided' USING ERRCODE = 'MG002';
  END IF;
  IF NOT report_is_grave(rep.reason, rep.legal_hold) THEN
    RAISE EXCEPTION 'only serious reports are decided by this operation' USING ERRCODE = 'MG025';
  END IF;
  SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = rep.community_id FOR SHARE;
  IF v_age IS DISTINCT FROM 'general' THEN
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
  END IF;
  IF p_outcome = 'dismissed' AND rep.reason IN ('minors', 'non_consensual_intimate') THEN
    RAISE EXCEPTION 'this dismissal needs the second approval of report.dismiss.grave' USING ERRCODE = 'MG027';
  END IF;
  v_action := CASE p_outcome WHEN 'actioned' THEN 'report_grave_action' ELSE 'report_grave_dismiss' END;
  v_auth := moderation_open_decision_authorization(
    p_token_hash, 'report.resolve.grave', 'report', p_report_id, v_action,
    moderation_event_payload_hash(rep.status, p_outcome, p_reason_code), NULL);
  SELECT a.user_id INTO v_user FROM moderation_authorizations a WHERE a.id = v_auth;
  -- status, resolved_at, note and reviewer in ONE statement: a decided report is immutable. The hold is
  -- never touched: a resolution does not release it (D29).
  UPDATE reports SET status = p_outcome, resolved_at = clock_timestamp(), resolution_note = p_note, reviewed_by = v_user
   WHERE id = p_report_id;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (rep.community_id, p_report_id, v_action, rep.status, p_outcome, p_reason_code, 'human');
  out_status := p_outcome;
END
$fn$;
--> statement-breakpoint

-- 11.9 Reading the audit trail again, with the second actor (a pseudonym, like the actor).
DROP FUNCTION moderation_audit_events(bytea, bigint, integer);
--> statement-breakpoint
CREATE FUNCTION moderation_audit_events(p_token_hash bytea, p_after_id bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_created_at timestamptz, out_action text, out_community_id bigint,
  out_submission_id bigint, out_report_id bigint, out_from_value text, out_to_value text,
  out_reason_code text, out_actor_kind text, out_actor_id bigint, out_actor_role text,
  out_permission text, out_second_actor_id bigint, out_chain_seq bigint, out_chain_version smallint,
  out_prev_hash bytea, out_row_hash bytea)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  d record;
  r record;
  n integer := 0;
BEGIN
  IF p_token_hash IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize_detail(p_token_hash, 'audit.read', 'global', 0);
  IF d.out_user_id IS NULL OR d.out_session_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  FOR r IN
    SELECT e.id, e.created_at, e.action, e.community_id, e.submission_id, e.report_id, e.from_value,
           e.to_value, e.reason_code, e.actor_kind, e.actor_id, e.actor_role, e.permission, e.second_actor_id,
           e.chain_seq, e.chain_version, e.prev_hash, e.row_hash
      FROM moderation_events e
      LEFT JOIN communities c ON c.id = e.community_id
     WHERE e.id > coalesce(p_after_id, 0) AND (c.id IS NULL OR c.age_rating = 'general')
     ORDER BY e.id
     LIMIT greatest(1, least(coalesce(p_limit, 100), 200))
  LOOP
    out_id := r.id; out_created_at := r.created_at; out_action := r.action;
    out_community_id := r.community_id; out_submission_id := r.submission_id; out_report_id := r.report_id;
    out_from_value := r.from_value; out_to_value := r.to_value; out_reason_code := r.reason_code;
    out_actor_kind := r.actor_kind; out_actor_id := r.actor_id; out_actor_role := r.actor_role;
    out_permission := r.permission; out_second_actor_id := r.second_actor_id;
    out_chain_seq := r.chain_seq; out_chain_version := r.chain_version;
    out_prev_hash := r.prev_hash; out_row_hash := r.row_hash;
    n := n + 1;
    RETURN NEXT;
  END LOOP;
  PERFORM auth_record_event('audit_read', d.out_user_id, d.out_session_id, NULL, jsonb_build_object('rows', n));
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  moderation_open_decision_authorization(bytea, text, text, bigint, text, bytea, bigint),
  moderation_opener_enabled(bigint, bigint, text),
  moderation_review_problem(bigint, bigint, bigint, bigint),
  moderation_raise_approval_error(text),
  moderation_approval_effective_state(bigint),
  moderation_complete_approval(bytea, bigint, text),
  moderation_open_approval(bytea, text, bigint, text, text),
  moderation_cancel_approval(bytea, bigint),
  moderation_get_approval(bytea, bigint),
  moderation_list_approvals(bytea, bigint, integer),
  moderation_confirm_age_rating(bytea, bigint),
  moderation_release_legal_hold(bytea, bigint),
  moderation_dismiss_grave_report(bytea, bigint),
  moderation_list_grave_reports(bytea, bigint, integer),
  moderation_get_grave_report(bytea, bigint),
  moderation_resolve_grave_report(bytea, bigint, text, text, text),
  moderation_audit_events(bytea, bigint, integer)
FROM PUBLIC;
--> statement-breakpoint
-- The eleven operations (not the internal helpers) are executable by the admin login only.
GRANT EXECUTE ON FUNCTION
  moderation_open_approval(bytea, text, bigint, text, text),
  moderation_cancel_approval(bytea, bigint),
  moderation_get_approval(bytea, bigint),
  moderation_list_approvals(bytea, bigint, integer),
  moderation_confirm_age_rating(bytea, bigint),
  moderation_release_legal_hold(bytea, bigint),
  moderation_dismiss_grave_report(bytea, bigint),
  moderation_list_grave_reports(bytea, bigint, integer),
  moderation_get_grave_report(bytea, bigint),
  moderation_resolve_grave_report(bytea, bigint, text, text, text),
  moderation_audit_events(bytea, bigint, integer)
TO megagrupos_app_admin;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
--> statement-breakpoint

-- 12. Enable exactly the four permissions whose operations ship in this migration (D31). No operator
-- and no assignment is created here: with no two real trust_safety people the feature stays inert.
UPDATE rbac_permissions SET status = 'enabled'
 WHERE permission IN ('age.confirm', 'legal_hold.release', 'report.resolve.grave', 'report.dismiss.grave')
   AND status = 'reserved';
