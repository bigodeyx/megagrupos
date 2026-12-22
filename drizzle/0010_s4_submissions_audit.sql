-- S4, phase 0010 (docs/STAGE-5-S4-0010-PROPOSAL.md, revision 2, approved).
-- First real human operations, for submissions only, plus the read of the audit trail:
--   submission.review, submission.approve, audit.read become 'enabled' here, and nowhere else.
-- Also: submission events kept apart from community transitions, chain version 2, the commit-time
-- category checks run as the definer, and the S1 skeleton moderation_decide_submission is removed.
-- Never applied to a persistent database by this stage. No route, no Server Action, no real user.

-- 0. Preflight: phase 0009 must be there and no authorization may be open.
DO $preflight$
BEGIN
  IF to_regclass('public.moderation_chain_head') IS NULL OR to_regclass('public.moderation_authorizations') IS NULL THEN
    RAISE EXCEPTION 'migration 0009 is required' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM moderation_authorizations WHERE NOT consumed) THEN
    RAISE EXCEPTION 'an authorization is open; run this migration with no human operation in flight' USING ERRCODE = '55000';
  END IF;
END
$preflight$;
--> statement-breakpoint

-- 1. Submission events live in the same chained history, kept apart from community transitions.
ALTER TABLE moderation_events ADD COLUMN submission_id bigint;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_submission_fk FOREIGN KEY (submission_id) REFERENCES submissions (id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX moderation_events_submission_idx ON moderation_events (submission_id) WHERE submission_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_exactly_one_target;
--> statement-breakpoint
ALTER TABLE moderation_events DROP CONSTRAINT moderation_events_action_valid;
--> statement-breakpoint
ALTER TABLE moderation_events
  ADD CONSTRAINT moderation_events_action_valid CHECK (action IN (
    'approve', 'reject', 'suspend', 'restore', 'archive', 'confirm_age_rating', 'reclassify_age',
    'move_category', 'change_slug', 'submission_approve', 'submission_reject')),
  -- A submission decision names its submission (and, when approving, the community it created, as
  -- information only). Every other action keeps the old rule: one community or one category, and
  -- never a submission. submission_* is always human.
  ADD CONSTRAINT moderation_events_targets CHECK (
    CASE
      WHEN action IN ('submission_approve', 'submission_reject') THEN
        submission_id IS NOT NULL AND category_id IS NULL AND actor_kind = 'human'
        AND (CASE action WHEN 'submission_approve' THEN community_id IS NOT NULL ELSE community_id IS NULL END)
      ELSE submission_id IS NULL AND num_nonnulls(community_id, category_id) = 1
    END),
  ADD CONSTRAINT moderation_events_submission_v2 CHECK (submission_id IS NULL OR chain_version IS NULL OR chain_version = 2);
--> statement-breakpoint
ALTER TABLE moderation_authorizations DROP CONSTRAINT moderation_authorizations_target;
--> statement-breakpoint
ALTER TABLE moderation_authorizations
  ADD CONSTRAINT moderation_authorizations_target CHECK (
    (target_kind = 'community' AND action NOT IN ('submission_approve', 'submission_reject'))
    OR (target_kind = 'submission' AND action IN ('submission_approve', 'submission_reject')));
--> statement-breakpoint

-- 2. Chain version 2: the canonical bytes gain submission_id at the END; version 1 stays as it was.
-- The head remembers the first position that must be version 2 (immutable like the rest of it).
ALTER TABLE moderation_chain_head ADD COLUMN v2_from bigint;
--> statement-breakpoint
ALTER TABLE moderation_chain_head DISABLE TRIGGER moderation_chain_head_guard;
--> statement-breakpoint
ALTER TABLE moderation_chain_head DISABLE TRIGGER moderation_chain_head_settle;
--> statement-breakpoint
UPDATE moderation_chain_head SET v2_from = length + 1;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ENABLE TRIGGER moderation_chain_head_guard;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ENABLE TRIGGER moderation_chain_head_settle;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ALTER COLUMN v2_from SET NOT NULL;
--> statement-breakpoint
ALTER TABLE moderation_chain_head ADD CONSTRAINT moderation_chain_head_v2_from_valid CHECK (v2_from >= 1);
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
       OR NEW.v2_from <> OLD.v2_from THEN
      RAISE EXCEPTION 'the chain head only moves from length n to n + 1' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the chain head is never deleted or truncated' USING ERRCODE = '23514', CONSTRAINT = 'moderation_chain_head_immutable';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_event_canonical_v2(
  p_version smallint, p_seq bigint, p_id bigint, p_community_id bigint, p_category_id bigint,
  p_action text, p_from text, p_to text, p_reason text, p_kind text, p_actor bigint, p_role text,
  p_permission text, p_second bigint, p_authorization bigint, p_created timestamptz, p_submission_id bigint
) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT moderation_event_canonical(
           p_version, p_seq, p_id, p_community_id, p_category_id, p_action, p_from, p_to, p_reason,
           p_kind, p_actor, p_role, p_permission, p_second, p_authorization, p_created)
         || moderation_chain_field(2::smallint, p_submission_id::text)
$fn$;
--> statement-breakpoint
-- The z2 trigger writes version 2 from now on.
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
  -- Submission events never carry one and never cover one (their actions are not in this list).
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
  NEW.chain_version := 2;
  NEW.prev_hash := h.last_hash;
  NEW.row_hash := sha256(NEW.prev_hash || moderation_event_canonical_v2(
    NEW.chain_version, NEW.chain_seq, NEW.id, NEW.community_id, NEW.category_id, NEW.action,
    NEW.from_value, NEW.to_value, NEW.reason_code, NEW.actor_kind, NEW.actor_id, NEW.actor_role,
    NEW.permission, NEW.second_actor_id, NEW.authorization_id, NEW.created_at, NEW.submission_id));
  UPDATE moderation_chain_head SET length = NEW.chain_seq, last_hash = NEW.row_hash, updated_at = clock_timestamp() WHERE id = 1;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint

-- 3. Actions and permissions. The community actions approve/reject (pending -> published/rejected)
-- have NO human path in this phase (their permission is decided in 0011); the submission decisions
-- are authorized by submission.approve.
CREATE OR REPLACE FUNCTION moderation_action_permission(p_action text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT CASE p_action
    WHEN 'submission_approve' THEN 'submission.approve'
    WHEN 'submission_reject' THEN 'submission.approve'
    WHEN 'suspend' THEN 'community.suspend'
    WHEN 'restore' THEN 'community.restore'
    WHEN 'archive' THEN 'community.archive'
    WHEN 'confirm_age_rating' THEN 'age.confirm'
    WHEN 'record_verification' THEN 'verification.record'
    ELSE NULL
  END
$fn$;
--> statement-breakpoint
-- BEFORE INSERT, after consume_change (which does not fire for submission_* actions) and before
-- z2_chain. Community events keep exactly the 0009 behaviour; submission events are authorized for
-- target_kind 'submission' and must agree with the submission row the same transaction changed.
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
    IF NEW.submission_id IS NULL THEN
      RAISE EXCEPTION 'a submission decision names its submission' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
    END IF;
    v_kind := 'submission';
    v_target := NEW.submission_id;
  ELSE
    IF NEW.community_id IS NULL OR NEW.submission_id IS NOT NULL THEN
      RAISE EXCEPTION 'a community event names its community and no submission' USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_targets';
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
-- The definer inserts communities only as 'pending' (the status change stays tracked and recorded
-- by the 0005 triggers), besides never creating adult content.
CREATE OR REPLACE FUNCTION communities_adult_guard() RETURNS trigger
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
      IF NEW.status <> 'pending' THEN
        RAISE EXCEPTION 'moderation functions create communities as pending only'
          USING ERRCODE = '42501', CONSTRAINT = 'communities_definer_insert_pending';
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

-- 3.5 Binding a submission decision to its real transition (same idea as community_change_pending).
-- When a moderation function (current_user = megagrupos_definer) changes the status of a submission, a
-- row stamped with the transaction id is written; exactly one matching event consumes it; an
-- unmatched row aborts the transaction at commit. Rows are never deleted (a submission is decided
-- once, so there is one row per decision at most). Structural writes by other roles (fixtures,
-- operators) are not tracked and can never carry a human event, which needs a pending row.
CREATE TABLE submission_change_pending (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id bigint NOT NULL REFERENCES submissions (id) ON DELETE RESTRICT,
  from_value text NOT NULL,
  to_value text NOT NULL,
  txid bigint NOT NULL,
  matched boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT submission_change_pending_one_per_submission UNIQUE (submission_id)
);
--> statement-breakpoint
CREATE FUNCTION submission_change_pending_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'submission_change_pending is maintained by triggers only'
      USING ERRCODE = '23514', CONSTRAINT = 'submission_change_pending_trigger_only';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.matched := false;
    NEW.txid := txid_current();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.matched OR NOT NEW.matched
       OR (to_jsonb(NEW) - 'matched') IS DISTINCT FROM (to_jsonb(OLD) - 'matched') THEN
      RAISE EXCEPTION 'a pending change can only be marked as matched'
        USING ERRCODE = '23514', CONSTRAINT = 'submission_change_pending_trigger_only';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a pending change cannot be removed'
    USING ERRCODE = '23514', CONSTRAINT = 'submission_change_pending_trigger_only';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER submission_change_pending_guard BEFORE INSERT OR UPDATE OR DELETE ON submission_change_pending
  FOR EACH ROW EXECUTE FUNCTION submission_change_pending_guard();
--> statement-breakpoint
CREATE TRIGGER submission_change_pending_no_truncate BEFORE TRUNCATE ON submission_change_pending
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE FUNCTION submissions_track_decision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF current_user = 'megagrupos_definer' THEN
    INSERT INTO submission_change_pending (submission_id, from_value, to_value)
      VALUES (NEW.id, OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
-- Fires after the S1 guards (submissions_guard_update, reviewed_by guard) by name order.
CREATE TRIGGER submissions_zz_track_decision BEFORE UPDATE OF status ON submissions
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION submissions_track_decision();
--> statement-breakpoint
CREATE FUNCTION submission_change_pending_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  row_matched boolean;
BEGIN
  SELECT matched INTO row_matched FROM submission_change_pending WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT row_matched THEN
    RAISE EXCEPTION 'submission % changed status without a moderation event', NEW.submission_id
      USING ERRCODE = '23514', CONSTRAINT = 'submissions_change_has_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER submission_change_pending_settle
  AFTER INSERT ON submission_change_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION submission_change_pending_settle();
--> statement-breakpoint

-- 4. Functions owned by megagrupos_definer.
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
-- 4.0 The category checks that run AT COMMIT (S1) run as the definer, like the other commit checks
-- since 0009: the committing login has no table privilege. Bodies and errors are unchanged.
ALTER FUNCTION assert_published_has_one_primary(bigint) SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION communities_check_primary() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION community_categories_check_primary() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
-- The commit check of submission decisions runs as the committing login: definer too.
ALTER FUNCTION submission_change_pending_settle() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION submission_change_pending_settle() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION assert_published_has_one_primary(bigint) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION communities_check_primary() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION community_categories_check_primary() OWNER TO megagrupos_definer;
--> statement-breakpoint
SET ROLE megagrupos_definer;
--> statement-breakpoint
-- The S1 skeleton is replaced by the real operations below.
DROP FUNCTION moderation_decide_submission(text, bigint, text, text);
--> statement-breakpoint

-- 4.1 moderation_open_authorization, now for the two target kinds. Same rules as 0009; the scope
-- is derived from the true resource, never from a parameter.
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
  sess sessions;
  asg role_assignments;
  v_valid timestamptz;
  v_id bigint;
BEGIN
  IF p_target_kind IS NULL OR p_target_kind NOT IN ('community', 'submission')
     OR p_target_id IS NULL OR p_action IS NULL
     OR p_payload_hash IS NULL OR octet_length(p_payload_hash) <> 32
     OR p_permission IS DISTINCT FROM moderation_action_permission(p_action)
     OR (p_target_kind = 'community') = (p_action IN ('submission_approve', 'submission_reject')) THEN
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
  ELSE
    SELECT s.proposed_age_rating, s.status INTO v_age, v_status FROM submissions s WHERE s.id = p_target_id;
    IF NOT FOUND OR v_status IS DISTINCT FROM 'received'
       OR (p_action = 'submission_approve' AND v_age IS DISTINCT FROM 'general') THEN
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

-- 4.2 Reading the review queue (submission.review). Never returns raw_telegram_url nor contact; the
-- definer has no privilege on those columns at all.
CREATE FUNCTION moderation_list_submissions(p_token_hash bytea, p_after bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_type text, out_title text, out_description text, out_telegram_username text,
  out_normalized_telegram_url text, out_language text, out_proposed_age_rating text,
  out_suggested_category_name text, out_created_at timestamptz)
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
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'submission.review', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.id, s.type, s.title, s.description, s.telegram_username, s.normalized_telegram_url,
           s.language, s.proposed_age_rating, s.suggested_category_name, s.created_at
      FROM submissions s
     WHERE s.status = 'received' AND s.proposed_age_rating = 'general' AND s.id > coalesce(p_after, 0)
     ORDER BY s.id
     LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_get_submission(p_token_hash bytea, p_id bigint)
RETURNS TABLE (
  out_id bigint, out_type text, out_title text, out_description text, out_telegram_username text,
  out_normalized_telegram_url text, out_language text, out_proposed_age_rating text,
  out_suggested_category_name text, out_created_at timestamptz)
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
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'submission.review', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.id, s.type, s.title, s.description, s.telegram_username, s.normalized_telegram_url,
           s.language, s.proposed_age_rating, s.suggested_category_name, s.created_at
      FROM submissions s
     WHERE s.id = p_id AND s.status = 'received' AND s.proposed_age_rating = 'general';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submission not found' USING ERRCODE = 'MG001';
  END IF;
END
$fn$;
--> statement-breakpoint

-- 4.3 Approving. Typed errors after authorization: MG001 not found, MG002 already decided, MG003
-- adult not supported, MG004 invalid categories or slug, MG005 no free slug. The slug candidates are
-- proposed by the caller (src/domain/slug.ts) and enforced by the database (format, reserved words,
-- uniqueness, history); the community is created only as pending/general/non-synthetic.
CREATE FUNCTION moderation_approve_submission(
  p_token_hash bytea, p_submission_id bigint, p_age_rating text, p_category_ids bigint[],
  p_primary_category_id bigint, p_slugs text[],
  OUT out_outcome text, OUT out_community_id bigint, OUT out_slug text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  sub record;
  v_ids bigint[];
  v_slug text;
  v_new bigint;
  v_dup boolean := false;
  v_constraint text;
  v_auth bigint;
  v_user bigint;
  v_to text;
  v_action text;
BEGIN
  IF p_token_hash IS NULL OR p_submission_id IS NULL OR p_age_rating IS NULL OR p_category_ids IS NULL
     OR p_primary_category_id IS NULL OR p_slugs IS NULL
     OR cardinality(p_category_ids) NOT BETWEEN 1 AND 3 OR cardinality(p_slugs) NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'submission.approve', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  IF p_age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  SELECT s.id, s.type, s.title, s.description, s.telegram_username, s.normalized_telegram_url,
         s.language, s.status, s.proposed_age_rating
    INTO sub FROM submissions s WHERE s.id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submission not found' USING ERRCODE = 'MG001';
  END IF;
  IF sub.status <> 'received' THEN
    RAISE EXCEPTION 'submission already decided' USING ERRCODE = 'MG002';
  END IF;
  IF sub.proposed_age_rating <> 'general' THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  v_ids := ARRAY(SELECT DISTINCT c FROM unnest(p_category_ids) AS c ORDER BY c);
  -- The age_scope of each category must stay what we validate until COMMIT. The FK key-share lock of
  -- the insert below does NOT conflict with an UPDATE of age_scope (a non-key column), so lock the
  -- rows explicitly, in id order, after the submission and before the community (documented order).
  -- A concurrent reclassification waits for this transaction; one already in flight is waited for.
  PERFORM 1 FROM categories c WHERE c.id = ANY (v_ids) ORDER BY c.id FOR SHARE;
  IF cardinality(v_ids) <> cardinality(p_category_ids) OR NOT (p_primary_category_id = ANY (v_ids))
     OR (SELECT count(*) FROM categories c WHERE c.id = ANY (v_ids) AND c.age_scope = 'general') <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'invalid categories' USING ERRCODE = 'MG004';
  END IF;
  -- The community, created pending. Uniqueness is the database's: the first free candidate wins.
  FOREACH v_slug IN ARRAY p_slugs LOOP
    BEGIN
      INSERT INTO communities (type, slug, title, description, telegram_username, normalized_telegram_url,
                               language, status, age_rating, is_synthetic)
      VALUES (sub.type, v_slug, sub.title, sub.description, sub.telegram_username, sub.normalized_telegram_url,
              sub.language, 'pending', 'general', false)
      RETURNING id INTO v_new;
      EXIT;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'communities_normalized_telegram_url_key' THEN
          v_dup := true;
          EXIT;
        ELSIF v_constraint IN ('communities_slug_key', 'communities_slug_was_used') THEN
          NULL; -- taken: try the next candidate
        ELSE
          RAISE;
        END IF;
      WHEN check_violation THEN
        RAISE EXCEPTION 'invalid slug candidate' USING ERRCODE = 'MG004';
    END;
  END LOOP;
  IF v_new IS NULL AND NOT v_dup THEN
    RAISE EXCEPTION 'no free slug among the candidates' USING ERRCODE = 'MG005';
  END IF;
  IF v_dup THEN
    -- The link is already listed: the decision is a duplicate (one decision, one event).
    v_action := 'submission_reject';
    v_to := 'duplicate';
  ELSE
    INSERT INTO community_categories (community_id, category_id, age_rating, is_primary)
      SELECT v_new, c, 'general', c = p_primary_category_id FROM unnest(v_ids) AS c;
    v_action := 'submission_approve';
    v_to := 'approved';
  END IF;
  v_auth := moderation_open_authorization(
    p_token_hash, 'submission.approve', 'submission', p_submission_id, v_action,
    moderation_event_payload_hash('received', v_to, CASE WHEN v_dup THEN 'duplicate' END));
  SELECT a.user_id INTO v_user FROM moderation_authorizations a WHERE a.id = v_auth;
  IF v_dup THEN
    UPDATE submissions SET status = 'duplicate', reviewed_at = clock_timestamp(), reviewed_by = v_user
     WHERE id = p_submission_id;
    INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_submission_id, 'submission_reject', 'received', 'duplicate', 'duplicate', 'human');
    out_outcome := 'duplicate';
    RETURN;
  END IF;
  UPDATE submissions SET status = 'approved', reviewed_at = clock_timestamp(), reviewed_by = v_user,
         community_id = v_new
   WHERE id = p_submission_id;
  INSERT INTO moderation_events (community_id, submission_id, action, from_value, to_value, actor_kind)
    VALUES (v_new, p_submission_id, 'submission_approve', 'received', 'approved', 'human');
  out_outcome := 'approved';
  out_community_id := v_new;
  out_slug := v_slug;
END
$fn$;
--> statement-breakpoint

-- 4.4 Rejecting (rejected, duplicate or spam).
CREATE FUNCTION moderation_reject_submission(
  p_token_hash bytea, p_submission_id bigint, p_outcome text, p_reason text,
  OUT out_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  d record;
  sub record;
  v_code text;
  v_auth bigint;
  v_user bigint;
BEGIN
  IF p_token_hash IS NULL OR p_submission_id IS NULL OR p_outcome IS NULL
     OR p_outcome NOT IN ('rejected', 'duplicate', 'spam')
     OR (p_outcome <> 'rejected' AND p_reason IS NOT NULL)
     OR (p_reason IS NOT NULL AND p_reason NOT IN ('policy', 'invalid_link', 'not_public', 'wrong_type', 'low_quality', 'other')) THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM auth_authorize(p_token_hash, 'submission.approve', 'general', 0);
  IF d.out_user_id IS NULL THEN
    RAISE EXCEPTION 'authorization denied' USING ERRCODE = '42501';
  END IF;
  SELECT s.id, s.status, s.proposed_age_rating INTO sub FROM submissions s WHERE s.id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submission not found' USING ERRCODE = 'MG001';
  END IF;
  IF sub.status <> 'received' THEN
    RAISE EXCEPTION 'submission already decided' USING ERRCODE = 'MG002';
  END IF;
  -- An adult proposal can only be turned down for policy reasons; nothing else is decided about it.
  IF sub.proposed_age_rating <> 'general' AND (p_outcome <> 'rejected' OR p_reason IS DISTINCT FROM 'policy') THEN
    RAISE EXCEPTION 'adult content is not supported' USING ERRCODE = 'MG003';
  END IF;
  v_code := CASE
    WHEN p_outcome = 'duplicate' THEN 'duplicate'
    WHEN p_outcome = 'spam' THEN 'spam'
    WHEN p_reason IN ('policy', 'not_public') THEN 'policy_violation'
    WHEN p_reason = 'invalid_link' THEN 'invalid_link'
    ELSE 'other'
  END;
  v_auth := moderation_open_authorization(
    p_token_hash, 'submission.approve', 'submission', p_submission_id, 'submission_reject',
    moderation_event_payload_hash('received', p_outcome, v_code));
  SELECT a.user_id INTO v_user FROM moderation_authorizations a WHERE a.id = v_auth;
  UPDATE submissions SET status = p_outcome, reviewed_at = clock_timestamp(), reviewed_by = v_user,
         rejection_reason = p_reason
   WHERE id = p_submission_id;
  INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (p_submission_id, 'submission_reject', 'received', p_outcome, v_code, 'human');
  out_status := p_outcome;
END
$fn$;
--> statement-breakpoint

-- 4.5 Reading the audit trail (audit.read, global scope). Pseudonymous output, at most 200 rows. One
-- minimal row in auth_events per authorized read, in the same transaction: who and when, never what.
CREATE FUNCTION moderation_audit_events(p_token_hash bytea, p_after_id bigint, p_limit integer)
RETURNS TABLE (
  out_id bigint, out_created_at timestamptz, out_action text, out_community_id bigint,
  out_submission_id bigint, out_from_value text, out_to_value text, out_reason_code text,
  out_actor_kind text, out_actor_id bigint, out_actor_role text, out_permission text,
  out_chain_seq bigint, out_chain_version smallint, out_prev_hash bytea, out_row_hash bytea)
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
    SELECT e.id, e.created_at, e.action, e.community_id, e.submission_id, e.from_value, e.to_value,
           e.reason_code, e.actor_kind, e.actor_id, e.actor_role, e.permission, e.chain_seq,
           e.chain_version, e.prev_hash, e.row_hash
      FROM moderation_events e
      LEFT JOIN communities c ON c.id = e.community_id
     WHERE e.id > coalesce(p_after_id, 0) AND (c.id IS NULL OR c.age_rating = 'general')
     ORDER BY e.id
     LIMIT greatest(1, least(coalesce(p_limit, 100), 200))
  LOOP
    out_id := r.id; out_created_at := r.created_at; out_action := r.action;
    out_community_id := r.community_id; out_submission_id := r.submission_id;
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
  moderation_list_submissions(bytea, bigint, integer),
  moderation_get_submission(bytea, bigint),
  moderation_approve_submission(bytea, bigint, text, bigint[], bigint, text[]),
  moderation_reject_submission(bytea, bigint, text, text),
  moderation_audit_events(bytea, bigint, integer)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  moderation_list_submissions(bytea, bigint, integer),
  moderation_get_submission(bytea, bigint),
  moderation_approve_submission(bytea, bigint, text, bigint[], bigint, text[]),
  moderation_reject_submission(bytea, bigint, text, text),
  moderation_audit_events(bytea, bigint, integer)
TO megagrupos_app_admin;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
--> statement-breakpoint

-- 5. Privileges of the definer, column by column. The definer has NO privilege on
-- submissions.raw_telegram_url nor submissions.contact.
GRANT EXECUTE ON FUNCTION moderation_event_canonical_v2(smallint, bigint, bigint, bigint, bigint, text, text, text, text, text, bigint, text, text, bigint, bigint, timestamptz, bigint)
  TO megagrupos_definer;
--> statement-breakpoint
-- The slug guard triggers of communities run as the definer on INSERT: they take the advisory lock
-- and read the slug history (no other column of slug_redirects).
GRANT EXECUTE ON FUNCTION slug_lock(text, text) TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (entity_type, old_slug) ON slug_redirects TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, type, title, description, telegram_username, normalized_telegram_url, language,
              proposed_age_rating, suggested_category_name, status, community_id, created_at)
  ON submissions TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (status, reviewed_at, reviewed_by, community_id, rejection_reason, updated_at)
  ON submissions TO megagrupos_definer;
--> statement-breakpoint
-- normalized_telegram_url: the submissions guard trigger compares it when a submission becomes approved.
GRANT SELECT (id, status, age_rating, normalized_telegram_url) ON communities TO megagrupos_definer;
--> statement-breakpoint
-- UPDATE (status) is needed only because the commit check takes FOR UPDATE on the community row
-- (PostgreSQL asks for UPDATE on at least one column); no function of this phase changes a status.
GRANT UPDATE (status) ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (type, slug, title, description, telegram_username, normalized_telegram_url, language,
              status, age_rating, is_synthetic)
  ON communities TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, age_scope) ON categories TO megagrupos_definer;
--> statement-breakpoint
-- FOR SHARE needs UPDATE on at least one column; updated_at is the least sensitive one (no function
-- of this phase changes any category).
GRANT UPDATE (updated_at) ON categories TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT, INSERT (submission_id, from_value, to_value), UPDATE (matched)
  ON submission_change_pending TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (community_id, is_primary), INSERT (community_id, category_id, age_rating, is_primary)
  ON community_categories TO megagrupos_definer;
--> statement-breakpoint
GRANT INSERT (community_id, submission_id, action, from_value, to_value, reason_code, actor_kind)
  ON moderation_events TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT (id, created_at, action, community_id, submission_id, from_value, to_value, reason_code,
              actor_kind, actor_id, actor_role, permission, chain_seq, chain_version, prev_hash, row_hash)
  ON moderation_events TO megagrupos_definer;
--> statement-breakpoint

-- 6. Enable exactly the three permissions whose operations ship in this migration.
UPDATE rbac_permissions SET status = 'enabled'
 WHERE permission IN ('submission.review', 'submission.approve', 'audit.read') AND status = 'reserved';
