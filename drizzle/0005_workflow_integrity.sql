-- Workflow integrity (PR 3b). Additive only: no table, column or data is dropped or rewritten.
-- Hand-written SQL, because drizzle-kit does not model triggers or functions.
-- Design: docs/STAGE-2-DELIVERY-3-PLAN.md sections 5 and 14.3 (mechanism validated in 14.3.1).
-- Expected behaviours are covered by tests/integration/workflow-*.test.ts.
-- Error codes: 23514 (check-like rules), 23505 (uniqueness), 23001 (append-only).
-- Tests must compare SQLSTATE and constraint names, never message text.

-- 1. Transition tables (the single source in the database; tests cross-check the TypeScript data).
CREATE FUNCTION community_status_transition_allowed(from_status text, to_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT (from_status, to_status) IN (
    ('pending', 'published'), ('pending', 'rejected'),
    ('published', 'suspended'), ('published', 'archived'),
    ('suspended', 'published'), ('suspended', 'archived'),
    ('rejected', 'pending'), ('archived', 'pending')
  );
$fn$;
--> statement-breakpoint
CREATE FUNCTION submission_status_transition_allowed(from_status text, to_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT from_status = 'received' AND to_status IN ('approved', 'rejected', 'duplicate', 'spam');
$fn$;
--> statement-breakpoint
CREATE FUNCTION report_status_transition_allowed(from_status text, to_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT (from_status, to_status) IN (
    ('open', 'reviewing'), ('open', 'actioned'), ('open', 'dismissed'),
    ('reviewing', 'actioned'), ('reviewing', 'dismissed')
  );
$fn$;
--> statement-breakpoint
-- The one fixed map from a change to the moderation action that must record it.
CREATE FUNCTION moderation_action_for_change(change_kind text, from_value text, to_value text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN change_kind = 'age_rating' THEN
      CASE WHEN from_value IS DISTINCT FROM to_value THEN 'reclassify_age' END
    WHEN change_kind = 'status' THEN
      CASE
        WHEN (from_value, to_value) = ('pending', 'published') THEN 'approve'
        WHEN (from_value, to_value) = ('pending', 'rejected') THEN 'reject'
        WHEN (from_value, to_value) = ('published', 'suspended') THEN 'suspend'
        WHEN (from_value, to_value) IN (('published', 'archived'), ('suspended', 'archived')) THEN 'archive'
        WHEN (from_value, to_value) IN (('suspended', 'published'), ('rejected', 'pending'), ('archived', 'pending')) THEN 'restore'
      END
  END;
$fn$;
--> statement-breakpoint

-- 2. updated_at on the new mutable tables (same function as the catalog tables).
CREATE TRIGGER submissions_set_updated_at BEFORE UPDATE ON "submissions"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER reports_set_updated_at BEFORE UPDATE ON "reports"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

-- 3. Submissions: born received, valid transitions, terminal rows frozen except the contact purge.
CREATE FUNCTION submissions_born_received() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.status <> 'received' THEN
    RAISE EXCEPTION 'a submission is always created as received'
      USING ERRCODE = '23514', CONSTRAINT = 'submissions_born_received';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION submissions_guard_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  community_url text;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT submission_status_transition_allowed(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'submission status cannot change from % to %', OLD.status, NEW.status
      USING ERRCODE = '23514', CONSTRAINT = 'submissions_status_transition';
  END IF;

  IF OLD.status <> 'received' THEN
    -- Terminal: only the contact may change, and only to NULL (the purge).
    IF (to_jsonb(NEW) - 'contact' - 'contact_purged_at' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'contact' - 'contact_purged_at' - 'updated_at') THEN
      RAISE EXCEPTION 'a decided submission is immutable (only its contact can be purged)'
        USING ERRCODE = '23514', CONSTRAINT = 'submissions_terminal_immutable';
    END IF;
    IF NEW.contact IS NOT NULL AND NEW.contact IS DISTINCT FROM OLD.contact THEN
      RAISE EXCEPTION 'a decided submission contact can only be purged'
        USING ERRCODE = '23514', CONSTRAINT = 'submissions_terminal_immutable';
    END IF;
    IF OLD.contact IS NOT NULL AND NEW.contact IS NULL THEN
      NEW.contact_purged_at := COALESCE(NEW.contact_purged_at, clock_timestamp());
    END IF;
  ELSE
    IF NEW.contact_purged_at IS DISTINCT FROM OLD.contact_purged_at THEN
      RAISE EXCEPTION 'the contact of an open submission is never purged'
        USING ERRCODE = '23514', CONSTRAINT = 'submissions_open_keeps_contact';
    END IF;
    IF NEW.status = 'approved' THEN
      SELECT normalized_telegram_url INTO community_url FROM communities WHERE id = NEW.community_id;
      IF community_url IS DISTINCT FROM NEW.normalized_telegram_url THEN
        RAISE EXCEPTION 'an approved submission must point to the community of the same link'
          USING ERRCODE = '23514', CONSTRAINT = 'submissions_approved_community_matches';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER submissions_born_received BEFORE INSERT ON "submissions"
  FOR EACH ROW EXECUTE FUNCTION submissions_born_received();
--> statement-breakpoint
CREATE TRIGGER submissions_guard_update BEFORE UPDATE ON "submissions"
  FOR EACH ROW EXECUTE FUNCTION submissions_guard_update();
--> statement-breakpoint

-- 4. Reports: same pattern, plus the legal hold is frozen with the record.
CREATE FUNCTION reports_born_open() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.status <> 'open' THEN
    RAISE EXCEPTION 'a report is always created as open'
      USING ERRCODE = '23514', CONSTRAINT = 'reports_born_open';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION reports_guard_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT report_status_transition_allowed(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'report status cannot change from % to %', OLD.status, NEW.status
      USING ERRCODE = '23514', CONSTRAINT = 'reports_status_transition';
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
    IF OLD.legal_hold AND NOT NEW.legal_hold THEN
      RAISE EXCEPTION 'a legal hold is only released by a human decision, after authentication and legal review'
        USING ERRCODE = '23514', CONSTRAINT = 'reports_legal_hold_release_blocked';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER reports_born_open BEFORE INSERT ON "reports"
  FOR EACH ROW EXECUTE FUNCTION reports_born_open();
--> statement-breakpoint
CREATE TRIGGER reports_guard_update BEFORE UPDATE ON "reports"
  FOR EACH ROW EXECUTE FUNCTION reports_guard_update();
--> statement-breakpoint

-- 5. Submission categories: at most three, and only while the submission is open.
CREATE FUNCTION submission_categories_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  target bigint;
  current_status text;
BEGIN
  target := CASE WHEN TG_OP = 'DELETE' THEN OLD.submission_id ELSE NEW.submission_id END;
  -- Serialises concurrent inserts for the same submission, so the count below is reliable.
  PERFORM pg_advisory_xact_lock(hashtextextended('submission_categories:' || target::text, 0));
  SELECT status INTO current_status FROM submissions WHERE id = target;
  -- NOT FOUND: the parent was physically deleted and this is the cascade; nothing to protect.
  IF FOUND AND current_status <> 'received' THEN
    RAISE EXCEPTION 'categories of a decided submission cannot change'
      USING ERRCODE = '23514', CONSTRAINT = 'submission_categories_open_only';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF (SELECT count(*) FROM submission_categories WHERE submission_id = NEW.submission_id) >= 3 THEN
      RAISE EXCEPTION 'a submission can propose at most 3 categories'
        USING ERRCODE = '23514', CONSTRAINT = 'submission_categories_max_three';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.submission_id IS DISTINCT FROM OLD.submission_id THEN
    RAISE EXCEPTION 'a proposed category cannot move to another submission'
      USING ERRCODE = '23514', CONSTRAINT = 'submission_categories_open_only';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER submission_categories_guard BEFORE INSERT OR UPDATE OR DELETE ON "submission_categories"
  FOR EACH ROW EXECUTE FUNCTION submission_categories_guard();
--> statement-breakpoint

-- 6. Verification logs: append-only, never dated in the future, and they keep the community
--    record consistent (only a newer, conclusive check updates it).
CREATE TRIGGER verification_logs_append_only BEFORE UPDATE OR DELETE ON "verification_logs"
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE TRIGGER verification_logs_no_truncate BEFORE TRUNCATE ON "verification_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE FUNCTION verification_logs_check_date() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.checked_at > clock_timestamp() THEN
    RAISE EXCEPTION 'a verification cannot be dated in the future'
      USING ERRCODE = '23514', CONSTRAINT = 'verification_logs_checked_at_not_future';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION verification_logs_sync_community() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.outcome IN ('active', 'invalid') THEN
    -- The UPDATE locks the community row: concurrent verifications resolve by the newest checked_at.
    UPDATE communities
       SET verification_status = NEW.outcome, last_verified_at = NEW.checked_at
     WHERE id = NEW.community_id
       AND (last_verified_at IS NULL OR last_verified_at < NEW.checked_at);
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER verification_logs_check_date BEFORE INSERT ON "verification_logs"
  FOR EACH ROW EXECUTE FUNCTION verification_logs_check_date();
--> statement-breakpoint
CREATE TRIGGER verification_logs_sync_community AFTER INSERT ON "verification_logs"
  FOR EACH ROW EXECUTE FUNCTION verification_logs_sync_community();
--> statement-breakpoint

-- 7. Mandatory moderation events (design 14.3, corrected by 14.3.2). Every real status or
--    age_rating change of a community writes a pending row stamped with the transaction id;
--    exactly one matching moderation event consumes it; an unmatched row aborts the transaction
--    when the deferred check runs. Nothing deletes the row inside the transaction, so
--    SET CONSTRAINTS ALL IMMEDIATE cannot exhaust the once-per-transaction guard. A row left by an
--    earlier transaction is inert (it carries another txid) and is replaced by the next change of
--    the same community and kind.
CREATE FUNCTION community_change_pending_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  -- Only other triggers may write here (depth 1 means a direct statement by a client).
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'community_change_pending is maintained by triggers only'
      USING ERRCODE = '23514', CONSTRAINT = 'community_change_pending_trigger_only';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.matched := false;
    NEW.txid := txid_current();
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    -- Only a row of an earlier, finished transaction may be replaced; never one of this transaction.
    IF OLD.txid = txid_current() THEN
      RAISE EXCEPTION 'a pending change of the current transaction cannot be removed'
        USING ERRCODE = '23514', CONSTRAINT = 'community_change_pending_trigger_only';
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.matched OR NOT NEW.matched
       OR (to_jsonb(NEW) - 'matched') IS DISTINCT FROM (to_jsonb(OLD) - 'matched') THEN
      RAISE EXCEPTION 'a pending change can only be marked as matched'
        USING ERRCODE = '23514', CONSTRAINT = 'community_change_pending_trigger_only';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER community_change_pending_guard BEFORE INSERT OR UPDATE OR DELETE ON "community_change_pending"
  FOR EACH ROW EXECUTE FUNCTION community_change_pending_guard();
--> statement-breakpoint
CREATE FUNCTION communities_track_changes() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT community_status_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'community status cannot change from % to %', OLD.status, NEW.status
        USING ERRCODE = '23514', CONSTRAINT = 'communities_status_transition';
    END IF;
    DELETE FROM community_change_pending
     WHERE community_id = NEW.id AND kind = 'status' AND txid <> txid_current();
    INSERT INTO community_change_pending (community_id, kind, from_value, to_value)
      VALUES (NEW.id, 'status', OLD.status, NEW.status);
  END IF;
  IF NEW.age_rating IS DISTINCT FROM OLD.age_rating THEN
    DELETE FROM community_change_pending
     WHERE community_id = NEW.id AND kind = 'age_rating' AND txid <> txid_current();
    INSERT INTO community_change_pending (community_id, kind, from_value, to_value)
      VALUES (NEW.id, 'age_rating', OLD.age_rating, NEW.age_rating);
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER communities_track_changes BEFORE UPDATE OF status, age_rating ON "communities"
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.age_rating IS DISTINCT FROM NEW.age_rating)
  EXECUTE FUNCTION communities_track_changes();
--> statement-breakpoint
CREATE FUNCTION moderation_events_consume_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  wanted_kind text;
  pending community_change_pending%ROWTYPE;
BEGIN
  wanted_kind := CASE WHEN NEW.action = 'reclassify_age' THEN 'age_rating' ELSE 'status' END;
  SELECT * INTO pending FROM community_change_pending
   WHERE community_id = NEW.community_id AND kind = wanted_kind AND NOT matched
     AND txid = txid_current()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'there is no unrecorded % change for community % (the event must come after the change, once)', wanted_kind, NEW.community_id
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_has_pending_change';
  END IF;
  IF NEW.action IS DISTINCT FROM moderation_action_for_change(pending.kind, pending.from_value, pending.to_value)
     OR NEW.from_value IS DISTINCT FROM pending.from_value
     OR NEW.to_value IS DISTINCT FROM pending.to_value THEN
    RAISE EXCEPTION 'the event does not match the change (% -> %)', pending.from_value, pending.to_value
      USING ERRCODE = '23514', CONSTRAINT = 'moderation_events_matches_change';
  END IF;
  UPDATE community_change_pending SET matched = true WHERE id = pending.id;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_events_consume_change BEFORE INSERT ON "moderation_events"
  FOR EACH ROW
  WHEN (NEW.community_id IS NOT NULL
        AND NEW.action IN ('approve', 'reject', 'suspend', 'restore', 'archive', 'reclassify_age'))
  EXECUTE FUNCTION moderation_events_consume_change();
--> statement-breakpoint
CREATE FUNCTION community_change_pending_settle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  row_matched boolean;
BEGIN
  -- Check only, never delete: running early (SET CONSTRAINTS ... IMMEDIATE) must not consume the
  -- once-per-transaction guard. An unmatched row at that moment fails safely.
  SELECT matched INTO row_matched FROM community_change_pending WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT row_matched THEN
    RAISE EXCEPTION 'community % changed % without a moderation event', NEW.community_id, NEW.kind
      USING ERRCODE = '23514', CONSTRAINT = 'communities_change_has_event';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER community_change_pending_settle
  AFTER INSERT ON "community_change_pending"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION community_change_pending_settle();
--> statement-breakpoint

-- 8. Retention helpers (docs 5.6). Nobody schedules them in this delivery. Each one clears only the
--    contact of its own policy, only on decided records older than the given interval, and never
--    touches open records or records under legal hold. Evidence and history are never deleted.
CREATE FUNCTION purge_submission_contacts(older_than interval) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF older_than IS NULL OR older_than < interval '0' THEN
    RAISE EXCEPTION 'older_than must be a non-negative interval' USING ERRCODE = '22023';
  END IF;
  UPDATE submissions
     SET contact = NULL, contact_purged_at = clock_timestamp()
   WHERE contact IS NOT NULL
     AND status <> 'received'
     AND reviewed_at < clock_timestamp() - older_than;
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION purge_reporter_contacts(older_than interval) RETURNS integer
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
     AND resolved_at < clock_timestamp() - older_than;
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
