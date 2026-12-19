-- Stage S1 (security plan, sections 6.1 to 6.4): least-privilege roles, public views, restricted
-- grants, automatic legal hold and fail-closed SECURITY DEFINER entry points.
-- Additive: no table is altered, no data is touched. Applied only by an explicit db:migrate.
--
-- Ownership model (documented in docs/STAGE-5-SECURITY-PLAN.md, section 6.1):
--   * the role that runs the migrations (megagrupos_migrator) owns tables, views, sequences,
--     triggers and trigger functions;
--   * megagrupos_definer (NOLOGIN) owns ONLY the SECURITY DEFINER functions created here;
--   * megagrupos_app_public and megagrupos_app_admin (NOLOGIN here; an operator enables login
--     and sets the password outside the repository) own nothing and cannot create or alter anything.

-- 1. Roles. They are cluster-wide: created when the migration runner is allowed to, otherwise they
--    must exist already (pnpm db:roles). Existing roles must have no dangerous attribute.
DO $roles$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['megagrupos_definer', 'megagrupos_app_public', 'megagrupos_app_admin'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format(
          'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT',
          r
        );
      EXCEPTION
        WHEN duplicate_object OR unique_violation THEN
          NULL; -- created concurrently by another migration run
        WHEN insufficient_privilege THEN
          RAISE EXCEPTION 'role % does not exist and this role cannot create it: run "pnpm db:roles" with an administrator connection first', r
            USING ERRCODE = '42501';
      END;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_roles
       WHERE rolname = r
         AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) THEN
      RAISE EXCEPTION 'role % has a privileged attribute; refusing to continue', r USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- The application roles must never be able to become the owner or the definer.
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
     WHERE g.rolname IN ('megagrupos_definer', 'megagrupos_app_public', 'megagrupos_app_admin')
       AND u.rolname IN ('megagrupos_app_public', 'megagrupos_app_admin')
  ) OR EXISTS (
    SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
     WHERE u.rolname IN ('megagrupos_app_public', 'megagrupos_app_admin', 'megagrupos_definer')
  ) THEN
    RAISE EXCEPTION 'the application and definer roles must not be members of any role' USING ERRCODE = '42501';
  END IF;
END
$roles$;
--> statement-breakpoint

-- 2. Nothing is open by default: no PUBLIC rights on the schema, no temporary objects (a temporary
--    table could shadow a real one inside a SECURITY DEFINER call), future objects start closed.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO megagrupos_definer, megagrupos_app_public, megagrupos_app_admin;
--> statement-breakpoint
DO $temp$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$temp$;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
--> statement-breakpoint
-- The pure helpers used inside the integrity triggers stay callable by the definer (future
-- moderation functions run the triggers as the definer).
GRANT EXECUTE ON FUNCTION
  community_status_transition_allowed(text, text),
  submission_status_transition_allowed(text, text),
  report_status_transition_allowed(text, text),
  moderation_action_for_change(text, text, text)
TO megagrupos_definer;
--> statement-breakpoint

-- 3. Legal hold is assigned by the database, never by the client: grave reasons are born held,
--    every other report is born without a hold, whatever the INSERT says. The CHECK
--    reports_grave_reason_has_legal_hold and the release block of 0005 stay as they are.
CREATE FUNCTION reports_assign_legal_hold() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  NEW.legal_hold := NEW.reason IN ('illegal', 'minors', 'non_consensual_intimate');
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER reports_assign_legal_hold BEFORE INSERT ON "reports"
  FOR EACH ROW EXECUTE FUNCTION reports_assign_legal_hold();
--> statement-breakpoint

-- 4. Public views: only published, general, non-synthetic communities and the general categories,
--    redirects and links that belong to them (P1: nothing adult can appear, whatever the slug).
--    The views run with the owner's rights, so the application roles need no table access.
CREATE VIEW public_communities WITH (security_barrier = true) AS
SELECT c.id, c.slug, c.type, c.title, c.description, c.language, c.telegram_username,
       c.normalized_telegram_url, c.age_rating, c.index_policy, c.verification_status,
       c.last_verified_at, c.members_count, c.members_count_at, c.published_at, c.updated_at
  FROM communities c
 WHERE c.status = 'published' AND c.age_rating = 'general' AND NOT c.is_synthetic;
--> statement-breakpoint
CREATE VIEW public_categories WITH (security_barrier = true) AS
SELECT g.id, g.slug, g.name, g.description, g.parent_id, g.position, g.index_policy,
       g.meta_title, g.meta_description, g.h1, g.intro_text, g.updated_at
  FROM categories g
 WHERE g.status = 'published' AND g.age_scope = 'general';
--> statement-breakpoint
CREATE VIEW public_community_categories WITH (security_barrier = true) AS
SELECT cc.community_id, cc.category_id, cc.is_primary
  FROM community_categories cc
  JOIN public_communities pc ON pc.id = cc.community_id
  JOIN public_categories pg ON pg.id = cc.category_id;
--> statement-breakpoint
CREATE VIEW public_slug_redirects WITH (security_barrier = true) AS
SELECT 'community'::text AS entity_type, sr.old_slug, pc.slug AS current_slug
  FROM slug_redirects sr
  JOIN public_communities pc ON pc.id = sr.community_id
 WHERE sr.entity_type = 'community'
UNION ALL
SELECT 'category'::text, sr.old_slug, pg.slug
  FROM slug_redirects sr
  JOIN public_categories pg ON pg.id = sr.category_id
 WHERE sr.entity_type = 'category';
--> statement-breakpoint
GRANT SELECT ON public_communities, public_categories, public_community_categories, public_slug_redirects
  TO megagrupos_app_public, megagrupos_app_admin;
--> statement-breakpoint

-- 5. Restricted table grants for the public role: it can only add a submission or a report, with
--    explicit columns (never status, review fields, community link or legal hold). The few SELECT
--    columns are what the insert-time guards and RETURNING need; no contact or text is readable.
GRANT INSERT (type, title, description, raw_telegram_url, telegram_username, normalized_telegram_url,
              language, proposed_age_rating, suggested_category_name, contact)
  ON submissions TO megagrupos_app_public;
--> statement-breakpoint
GRANT SELECT (id, status) ON submissions TO megagrupos_app_public;
--> statement-breakpoint
GRANT INSERT (submission_id, category_id) ON submission_categories TO megagrupos_app_public;
--> statement-breakpoint
GRANT SELECT (submission_id) ON submission_categories TO megagrupos_app_public;
--> statement-breakpoint
GRANT INSERT (community_id, reason, details, reporter_contact) ON reports TO megagrupos_app_public;
--> statement-breakpoint
GRANT SELECT (id) ON reports TO megagrupos_app_public;
--> statement-breakpoint

-- 6. Moderation entry points: SECURITY DEFINER, owned by megagrupos_definer, search_path pinned
--    (pg_temp last), EXECUTE for nobody. They fail closed: authentication, RBAC and trustworthy
--    authorship do not exist yet (stages S2 to S4), so no actor is accepted as real, and a null or
--    forged actor is never an identity. S4 replaces these bodies; nothing here writes data.
CREATE FUNCTION assert_human_actor_authenticated() RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'human moderation is disabled: authentication, RBAC and trustworthy authorship are not implemented'
    USING ERRCODE = '42501', HINT = 'security stages S2 to S4';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_decide_submission(session_token text, submission_id bigint, decision text, reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  PERFORM assert_human_actor_authenticated();
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_resolve_report(session_token text, report_id bigint, outcome text, note text, suspend_community boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  PERFORM assert_human_actor_authenticated();
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_change_community_status(session_token text, community_id bigint, to_status text, reason_code text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  PERFORM assert_human_actor_authenticated();
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION moderation_record_verification(session_token text, community_id bigint, outcome text, method text, evidence_summary text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  PERFORM assert_human_actor_authenticated();
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  assert_human_actor_authenticated(),
  moderation_decide_submission(text, bigint, text, text),
  moderation_resolve_report(text, bigint, text, text, boolean),
  moderation_change_community_status(text, bigint, text, text),
  moderation_record_verification(text, bigint, text, text, text)
FROM PUBLIC;
--> statement-breakpoint
-- Hand the definer functions to megagrupos_definer. CREATE on the schema is lent for the
-- ownership change only and taken back immediately.
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION assert_human_actor_authenticated() OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_decide_submission(text, bigint, text, text) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_resolve_report(text, bigint, text, text, boolean) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_change_community_status(text, bigint, text, text) OWNER TO megagrupos_definer;
--> statement-breakpoint
ALTER FUNCTION moderation_record_verification(text, bigint, text, text, text) OWNER TO megagrupos_definer;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
