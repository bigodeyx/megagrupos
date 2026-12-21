-- Stage S3 (docs/STAGE-5-S3-PROPOSAL.md): roles, permissions and the authorization primitive.
-- Additive and compatible with 0007: it adds objects and hardens the (still empty) role_assignments
-- table; it does not touch any S2 function, trigger, grant or search_path. Applied only by an explicit
-- db:migrate. NO role is granted, NO user or operator is created, and NO permission is enabled here:
-- every permission is seeded as 'reserved', so auth_authorize authorizes nothing until a later
-- migration (S4) enables the permission whose operation it ships.
--
-- Grants of roles are OPERATOR-ONLY in S3 (no function for any login): the owner connection, with the
-- proof tokens of registered operator identities (S2), inside the rules of the triggers below.
-- The future session-based path (AAL2) is reserved: CHECK (granted_via = 'operator').
--
-- Lock order, shared by every routine that touches these rows (avoids deadlocks):
--   users -> sessions -> role_assignments -> business resources (S4)
-- The catalog (rbac_*) is immutable and is never locked.

-- 0. Preflight: refuse to run over any existing assignment (nothing writes this table in S2).
DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM role_assignments) THEN
    RAISE EXCEPTION 'migration 0008 refuses to run: role_assignments is not empty' USING ERRCODE = '55000';
  END IF;
END
$pre$;
--> statement-breakpoint

-- 1. The closed catalog.
CREATE TABLE rbac_roles (
  role text PRIMARY KEY,
  description text NOT NULL,
  -- A disabled role can never be granted (moderator_adult until Adultos is formally released).
  enabled boolean NOT NULL,
  -- Risky roles need two independent responsible people to be granted.
  risky boolean NOT NULL,
  CONSTRAINT rbac_roles_role_length CHECK (length(role) BETWEEN 1 AND 50)
);
--> statement-breakpoint
CREATE TABLE rbac_permissions (
  permission text PRIMARY KEY,
  description text NOT NULL,
  sensitive boolean NOT NULL,
  needs_two_people boolean NOT NULL,
  -- Usable with a 'global' assignment (never moderation).
  global_ok boolean NOT NULL,
  moderation boolean NOT NULL,
  read_only boolean NOT NULL,
  -- False: the name is reserved and can never be mapped to a role (recovery.approve).
  assignable boolean NOT NULL,
  -- Reauthentication window REQUIRED by the database for this permission, in seconds (0 = none). It is
  -- a catalog policy: no caller can shorten or lengthen it, and it is immutable like the rest.
  reauth_seconds integer NOT NULL DEFAULT 0,
  -- 'reserved': catalogued, authorized for nobody. 'enabled': only when an operation ships (S4+).
  status text NOT NULL DEFAULT 'reserved',
  CONSTRAINT rbac_permissions_status_valid CHECK (status IN ('reserved', 'enabled')),
  CONSTRAINT rbac_permissions_global_not_moderation CHECK (NOT (global_ok AND moderation)),
  CONSTRAINT rbac_permissions_reauth_policy CHECK (reauth_seconds BETWEEN 0 AND 600 AND (sensitive = (reauth_seconds > 0))),
  CONSTRAINT rbac_permissions_length CHECK (length(permission) BETWEEN 1 AND 60)
);
--> statement-breakpoint
CREATE TABLE rbac_role_permissions (
  role text NOT NULL REFERENCES rbac_roles (role) ON DELETE RESTRICT,
  permission text NOT NULL REFERENCES rbac_permissions (permission) ON DELETE RESTRICT,
  PRIMARY KEY (role, permission)
);
--> statement-breakpoint
-- The only (role, scope) pairs that can ever be granted. 'adult' is deliberately absent.
CREATE TABLE rbac_role_scopes (
  role text NOT NULL REFERENCES rbac_roles (role) ON DELETE RESTRICT,
  scope text NOT NULL,
  PRIMARY KEY (role, scope),
  CONSTRAINT rbac_role_scopes_scope_valid CHECK (scope IN ('general', 'adult', 'global')),
  CONSTRAINT rbac_role_scopes_no_adult CHECK (scope <> 'adult')
);
--> statement-breakpoint

-- 2. Catalog protection: rows are never updated or deleted, except a permission going
--    reserved -> enabled (and never back). Inserts keep the separation-of-duties rules.
CREATE FUNCTION forbid_rbac_catalog_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'the RBAC catalog is changed only by a reviewed migration' USING ERRCODE = '23514';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER rbac_roles_immutable BEFORE UPDATE OR DELETE ON rbac_roles
  FOR EACH ROW EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_roles_no_truncate BEFORE TRUNCATE ON rbac_roles
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_role_permissions_immutable BEFORE UPDATE OR DELETE ON rbac_role_permissions
  FOR EACH ROW EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_role_permissions_no_truncate BEFORE TRUNCATE ON rbac_role_permissions
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_role_scopes_immutable BEFORE UPDATE OR DELETE ON rbac_role_scopes
  FOR EACH ROW EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_role_scopes_no_truncate BEFORE TRUNCATE ON rbac_role_scopes
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_permissions_no_delete BEFORE DELETE ON rbac_permissions
  FOR EACH ROW EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE TRIGGER rbac_permissions_no_truncate BEFORE TRUNCATE ON rbac_permissions
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint
CREATE FUNCTION check_rbac_permission_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reserved' THEN
      RAISE EXCEPTION 'a permission is created reserved' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only reserved -> enabled, nothing else changes, and never for a non-assignable name.
  IF NEW.permission IS DISTINCT FROM OLD.permission OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.sensitive IS DISTINCT FROM OLD.sensitive OR NEW.needs_two_people IS DISTINCT FROM OLD.needs_two_people
     OR NEW.global_ok IS DISTINCT FROM OLD.global_ok OR NEW.moderation IS DISTINCT FROM OLD.moderation
     OR NEW.read_only IS DISTINCT FROM OLD.read_only OR NEW.assignable IS DISTINCT FROM OLD.assignable
     OR NEW.reauth_seconds IS DISTINCT FROM OLD.reauth_seconds THEN
    RAISE EXCEPTION 'only the status of a permission can change' USING ERRCODE = '23514';
  END IF;
  IF NOT (OLD.status = 'reserved' AND NEW.status = 'enabled') THEN
    RAISE EXCEPTION 'a permission can only go from reserved to enabled' USING ERRCODE = '23514';
  END IF;
  IF NOT OLD.assignable THEN
    RAISE EXCEPTION 'a reserved name that is not assignable cannot be enabled' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER rbac_permissions_checked BEFORE INSERT OR UPDATE ON rbac_permissions
  FOR EACH ROW EXECUTE FUNCTION check_rbac_permission_change();
--> statement-breakpoint
-- Separation of duties in the matrix: admin and auditor never get moderation; auditor only read-only
-- permissions; a non-assignable name (recovery.approve) is never mapped to any role.
CREATE FUNCTION check_rbac_role_permission() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  p rbac_permissions;
BEGIN
  SELECT * INTO p FROM rbac_permissions WHERE permission = NEW.permission;
  IF NOT p.assignable THEN
    RAISE EXCEPTION 'this permission is reserved and cannot be assigned to a role' USING ERRCODE = '23514';
  END IF;
  IF NEW.role IN ('admin', 'auditor') AND p.moderation THEN
    RAISE EXCEPTION 'admin and auditor never receive moderation permissions' USING ERRCODE = '23514';
  END IF;
  IF NEW.role = 'auditor' AND NOT p.read_only THEN
    RAISE EXCEPTION 'auditor is read-only' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER rbac_role_permissions_checked BEFORE INSERT ON rbac_role_permissions
  FOR EACH ROW EXECUTE FUNCTION check_rbac_role_permission();
--> statement-breakpoint

-- 3. Seed (fixed configuration, not personal data). Every permission is 'reserved'.
INSERT INTO rbac_roles (role, description, enabled, risky) VALUES
  ('moderator_general', 'Reviews and decides on the general (non-adult) catalog', true, false),
  ('trust_safety', 'Serious reports and legal hold, general scope', true, true),
  ('admin', 'Administers users and roles; never decides moderation', true, true),
  ('auditor', 'Read-only access to the audit trail', true, false),
  ('moderator_adult', 'Adult scope moderation: impossible until Adultos is formally released', false, true);
--> statement-breakpoint
INSERT INTO rbac_permissions (permission, description, sensitive, needs_two_people, global_ok, moderation, read_only, assignable, reauth_seconds) VALUES
  ('submission.review', 'Review a submission', false, false, false, true, false, true, 0),
  ('submission.approve', 'Approve or reject a submission', false, false, false, true, false, true, 0),
  ('community.suspend', 'Suspend a community', false, false, false, true, false, true, 0),
  ('community.restore', 'Restore a suspended community', true, false, false, true, false, true, 600),
  ('community.archive', 'Archive a community', false, false, false, true, false, true, 0),
  ('report.resolve', 'Resolve a non-serious report', false, false, false, true, false, true, 0),
  ('report.resolve.grave', 'Resolve a serious report', true, false, false, true, false, true, 600),
  ('age.confirm', 'Confirm an age rating', true, true, false, true, false, true, 600),
  ('age.reclassify', 'Reclassify an age rating', true, true, false, true, false, true, 600),
  ('legal_hold.release', 'Release a legal hold', true, true, false, true, false, true, 600),
  ('verification.record', 'Record a verification', false, false, false, true, false, true, 0),
  ('audit.read', 'Read the audit trail', false, false, true, false, true, true, 0),
  ('recovery.approve', 'RESERVED NAME: administrator recovery stays operator-only (S2)', true, true, false, false, false, false, 600);
--> statement-breakpoint
INSERT INTO rbac_role_permissions (role, permission) VALUES
  ('moderator_general', 'submission.review'),
  ('moderator_general', 'submission.approve'),
  ('moderator_general', 'community.suspend'),
  ('moderator_general', 'community.restore'),
  ('moderator_general', 'community.archive'),
  ('moderator_general', 'report.resolve'),
  ('moderator_general', 'verification.record'),
  ('trust_safety', 'report.resolve.grave'),
  ('trust_safety', 'legal_hold.release'),
  ('trust_safety', 'age.confirm'),
  ('admin', 'audit.read'),
  ('auditor', 'audit.read');
--> statement-breakpoint
INSERT INTO rbac_role_scopes (role, scope) VALUES
  ('moderator_general', 'general'),
  ('trust_safety', 'general'),
  ('admin', 'global'),
  ('auditor', 'global');
--> statement-breakpoint

-- 4. Operator-side grant workflow (same pattern as administrator recovery): proof tokens are
--    verified by trigger and never stored; requests are immutable once created.
CREATE TABLE role_grant_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  role text NOT NULL,
  scope text NOT NULL,
  opened_by bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT now(),
  -- Requested expiry of the future grant: at most 180 days after the request opens.
  expires_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  opener_proof bytea,
  CONSTRAINT role_grant_requests_role_scope_fk FOREIGN KEY (role, scope) REFERENCES rbac_role_scopes (role, scope) ON DELETE RESTRICT,
  CONSTRAINT role_grant_requests_validity CHECK (expires_at > opened_at AND expires_at <= opened_at + interval '180 days'),
  CONSTRAINT role_grant_requests_proof_not_stored CHECK (opener_proof IS NULL)
);
--> statement-breakpoint
CREATE TABLE role_grant_approvals (
  request_id bigint NOT NULL REFERENCES role_grant_requests (id) ON DELETE RESTRICT,
  validated_by bigint NOT NULL REFERENCES operator_identities (id) ON DELETE RESTRICT,
  approved_at timestamptz NOT NULL DEFAULT now(),
  validator_proof bytea,
  PRIMARY KEY (request_id, validated_by),
  CONSTRAINT role_grant_approvals_proof_not_stored CHECK (validator_proof IS NULL)
);
--> statement-breakpoint

-- 5. role_assignments: from schema-only (S2) to the real table. Empty (preflight), so these
--    additions rewrite and validate nothing.
ALTER TABLE role_assignments
  ADD COLUMN granted_via text NOT NULL DEFAULT 'operator',
  ADD COLUMN granted_by_operator bigint REFERENCES operator_identities (id) ON DELETE RESTRICT,
  ADD COLUMN grant_request_id bigint REFERENCES role_grant_requests (id) ON DELETE RESTRICT,
  ADD COLUMN revoked_by_operator bigint REFERENCES operator_identities (id) ON DELETE RESTRICT,
  ADD COLUMN revoked_reason text,
  ADD COLUMN grant_proof bytea,
  ADD COLUMN revoke_proof bytea;
--> statement-breakpoint
ALTER TABLE role_assignments
  ALTER COLUMN expires_at SET NOT NULL,
  ALTER COLUMN granted_by_operator SET NOT NULL,
  ALTER COLUMN grant_request_id SET NOT NULL,
  ADD CONSTRAINT role_assignments_role_scope_fk FOREIGN KEY (role, scope) REFERENCES rbac_role_scopes (role, scope) ON DELETE RESTRICT,
  -- No adult authorization can exist (relaxed only by the migration that formally releases Adultos).
  ADD CONSTRAINT role_assignments_scope_not_adult CHECK (scope IN ('general', 'global')),
  -- The session-based path (AAL2) is reserved: only the operator path exists in S3.
  ADD CONSTRAINT role_assignments_via_operator CHECK (granted_via = 'operator' AND granted_by IS NULL),
  ADD CONSTRAINT role_assignments_validity CHECK (expires_at > granted_at AND expires_at <= granted_at + interval '180 days'),
  ADD CONSTRAINT role_assignments_revocation_complete CHECK ((revoked_at IS NULL) = (revoked_by_operator IS NULL)),
  ADD CONSTRAINT role_assignments_revoked_reason_length CHECK (revoked_reason IS NULL OR length(revoked_reason) BETWEEN 1 AND 200),
  ADD CONSTRAINT role_assignments_proofs_not_stored CHECK (grant_proof IS NULL AND revoke_proof IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX role_assignments_one_live ON role_assignments (user_id, role, scope) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX role_assignments_one_per_request ON role_assignments (grant_request_id);
--> statement-breakpoint
CREATE INDEX role_assignments_live_by_user ON role_assignments (user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint

-- 6. Triggers for the operator workflow.
CREATE FUNCTION check_role_grant_request() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  r rbac_roles;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Immutable, except being cancelled once.
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
       OR NEW.opened_at IS DISTINCT FROM OLD.opened_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
      RAISE EXCEPTION 'a role grant request never changes (it can only be cancelled)' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.opened_at <> now() THEN
    RAISE EXCEPTION 'a role grant request opens now' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO r FROM rbac_roles WHERE role = NEW.role;
  IF NOT FOUND OR NOT r.enabled THEN
    RAISE EXCEPTION 'this role cannot be granted' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.state = 'active') THEN
    RAISE EXCEPTION 'a role is granted to an active user only' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operator_identities o
     WHERE o.id = NEW.opened_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
       AND o.proof_hash = sha256(NEW.opener_proof)
  ) THEN
    RAISE EXCEPTION 'the opener is not an authenticated responsible person' USING ERRCODE = '23514';
  END IF;
  NEW.opener_proof := NULL;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER role_grant_requests_checked BEFORE INSERT OR UPDATE ON role_grant_requests
  FOR EACH ROW EXECUTE FUNCTION check_role_grant_request();
--> statement-breakpoint
CREATE FUNCTION check_role_grant_approval() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  q role_grant_requests;
  risky boolean;
BEGIN
  SELECT * INTO q FROM role_grant_requests WHERE id = NEW.request_id;
  IF NOT FOUND OR q.cancelled_at IS NOT NULL OR EXISTS (SELECT 1 FROM role_assignments a WHERE a.grant_request_id = q.id) THEN
    RAISE EXCEPTION 'the role grant request is not open' USING ERRCODE = '23514';
  END IF;
  SELECT r.risky INTO risky FROM rbac_roles r WHERE r.role = q.role;
  IF NOT risky THEN
    RAISE EXCEPTION 'only a risky role takes independent validations' USING ERRCODE = '23514';
  END IF;
  IF NEW.validated_by = q.opened_by THEN
    RAISE EXCEPTION 'the person who opened the request cannot validate it' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operator_identities o
     WHERE o.id = NEW.validated_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
       AND o.proof_hash = sha256(NEW.validator_proof)
  ) THEN
    RAISE EXCEPTION 'the validator is not an authenticated responsible person' USING ERRCODE = '23514';
  END IF;
  NEW.validator_proof := NULL;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER role_grant_approvals_checked BEFORE INSERT ON role_grant_approvals
  FOR EACH ROW EXECUTE FUNCTION check_role_grant_approval();
--> statement-breakpoint
CREATE FUNCTION forbid_role_grant_approval_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'role grant approvals are append-only' USING ERRCODE = '23514';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER role_grant_approvals_append_only BEFORE UPDATE OR DELETE ON role_grant_approvals
  FOR EACH ROW EXECUTE FUNCTION forbid_role_grant_approval_change();
--> statement-breakpoint
CREATE TRIGGER role_grant_approvals_no_truncate BEFORE TRUNCATE ON role_grant_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_role_grant_approval_change();
--> statement-breakpoint
-- The grant itself: only from a matching, open, sufficiently validated request, authenticated again
-- by the opener's proof. Revocation: only by an authenticated responsible person, once.
CREATE FUNCTION check_role_assignment() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  q role_grant_requests;
  r rbac_roles;
  v_validators integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'role assignments are never deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.granted_by IS DISTINCT FROM OLD.granted_by
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.granted_via IS DISTINCT FROM OLD.granted_via OR NEW.granted_by_operator IS DISTINCT FROM OLD.granted_by_operator
       OR NEW.grant_request_id IS DISTINCT FROM OLD.grant_request_id THEN
      RAISE EXCEPTION 'a role assignment never changes; it can only be revoked' USING ERRCODE = '23514';
    END IF;
    IF OLD.revoked_at IS NOT NULL THEN
      IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_by_operator IS DISTINCT FROM OLD.revoked_by_operator
         OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason THEN
        RAISE EXCEPTION 'a revoked assignment cannot change' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.revoked_at IS NULL THEN
      RETURN NEW;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM operator_identities o
       WHERE o.id = NEW.revoked_by_operator AND o.kind = 'responsible' AND o.revoked_at IS NULL
         AND o.proof_hash = sha256(NEW.revoke_proof)
    ) THEN
      RAISE EXCEPTION 'the revoker is not an authenticated responsible person' USING ERRCODE = '23514';
    END IF;
    NEW.revoke_proof := NULL;
    RETURN NEW;
  END IF;
  -- INSERT. Lock order: the recipient first.
  PERFORM 1 FROM users WHERE id = NEW.user_id FOR UPDATE;
  SELECT * INTO q FROM role_grant_requests WHERE id = NEW.grant_request_id;
  IF NOT FOUND OR q.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'there is no open grant request for this assignment' USING ERRCODE = '23514';
  END IF;
  IF q.user_id <> NEW.user_id OR q.role <> NEW.role OR q.scope <> NEW.scope OR q.expires_at <> NEW.expires_at
     OR q.opened_by <> NEW.granted_by_operator THEN
    RAISE EXCEPTION 'the assignment does not match its grant request' USING ERRCODE = '23514';
  END IF;
  IF now() > q.opened_at + interval '7 days' THEN
    RAISE EXCEPTION 'the grant request is stale' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO r FROM rbac_roles WHERE role = NEW.role;
  IF NOT FOUND OR NOT r.enabled THEN
    RAISE EXCEPTION 'this role cannot be granted' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.state = 'active') THEN
    RAISE EXCEPTION 'a role is granted to an active user only' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operator_identities o
     WHERE o.id = NEW.granted_by_operator AND o.kind = 'responsible' AND o.revoked_at IS NULL
       AND o.proof_hash = sha256(NEW.grant_proof)
  ) THEN
    RAISE EXCEPTION 'the grantor is not an authenticated responsible person' USING ERRCODE = '23514';
  END IF;
  IF r.risky THEN
    SELECT count(DISTINCT a.validated_by) INTO v_validators
      FROM role_grant_approvals a
      JOIN operator_identities o ON o.id = a.validated_by AND o.kind = 'responsible' AND o.revoked_at IS NULL
     WHERE a.request_id = q.id AND a.validated_by <> q.opened_by;
    IF v_validators < 2 THEN
      RAISE EXCEPTION 'a risky role needs two independent responsible validators' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.grant_proof := NULL;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER role_assignments_checked BEFORE INSERT OR UPDATE OR DELETE ON role_assignments
  FOR EACH ROW EXECUTE FUNCTION check_role_assignment();
--> statement-breakpoint
CREATE TRIGGER role_assignments_no_truncate BEFORE TRUNCATE ON role_assignments
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_rbac_catalog_change();
--> statement-breakpoint

-- 7. Privileges. The definer reads the catalog and the assignments (UPDATE on revoked_at only, which
--    is what FOR SHARE needs); no login role gets anything.
GRANT SELECT ON rbac_roles, rbac_permissions, rbac_role_permissions, rbac_role_scopes TO megagrupos_definer;
--> statement-breakpoint
GRANT SELECT ON role_assignments TO megagrupos_definer;
--> statement-breakpoint
GRANT UPDATE (revoked_at) ON role_assignments TO megagrupos_definer;
--> statement-breakpoint

-- 8. The authorization primitive. Fails closed: every unknown, reserved, adult, expired, revoked,
--    disabled or unauthenticated case returns all-null. It never trusts an actor, role or scope given
--    by the caller. The locks stay until the caller's transaction ends.
CREATE FUNCTION auth_authorize(
  p_token_hash bytea, p_permission text, p_scope text, p_recent_seconds integer,
  OUT out_user_id bigint, OUT out_role text, OUT out_scope text, OUT out_permission text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  perm rbac_permissions;
  s sessions;
  v_role text;
  v_assignment_scope text;
BEGIN
  IF p_token_hash IS NULL OR p_permission IS NULL OR p_scope IS NULL THEN RETURN; END IF;
  -- No adult authorization exists in S3, whatever the data says.
  IF p_scope NOT IN ('general', 'global') THEN RETURN; END IF;
  SELECT * INTO perm FROM rbac_permissions WHERE permission = p_permission;
  IF NOT FOUND OR perm.status <> 'enabled' OR NOT perm.assignable THEN RETURN; END IF;
  IF perm.global_ok <> (p_scope = 'global') THEN RETURN; END IF;
  -- The reauthentication window is the catalog's policy (perm.reauth_seconds). p_recent_seconds is
  -- accepted only so the signature stays stable and is IGNORED: a caller (including a future S4
  -- function) can neither shorten nor lengthen the window the database requires.
  -- users (FOR SHARE) then sessions (FOR UPDATE), as in S2.
  s := auth_resolve_session(p_token_hash, 2::smallint, perm.reauth_seconds, false, true);
  IF s.id IS NULL THEN RETURN; END IF;
  -- then role_assignments (FOR SHARE): a revocation in flight is waited for, then re-read.
  SELECT ra.role, ra.scope INTO v_role, v_assignment_scope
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
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION auth_check_permission(
  p_token_hash bytea, p_permission text, p_scope text, p_recent_seconds integer,
  OUT out_user_id bigint, OUT out_role text, OUT out_scope text, OUT out_permission text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  SELECT a.out_user_id, a.out_role, a.out_scope, a.out_permission
    INTO out_user_id, out_role, out_scope, out_permission
    FROM auth_authorize(p_token_hash, p_permission, p_scope, p_recent_seconds) a;
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  auth_authorize(bytea, text, text, integer),
  auth_check_permission(bytea, text, text, integer)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_check_permission(bytea, text, text, integer) TO megagrupos_app_admin;
--> statement-breakpoint

-- 9. Ownership: the definer owns the new functions (CREATE is lent for the change only).
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_authorize(bytea, text, text, integer) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION auth_check_permission(bytea, text, text, integer) OWNER TO megagrupos_definer;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
