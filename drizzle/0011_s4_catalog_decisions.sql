-- S4, phase 0011 (docs/STAGE-5-S4-0011-PROPOSAL.md, revision 3, approved; D18 to D25).
-- The human decisions on the general catalog and on general reports, plus verifications:
--   community.publish (new), community.suspend, community.restore, community.archive,
--   report.resolve, verification.record become 'enabled' here, and nowhere else.
-- Also: chain version 3 (report_id), report events bound to the real report transition, the
-- publish prerequisites with the report race protocol, the real grants of the commit-time machinery,
-- and the S1 skeletons (moderation_resolve_report, moderation_change_community_status,
-- moderation_record_verification with a text session token) are removed.
-- Never applied to a persistent database by this stage. No route, no Server Action, no real user.

-- 0. Preflight: phase 0010 must be there and no authorization may be open.
DO $preflight$
BEGIN
  IF to_regclass('public.submission_change_pending') IS NULL OR to_regclass('public.moderation_authorizations') IS NULL THEN
    RAISE EXCEPTION 'migration 0010 is required' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM moderation_authorizations WHERE NOT consumed) THEN
    RAISE EXCEPTION 'an authorization is open; run this migration with no human operation in flight' USING ERRCODE = '55000';
  END IF;
END
$preflight$;
--> statement-breakpoint

-- 1. Report events live in the same chained history, kept apart from community transitions.
ALTER TABLE moderation_events ADD COLUMN report_id bigint;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_report_fk FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX moderation_events_report_idx ON moderation_events (report_id) WHERE report_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_targets;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_action_valid;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_submission_v2;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_action_valid CHECK (action IN (
    'approve', 'reject', 'suspend', 'restore', 'archive', 'confirm_age_rating', 'reclassify_age',
    'move_category', 'change_slug', 'submission_approve', 'submission_reject',
    'report_action', 'report_dismiss')),
  -- A submission decision names its submission; a report decision names its report AND the
  -- community that was reported (information, checked against the report row); every other action
  -- keeps the old rule: one community or one category, never a submission nor a report.
  ADD CONSTRAINT moderation_events_targets CHECK (
    CASE
      WHEN action IN ('submission_approve', 'submission_reject') THEN
        submission_id IS NOT NULL AND report_id IS NULL AND category_id IS NULL AND actor_kind = 'human'
        AND (CASE action WHEN 'submission_approve' THEN community_id IS NOT NULL ELSE community_id IS NULL END)
      WHEN action IN ('report_action', 'report_dismiss') THEN
        report_id IS NOT NULL AND community_id IS NOT NULL AND submission_id IS NULL AND category_id IS NULL
        AND actor_kind = 'human'
      ELSE submission_id IS NULL AND report_id IS NULL AND num_nonnulls(community_id, category_id) = 1
    END),
  ADD CONSTRAINT moderation_events_submission_v2 CHECK (submission_id IS NULL OR chain_version IS NULL OR chain_version >= 2),
  ADD CONSTRAINT moderation_events_report_v3 CHECK (report_id IS NULL OR chain_version IS NULL OR chain_version = 3);
--> statement-breakpoint
ALTER TABLE moderation_authorizations DROP CONSTRAINT moderation_authorizations_target;
--> statement-breakpoint
ALTER TABLE moderation_authorizations
  ADD CONSTRAINT moderation_authorizations_target CHECK (
    (target_kind = 'community' AND action NOT IN ('submission_approve', 'submission_reject', 'report_action', 'report_dismiss'))
    OR (target_kind = 'submission' AND action IN ('submission_approve', 'submission_reject'))
    OR (target_kind = 'report' AND action IN ('report_action', 'report_dismiss')));
--> statement-breakpoint

-- 2. Chain version 3: the canonical bytes gain report_id at the END of the version 2 bytes. Versions 1
-- and 2 stay as they were. The head remembers the first position that must be version 3.
ALTER TABLE moderation_chain_head ADD COLUMN v3_from bigint;
--> statement-breakpoint
ALTER TABLE moderation_chain_head DISABLE TRIGGER moderation_chain_head_guard;
--> statement-breakpoint
ALTER TABLE moderation_chain_head DISABLE TRIGGER moderation_chain_head_settle;
--> statement-breakpoint
UPDATE moderation_chain_head SET v3_from = length + 1;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ENABLE TRIGGER moderation_chain_head_guard;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ENABLE TRIGGER moderation_chain_head_settle;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ALTER COLUMN v3_from SET NOT NULL;
--> statement-breakpoint
ALTER TABLE moderation_chain_head
  ADD CONSTRAINT moderation_chain_head_v3_from_valid CHECK (v3_from >= v2_from);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION moderation_chain_head_guard() RETURNS trigger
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
       OR NEW.epoch <> OLD.epoch OR NEW.legacy_event_id <> OLD.legacy_event_id
       OR NEW.v2_from <> OLD.v2_from OR NEW.v3_from <> OLD.v3_from THEN
      RAISE EXCEPTION 'the chain head only moves from length n to n + 1' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the chain head is never deleted or truncated' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_event_canonical_v3(
  p_version smallint, p_seq bigint, p_id bigint, p_community_id bigint, p_category_id bigint,
  p_action text, p_from text, p_to text, p_reason text, p_kind text, p_actor bigint, p_role text,
  p_permission text, p_second bigint, p_authorization bigint, p_created timestamptz, p_submission_id bigint,
  p_report_id bigint
) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT moderation_event_canonical_v2(
           p_version, p_seq, p_id, p_community_id, p_category_id, p_action, p_from, p_to, p_reason,
           p_kind, p_actor, p_role, p_permission, p_second, p_authorization, p_created, p_submission_id)
         || moderation_chain_field(2::smallint, p_report_id::text)
$fn$;
--> statement-breakpoint
-- The z2 trigger writes version 3 from now on. Everything else is the 0010 body.
CREATE OR REPLACE FUNCTION moderation_events_chain() RETURNS trigger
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
  -- The community change of a community event must already have been matched by consume_change.
  -- Submission and report events never carry one and never cover one (their actions are not in this list).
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
  IF NEW.authorization_id IS NOT NULL THEN
    SELECT valid_until INTO v_valid FROM moderation_authorizations WHERE id = NEW.authorization_id;
    IF v_valid IS NULL OR clock_timestamp() > v_valid THEN
      RAISE EXCEPTION 'the authorization expired' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorization_valid';
    END IF;
  END IF;
  NEW.chain_seq := h.length + 1;
  NEW.chain_version := 3;
  NEW.prev_hash := h.last_hash;
  NEW.row_hash := sha256(NEW.prev_hash || moderation_event_canonical_v3(
    NEW.chain_version, NEW.chain_seq, NEW.id, NEW.community_id, NEW.category_id, NEW.action,
    NEW.from_value, NEW.to_value, NEW.reason_code, NEW.actor_kind, NEW.actor_id, NEW.actor_role,
    NEW.permission, NEW.second_actor_id, NEW.authorization_id, NEW.created_at, NEW.submission_id,
    NEW.report_id));
  UPDATE moderation_chain_head SET length = NEW.chain_seq, last_hash = NEW.row_hash, updated_at = clock_timestamp() WHERE id = 1;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint

-- 3. Actions and permissions. Community approve (pending -> published) is authorized by the NEW
-- community.publish (D19); community reject has NO human path (D22). Report decisions are authorized
-- by report.resolve. Serious reports (report.resolve.grave) have no function in this phase (D20).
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
    WHEN 'record_verification' THEN 'verification.record'
    ELSE NULL
  END
$fn$;
--> statement-breakpoint
-- A report is "serious" by reason or by hold (the database assigns the hold from the reason).
CREATE FUNCTION report_is_grave(p_reason text, p_legal_hold boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT coalesce(p_legal_hold, true) OR coalesce(p_reason, 'illegal') IN ('illegal', 'minors', 'non_consensual_intimate')
$fn$;
--> statement-breakpoint

-- 3.5 Binding a report decision to its real transition (same design as submission_change_pending).
CREATE TABLE report_change_pending (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id bigint NOT NULL REFERENCES reports (id) ON DELETE RESTRICT,
  from_value text NOT NULL,
  to_value text NOT NULL,
  txid bigint NOT NULL,
  matched boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT report_change_pending_one_per_report UNIQUE (report_id)
);
--> statement-breakpoint
CREATE FUNCTION report_change_pending_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'report_change_pending is maintained by triggers only'
      USING ERRCODE = '23514', CONSTRAINT = 'report_change_pending_trigger_only';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.matched := false;
    NEW.txid := txid_current();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.matched OR NOT NEW.matched
       OR (to_jsonb(NEW) - 'matched') IS DISTINCT FROM (to_jsonb(OLD) - 'matched') THEN
      RAISE EXCEPTION 'a pending change can only be marked as matched'
        USING ERRCODE = '23514', CONSTRAINT = 'report_change_pending_trigger_only';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a pending change cannot be removed'
    USING ERRCODE = '23514', CONSTRAINT = 'report_change_pending_trigger_only';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER report_change_pending_guard BEFORE INSERT OR UPDATE OR DELETE ON report_change_pending
  FOR EACH ROW EXECUTE FUNCTION report_change_pending_guard();
--> statement-breakpoint
CREATE TRIGGER report_change_pending_no_truncate BEFORE TRUNCATE ON report_change_pending
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE FUNCTION reports_track_decision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF current_user = 'megagrupos_definer' THEN
    INSERT INTO report_change_pending (report_id, from_value, to_value)
      VALUES (NEW.id, OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
-- Fires after the S1/0009 guards of reports by name order.
CREATE TRIGGER reports_zz_track_decision BEFORE UPDATE OF status ON reports
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION reports_track_decision();
--> statement-breakpoint
CREATE FUNCTION report_change_pending_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  row_matched boolean;
BEGIN
  SELECT matched INTO row_matched FROM report_change_pending WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT row_matched THEN
    RAISE EXCEPTION 'report % changed status without a moderation event', NEW.report_id
      USING ERRCODE = '23514', CONSTRAINT = 'reports_change_has_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER report_change_pending_settle
  AFTER INSERT ON report_change_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION report_change_pending_settle();
--> statement-breakpoint
ALTER FUNCTION report_change_pending_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint

-- 3.6 The publish prerequisites checked AT COMMIT (defence in depth; the locks of the functions are
-- the protocol, see 8.1 of the proposal). Fires only for a status that becomes 'published' in a
-- transaction that consumed a community.publish / community.restore authorization of THAT community.
CREATE FUNCTION communities_publish_prerequisites() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_code text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM moderation_authorizations a
     WHERE a.txid = txid_current() AND a.consumed AND a.target_kind = 'community'
       AND a.target_id = NEW.id AND a.action IN ('approve', 'restore')
  ) THEN
    RETURN NULL;
  END IF;
  v_code := moderation_publish_check(NEW.id);
  IF v_code IS NOT NULL THEN
    RAISE EXCEPTION 'community % no longer meets the publish prerequisites (%)', NEW.id, v_code
      USING ERRCODE = '23514', CONSTRAINT = 'communities_publish_prerequisites';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER communities_publish_prerequisites
  AFTER UPDATE OF status ON communities
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'published' AND OLD.status IS DISTINCT FROM 'published')
  EXECUTE FUNCTION communities_publish_prerequisites();
--> statement-breakpoint
ALTER FUNCTION communities_publish_prerequisites() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint

-- 3.7 consume_authorization: three target kinds. Community events keep exactly the 0010 behaviour
-- (and never carry a report); submission events as in 0010; report events must agree with the report
-- row the same transaction changed.
CREATE OR REPLACE FUNCTION moderation_events_consume_authorization() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  a moderation_authorizations;
  v_kind text;
  v_target bigint;
  s_community bigint;
  p record;
BEGIN
  IF NEW.actor_kind = 'structural' THEN
    -- Definer functions are the human paths: they can never write a structural event.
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
  IF NEW.action IN ('submission_approve', 'submission_reject') THEN
    IF NEW.submission_id IS NULL OR NEW.report_id IS NOT NULL THEN
      RAISE EXCEPTION 'a submission decision names its submission' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
    END IF;
    v_kind := 'submission';
    v_target := NEW.submission_id;
  ELSIF NEW.action IN ('report_action', 'report_dismiss') THEN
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
     OR NEW.second_actor_id IS DISTINCT FROM a.second_actor_id THEN
    RAISE EXCEPTION 'the event names an author different from its authorization'
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_authorship_matches';
  END IF;
  IF v_kind = 'submission' THEN
    -- The decision must be exactly the transition THIS transaction made to the submission (recorded
    -- by submissions_track_decision when a moderation function changed its status), consumed once.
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
    -- Same for a report: exactly the status change this transaction made, consumed once, naming the
    -- community the report row really belongs to.
    SELECT * INTO p FROM report_change_pending
     WHERE report_id = NEW.report_id AND NOT matched AND txid = txid_current()
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'there is no unrecorded status change of report % in this transaction (the event must come after the change, once)', NEW.report_id
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_report_change';
    END IF;
    SELECT r.community_id INTO s_community FROM reports r WHERE r.id = NEW.report_id;
    IF p.from_value NOT IN ('open', 'reviewing') OR NEW.from_value IS DISTINCT FROM p.from_value
       OR NEW.to_value IS DISTINCT FROM p.to_value OR NEW.reason_code IS NOT NULL
       OR s_community IS DISTINCT FROM NEW.community_id
       OR (NEW.action = 'report_action' AND p.to_value <> 'actioned')
       OR (NEW.action = 'report_dismiss' AND p.to_value <> 'dismissed') THEN
      RAISE EXCEPTION 'the event does not match the change of its report'
        USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_report';
    END IF;
    UPDATE report_change_pending SET matched = true WHERE id = p.id;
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

-- 4. Functions owned by megagrupos_definer.
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION communities_publish_prerequisites() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION report_change_pending_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
SET ROLE megagrupos_definer;
--> statement-breakpoint
-- The S1 skeletons (text session token, no authorization) are replaced by the real operations.
DROP FUNCTION moderation_resolve_report(text, bigint, text, text, boolean);
--> statement-breakpoint
DROP FUNCTION moderation_change_community_status(text, bigint, text, text);
--> statement-breakpoint
DROP FUNCTION moderation_record_verification(text, bigint, text, text, text);
--> statement-breakpoint
-- The audit read gains the report column (the OUT list changes, so the function is replaced).
DROP FUNCTION moderation_audit_events(bytea, bigint, integer);
--> statement-breakpoint

-- 4.1 moderation_open_authorization, now for the three target kinds. Same rules as 0009/0010; the
-- scope is derived from the true resource (a report: from its community), never from a parameter.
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
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.moderation OR perm.read_only OR perm.global_ok THEN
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
    -- A report: still open or under review, NOT serious, and its community is general.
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

-- 4.2 The prerequisites of publishing, ONE function for the moderation functions and for the commit
-- check. VOLATILE on purpose: every statement takes a fresh snapshot (READ COMMITTED), so what other
-- transactions committed while we waited for a lock is seen. Returns the typed error code, or NULL.
CREATE FUNCTION moderation_publish_check(p_id bigint) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  c record;
  n integer;
  prim integer;
  bad integer;
BEGIN
  SELECT x.age_rating, x.is_synthetic, x.age_rating_reviewed_at, x.verification_status
    INTO c FROM communities x WHERE x.id = p_id;
  IF NOT FOUND THEN RETURN 'MG001'; END IF;
  IF c.age_rating <> 'general' THEN RETURN 'MG003'; END IF;
  IF c.is_synthetic THEN RETURN 'MG011'; END IF;
  -- D24: only age.confirm (two people, phase 0012) fills this; no function of this phase does.
  IF c.age_rating_reviewed_at IS NULL THEN RETURN 'MG014'; END IF;
  SELECT count(*), count(*) FILTER (WHERE cc.is_primary),
         count(*) FILTER (WHERE cc.age_rating <> 'general' OR cat.id IS NULL OR cat.age_scope <> 'general')
    INTO n, prim, bad
    FROM community_categories cc LEFT JOIN categories cat ON cat.id = cc.category_id
   WHERE cc.community_id = p_id;
  IF n < 1 OR prim <> 1 OR bad > 0 THEN RETURN 'MG010'; END IF;
  -- D25: unknown and active are accepted; invalid is not.
  IF c.verification_status = 'invalid' THEN RETURN 'MG015'; END IF;
  IF EXISTS (
    SELECT 1 FROM reports r
     WHERE r.community_id = p_id AND r.status IN ('open', 'reviewing') AND report_is_grave(r.reason, r.legal_hold)
  ) THEN RETURN 'MG017'; END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_raise_publish_error(p_code text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF p_code IS NULL THEN RETURN; END IF;
  RAISE EXCEPTION '%', CASE p_code
    WHEN 'MG001' THEN 'community not found'
    WHEN 'MG003' THEN 'adult content is not supported'
    WHEN 'MG010' THEN 'the community has no valid categories (one primary, all general)'
    WHEN 'MG011' THEN 'a synthetic community is never published'
    WHEN 'MG014' THEN 'the age rating has not been confirmed'
    WHEN 'MG015' THEN 'the verification of the link is invalid'
    WHEN 'MG017' THEN 'a serious report is open about this community'
    ELSE 'publication refused' END
    USING ERRCODE = p_code;
END
$fn$;
--> statement-breakpoint
-- The common tail of the four status changes: authorization, the status change itself and the event.
-- Called only by the functions below, after they hold their locks and checked their prerequisites.
CREATE FUNCTION moderation_apply_status(
  p_token_hash bytea, p_community_id bigint, p_action text, p_permission text,
  p_from text, p_to text, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_auth bigint;
BEGIN
  v_auth := moderation_open_authorization(
    p_token_hash, p_permission, 'community', p_community_id, p_action,
    moderation_event_payload_hash(p_from, p_to, p_reason));
  IF p_to = 'published' THEN
    -- published_at is set once, at the first publication; a restoration keeps it.
    UPDATE communities SET status = 'published', published_at = coalesce(published_at, clock_timestamp())
     WHERE id = p_community_id AND status = p_from;
  ELSE
    UPDATE communities SET status = p_to WHERE id = p_community_id AND status = p_from;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the transition is not allowed' USING ERRCODE = 'MG012';
  END IF;
  INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (p_community_id, p_action, p_from, p_to, p_reason, 'human');
END
$fn$;
--> statement-breakpoint

-- 4.3 Publishing (pending -> published) and restoring (suspended -> published, D21). Lock protocol
-- (docs 8.1 and 9): authorization rows, then the categories FOR SHARE in id order, then the community
-- FOR UPDATE as its OWN statement (it conflicts with the KEY SHARE every INSERT into reports takes
-- through its foreign key, so a report being inserted is waited for and one inserted later waits for
-- us); only then are the prerequisites read, in fresh statements. READ COMMITTED is required.
CREATE FUNCTION moderation_publish_community(p_token_hash bytea, p_community_id bigint, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  out_status := moderation_publish_or_restore(p_token_hash, p_community_id, 'pending', 'approve', 'community.publish');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_restore_community(p_token_hash bytea, p_community_id bigint, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  out_status := moderation_publish_or_restore(p_token_hash, p_community_id, 'suspended', 'restore', 'community.restore');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_publish_or_restore(
  p_token_hash bytea, p_community_id bigint, p_from text, p_action text, p_permission text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  v_ids bigint[];
  v_ids_again bigint[];
  com record;
BEGIN
  IF p_token_hash IS NULL OR p_community_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- A snapshot taken before the lock would not see a report committed while we waited.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'publishing needs READ COMMITTED' USING ERRCODE = 'MG018';
  END IF;
  -- 1 users, sessions, role_assignments (inside auth_authorize_detail).
  SELECT * INTO d FROM auth_authorize(p_token_hash, p_permission, 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- 2 categories FOR SHARE, in id order. Their ids are only known by reading the community's links,
  -- so read them unlocked, lock, and re-read after the community lock: if the set changed, abort.
  v_ids := ARRAY(SELECT cc.category_id FROM community_categories cc WHERE cc.community_id = p_community_id ORDER BY cc.category_id);
  PERFORM 1 FROM categories c WHERE c.id = ANY (v_ids) ORDER BY c.id FOR SHARE;
  -- 3 the community, FOR UPDATE, on its own.
  SELECT x.id, x.status, x.age_rating INTO com FROM communities x WHERE x.id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
  END IF;
  v_ids_again := ARRAY(SELECT cc.category_id FROM community_categories cc WHERE cc.community_id = p_community_id ORDER BY cc.category_id);
  IF v_ids_again IS DISTINCT FROM v_ids THEN
    RAISE EXCEPTION 'the categories of the community changed; repeat the operation' USING ERRCODE = 'MG016';
  END IF;
  IF com.age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  IF com.status <> p_from THEN
    RAISE EXCEPTION 'the transition is not allowed' USING ERRCODE = 'MG012';
  END IF;
  PERFORM moderation_raise_publish_error(moderation_publish_check(p_community_id));
  PERFORM moderation_apply_status(p_token_hash, p_community_id, p_action, p_permission, p_from, 'published', NULL);
  RETURN 'published';
END
$fn$;
--> statement-breakpoint

-- 4.4 Suspending (published -> suspended) and archiving (published or suspended -> archived). These
-- touch ONLY the community: no report, no evidence, no hold, no contact (D20). FOR NO KEY UPDATE keeps
-- the foreign-key lock of report intake free.
CREATE FUNCTION moderation_suspend_community(p_token_hash bytea, p_community_id bigint, p_reason text, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  com record;
BEGIN
  IF p_token_hash IS NULL OR p_community_id IS NULL OR p_reason IS NULL
     OR p_reason NOT IN ('policy_violation', 'adult_content', 'illegal_content', 'spam', 'invalid_link', 'inactive', 'owner_request', 'other') THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'community.suspend', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT x.id, x.status, x.age_rating INTO com FROM communities x WHERE x.id = p_community_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
  END IF;
  IF com.age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  IF com.status <> 'published' THEN
    RAISE EXCEPTION 'the transition is not allowed' USING ERRCODE = 'MG012';
  END IF;
  PERFORM moderation_apply_status(p_token_hash, p_community_id, 'suspend', 'community.suspend', 'published', 'suspended', p_reason);
  out_status := 'suspended';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_archive_community(p_token_hash bytea, p_community_id bigint, p_reason text, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  com record;
BEGIN
  IF p_token_hash IS NULL OR p_community_id IS NULL OR p_reason IS NULL
     OR p_reason NOT IN ('inactive', 'owner_request', 'policy_violation', 'other') THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'community.archive', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT x.id, x.status, x.age_rating INTO com FROM communities x WHERE x.id = p_community_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
  END IF;
  IF com.age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  IF com.status NOT IN ('published', 'suspended') THEN
    RAISE EXCEPTION 'the transition is not allowed' USING ERRCODE = 'MG012';
  END IF;
  PERFORM moderation_apply_status(p_token_hash, p_community_id, 'archive', 'community.archive', com.status, 'archived', p_reason);
  out_status := 'archived';
END
$fn$;
--> statement-breakpoint

-- 4.5 Recording a verification (verification.record). The community row is locked FIRST and the
-- clock is read AFTER the lock, so lock order is time order: verifications of one community are
-- serialised and checked_at grows with the commit order. Humans record only 'manual' verifications.
CREATE FUNCTION moderation_record_verification(
  p_token_hash bytea, p_community_id bigint, p_outcome text, p_evidence text, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  com record;
  v_at timestamptz;
  v_auth bigint;
BEGIN
  IF p_token_hash IS NULL OR p_community_id IS NULL OR p_outcome IS NULL
     OR p_outcome NOT IN ('active', 'invalid', 'unknown')
     OR (p_evidence IS NOT NULL AND char_length(p_evidence) > 280) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'verification.record', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT x.id, x.status, x.age_rating, x.is_synthetic INTO com FROM communities x WHERE x.id = p_community_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'community not found' USING ERRCODE = 'MG001';
  END IF;
  IF com.age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  IF com.status NOT IN ('pending', 'published', 'suspended') OR com.is_synthetic THEN
    RAISE EXCEPTION 'the transition is not allowed' USING ERRCODE = 'MG012';
  END IF;
  v_at := clock_timestamp();
  v_auth := moderation_open_authorization(
    p_token_hash, 'verification.record', 'community', p_community_id, 'record_verification',
    verification_payload_hash(p_outcome, 'manual', p_evidence, v_at));
  INSERT INTO verification_logs (community_id, outcome, method, evidence_summary, checked_at, actor_kind)
    VALUES (p_community_id, p_outcome, 'manual', p_evidence, v_at, 'human');
  out_status := p_outcome;
END
$fn$;
--> statement-breakpoint

-- 4.6 Reports (report.resolve): the queue and the detail of GENERAL reports only. details is free
-- text from a third party (possibly personal, never trusted): the queue never returns it, the detail
-- returns at most 300 characters, stripped of control and bidirectional characters. The definer has
-- NO privilege on reports.reporter_contact at all.
CREATE FUNCTION moderation_list_reports(p_token_hash bytea, p_after bigint, p_limit integer)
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
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'report.resolve', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.id, r.reason, r.status, r.created_at, c.id, c.slug, c.title
      FROM reports r JOIN communities c ON c.id = r.community_id
     WHERE r.status IN ('open', 'reviewing') AND NOT report_is_grave(r.reason, r.legal_hold)
       AND c.age_rating = 'general' AND r.id > coalesce(p_after, 0)
     ORDER BY r.id
     LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_get_report(p_token_hash bytea, p_id bigint)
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
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'report.resolve', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.id, r.reason, r.status, r.created_at, c.id, c.slug, c.title,
           left(regexp_replace(coalesce(r.details, ''), '[[:cntrl:]\u200B-\u200F\u202A-\u202E\u2066-\u2069]', ' ', 'g'), 300),
           char_length(coalesce(r.details, '')) > 300
      FROM reports r JOIN communities c ON c.id = r.community_id
     WHERE r.id = p_id AND r.status IN ('open', 'reviewing') AND NOT report_is_grave(r.reason, r.legal_hold)
       AND c.age_rating = 'general';
  IF NOT FOUND THEN
    -- Not found, already decided, serious and adult are indistinguishable on purpose.
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
  END IF;
END
$fn$;
--> statement-breakpoint
-- Resolving: ONE decision about the report. It never suspends anything (that is another operation
-- with its own permission) and never touches a serious report (D20).
CREATE FUNCTION moderation_resolve_report(
  p_token_hash bytea, p_report_id bigint, p_outcome text, p_note text, OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  rep record;
  v_age text;
  v_auth bigint;
  v_user bigint;
BEGIN
  IF p_token_hash IS NULL OR p_report_id IS NULL OR p_outcome IS NULL
     OR p_outcome NOT IN ('actioned', 'dismissed')
     OR (p_note IS NOT NULL AND char_length(p_note) > 500) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'report.resolve', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  -- reports before communities (documented order).
  SELECT r.id, r.community_id, r.reason, r.status, r.legal_hold INTO rep FROM reports r WHERE r.id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report not found' USING ERRCODE = 'MG001';
  END IF;
  IF rep.status NOT IN ('open', 'reviewing') THEN
    RAISE EXCEPTION 'report already decided' USING ERRCODE = 'MG002';
  END IF;
  IF report_is_grave(rep.reason, rep.legal_hold) THEN
    RAISE EXCEPTION 'serious reports are not decided by this operation' USING ERRCODE = 'MG013';
  END IF;
  SELECT c.age_rating INTO v_age FROM communities c WHERE c.id = rep.community_id FOR SHARE;
  IF v_age IS DISTINCT FROM 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  v_auth := moderation_open_authorization(
    p_token_hash, 'report.resolve', 'report', p_report_id,
    CASE p_outcome WHEN 'actioned' THEN 'report_action' ELSE 'report_dismiss' END,
    moderation_event_payload_hash(rep.status, p_outcome, NULL));
  SELECT a.user_id INTO v_user FROM moderation_authorizations a WHERE a.id = v_auth;
  -- status, resolved_at, note and reviewer in ONE statement: a decided report is immutable.
  UPDATE reports SET status = p_outcome, resolved_at = clock_timestamp(), resolution_note = p_note, reviewed_by = v_user
   WHERE id = p_report_id;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
    VALUES (rep.community_id, p_report_id,
            CASE p_outcome WHEN 'actioned' THEN 'report_action' ELSE 'report_dismiss' END,
            rep.status, p_outcome, 'human');
  out_status := p_outcome;
END
$fn$;
--> statement-breakpoint

-- 4.7 Reading the audit trail again, with the report column (same rules as 0010).
CREATE FUNCTION moderation_audit_events(p_token_hash bytea, p_after_id bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_created_at timestamptz, out_action text, out_community_id bigint,
  out_submission_id bigint, out_report_id bigint, out_from_value text, out_to_value text,
  out_reason_code text, out_actor_kind text, out_actor_id bigint, out_actor_role text,
  out_permission text, out_chain_seq bigint, out_chain_version smallint, out_prev_hash bytea,
  out_row_hash bytea)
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
           e.to_value, e.reason_code, e.actor_kind, e.actor_id, e.actor_role, e.permission,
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
    out_permission := r.permission; out_chain_seq := r.chain_seq; out_chain_version := r.chain_version;
    out_prev_hash := r.prev_hash; out_row_hash := r.row_hash;
    n := n + 1;
    RETURN NEXT;
  END LOOP;
  PERFORM auth_record_event('audit_read', d.out_user_id, d.out_session_id, NULL, jsonb_build_object('rows', n));
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  moderation_publish_check(bigint),
  moderation_raise_publish_error(text),
  moderation_apply_status(bytea, bigint, text, text, text, text, text),
  moderation_publish_or_restore(bytea, bigint, text, text, text),
  moderation_publish_community(bytea, bigint),
  moderation_restore_community(bytea, bigint),
  moderation_suspend_community(bytea, bigint, text),
  moderation_archive_community(bytea, bigint, text),
  moderation_record_verification(bytea, bigint, text, text),
  moderation_list_reports(bytea, bigint, integer),
  moderation_get_report(bytea, bigint),
  moderation_resolve_report(bytea, bigint, text, text),
  moderation_audit_events(bytea, bigint, integer)
FROM PUBLIC;
--> statement-breakpoint
-- The operations (not the internal helpers) are executable by the admin login only.
GRANT EXECUTE ON FUNCTION
  moderation_publish_community(bytea, bigint),
  moderation_restore_community(bytea, bigint),
  moderation_suspend_community(bytea, bigint, text),
  moderation_archive_community(bytea, bigint, text),
  moderation_record_verification(bytea, bigint, text, text),
  moderation_list_reports(bytea, bigint, integer),
  moderation_get_report(bytea, bigint),
  moderation_resolve_report(bytea, bigint, text, text),
  moderation_audit_events(bytea, bigint, integer)
TO megagrupos_app_admin;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
--> statement-breakpoint

-- 5. Privileges of the definer, column by column. NOTHING here is lent by a test fixture: the tests of
-- this phase run the real functions with these grants only. The definer has NO privilege on
-- reports.reporter_contact, reports.reporter_contact_purged_at nor reports.resolution_note reads.
GRANT EXECUTE ON FUNCTION moderation_event_canonical_v3(smallint, bigint, bigint, bigint, bigint, text, text, text, text, text, bigint, text, text, bigint, bigint, timestamptz, bigint, bigint)
  TO megagrupos_definer;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION report_is_grave(text, boolean) TO megagrupos_definer;
--> statement-breakpoint
-- communities: what the checks read, and exactly what the functions change. UPDATE (status) and
-- (published_at) are the transition; (verification_status, last_verified_at) are written by the
-- AFTER INSERT trigger verification_logs_sync_community, which runs as the invoker (the definer).
GRANT SELECT (id, status, age_rating, normalized_telegram_url, slug, title, is_synthetic,
              age_rating_reviewed_at, verification_status, last_verified_at, published_at)
  ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (status, published_at, verification_status, last_verified_at) ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (community_id, category_id, is_primary, age_rating) ON community_categories TO megagrupos_definer;
--> statement-breakpoint
-- The commit-time machinery of 0005 runs as the invoker (the definer): communities_track_changes
-- writes and replaces the pending row, moderation_events_consume_change reads and marks it.
GRANT SELECT, DELETE, INSERT (community_id, kind, from_value, to_value), UPDATE (matched)
  ON community_change_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, community_id, reason, details, status, legal_hold, created_at)
  ON reports TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (status, resolved_at, resolution_note, reviewed_by) ON reports TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT, INSERT (report_id, from_value, to_value), UPDATE (matched) ON report_change_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (report_id) ON moderation_events TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (report_id) ON moderation_events TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (community_id, outcome, method, evidence_summary, checked_at, actor_kind)
  ON verification_logs TO megagrupos_definer;
--> statement-breakpoint

-- 6. The new permission (D19), then enable exactly the six whose operations ship in this migration.
-- Sensitive like restore: the first action that makes a community visible to the public.
INSERT INTO rbac_permissions (permission, description, sensitive, needs_two_people, global_ok, moderation, read_only, assignable, reauth_seconds)
  VALUES ('community.publish', 'Publish a pending community', true, false, false, true, false, true, 600);
--> statement-breakpoint
INSERT INTO rbac_role_permissions (role, permission) VALUES ('moderator_general', 'community.publish');
--> statement-breakpoint
UPDATE rbac_permissions SET status = 'enabled'
 WHERE permission IN ('community.publish', 'community.suspend', 'community.restore', 'community.archive',
                      'report.resolve', 'verification.record')
   AND status = 'reserved';
