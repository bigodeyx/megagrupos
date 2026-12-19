-- Catalog integrity (PR 2b). Additive only: no table, column or data is dropped or rewritten.
-- Hand-written SQL, because drizzle-kit does not model DEFERRABLE constraints or triggers.
-- Expected behaviours are covered by tests/integration/catalog-*.test.ts.

-- 1. Deferrable composite keys: a community can be reclassified (general <-> adult) together with
--    its categories inside ONE transaction; the age-scope check runs at COMMIT.
ALTER TABLE "community_categories" ALTER CONSTRAINT "community_categories_community_fk" DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "community_categories" ALTER CONSTRAINT "community_categories_category_fk" DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint

-- 2. updated_at maintained by the database whenever a row really changes.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW IS DISTINCT FROM OLD THEN
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER communities_set_updated_at BEFORE UPDATE ON "communities"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER categories_set_updated_at BEFORE UPDATE ON "categories"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

-- 3. Category tree: at most two levels (a root and its subcategories). A global advisory lock
--    serialises hierarchy changes, so two concurrent moves cannot jointly build a third level.
CREATE FUNCTION enforce_category_depth() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('categories:hierarchy', 0));
  IF EXISTS (SELECT 1 FROM categories WHERE id = NEW.parent_id AND parent_id IS NOT NULL) THEN
    RAISE EXCEPTION 'category parent must be a root category (at most two levels)'
      USING ERRCODE = '23514', CONSTRAINT = 'categories_max_depth';
  END IF;
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM categories WHERE parent_id = NEW.id) THEN
    RAISE EXCEPTION 'a category that has subcategories cannot become a subcategory'
      USING ERRCODE = '23514', CONSTRAINT = 'categories_max_depth';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER categories_enforce_depth BEFORE INSERT OR UPDATE OF parent_id ON "categories"
  FOR EACH ROW EXECUTE FUNCTION enforce_category_depth();
--> statement-breakpoint

-- 4. A published community has exactly one primary category, also under concurrency.
--    The check runs at COMMIT (deferred constraint triggers) and first locks the community row,
--    so concurrent transactions touching the same community are serialised; after the lock the
--    count sees whatever the other transaction has already committed.
CREATE FUNCTION assert_published_has_one_primary(target_id bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  current_status text;
  primaries integer;
BEGIN
  SELECT status INTO current_status FROM communities WHERE id = target_id FOR UPDATE;
  IF current_status = 'published' THEN
    SELECT count(*) INTO primaries FROM community_categories
      WHERE community_id = target_id AND is_primary;
    IF primaries <> 1 THEN
      RAISE EXCEPTION 'published community % must have exactly one primary category (has %)', target_id, primaries
        USING ERRCODE = '23514', CONSTRAINT = 'communities_published_one_primary_category';
    END IF;
  END IF;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION communities_check_primary() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  PERFORM assert_published_has_one_primary(NEW.id);
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION community_categories_check_primary() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    PERFORM assert_published_has_one_primary(NEW.community_id);
  END IF;
  IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR OLD.community_id IS DISTINCT FROM NEW.community_id) THEN
    PERFORM assert_published_has_one_primary(OLD.community_id);
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER communities_published_one_primary
  AFTER INSERT OR UPDATE OF status ON "communities"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION communities_check_primary();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER community_categories_published_one_primary
  AFTER INSERT OR UPDATE OR DELETE ON "community_categories"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION community_categories_check_primary();
--> statement-breakpoint

-- 5. Append-only history tables.
CREATE FUNCTION forbid_modification() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23001';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER moderation_events_append_only BEFORE UPDATE OR DELETE ON "moderation_events"
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE TRIGGER moderation_events_no_truncate BEFORE TRUNCATE ON "moderation_events"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE TRIGGER slug_redirects_append_only BEFORE UPDATE OR DELETE ON "slug_redirects"
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint
CREATE TRIGGER slug_redirects_no_truncate BEFORE TRUNCATE ON "slug_redirects"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_modification();
--> statement-breakpoint

-- 6. Live and historical slugs never collide. UNIQUE indexes cover live-vs-live and
--    historical-vs-historical; these triggers cover live-vs-historical, under one advisory lock
--    per (entity type, slug) so concurrent transactions are serialised on the same slug.
CREATE FUNCTION slug_lock(entity text, candidate text) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public
AS $fn$
  SELECT pg_advisory_xact_lock(hashtextextended('slug:' || entity || ':' || candidate, 0));
$fn$;
--> statement-breakpoint
CREATE FUNCTION communities_guard_slug() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.slug = OLD.slug THEN
    RETURN NEW;
  END IF;
  PERFORM slug_lock('community', NEW.slug);
  IF EXISTS (SELECT 1 FROM slug_redirects WHERE entity_type = 'community' AND old_slug = NEW.slug) THEN
    RAISE EXCEPTION 'slug "%" was used before and cannot be reused', NEW.slug
      USING ERRCODE = '23505', CONSTRAINT = 'communities_slug_was_used';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION categories_guard_slug() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.slug = OLD.slug THEN
    RETURN NEW;
  END IF;
  PERFORM slug_lock('category', NEW.slug);
  IF EXISTS (SELECT 1 FROM slug_redirects WHERE entity_type = 'category' AND old_slug = NEW.slug) THEN
    RAISE EXCEPTION 'slug "%" was used before and cannot be reused', NEW.slug
      USING ERRCODE = '23505', CONSTRAINT = 'categories_slug_was_used';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION slug_redirects_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  PERFORM slug_lock(NEW.entity_type, NEW.old_slug);
  IF (NEW.entity_type = 'community' AND EXISTS (SELECT 1 FROM communities WHERE slug = NEW.old_slug))
     OR (NEW.entity_type = 'category' AND EXISTS (SELECT 1 FROM categories WHERE slug = NEW.old_slug)) THEN
    RAISE EXCEPTION 'slug "%" is in use and cannot become a redirect', NEW.old_slug
      USING ERRCODE = '23505', CONSTRAINT = 'slug_redirects_slug_is_live';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
-- Renaming records the old slug automatically, so history cannot be forgotten by the application.
CREATE FUNCTION communities_record_old_slug() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  INSERT INTO slug_redirects (entity_type, community_id, old_slug) VALUES ('community', NEW.id, OLD.slug);
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION categories_record_old_slug() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  INSERT INTO slug_redirects (entity_type, category_id, old_slug) VALUES ('category', NEW.id, OLD.slug);
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER communities_guard_slug BEFORE INSERT OR UPDATE OF slug ON "communities"
  FOR EACH ROW EXECUTE FUNCTION communities_guard_slug();
--> statement-breakpoint
CREATE TRIGGER categories_guard_slug BEFORE INSERT OR UPDATE OF slug ON "categories"
  FOR EACH ROW EXECUTE FUNCTION categories_guard_slug();
--> statement-breakpoint
CREATE TRIGGER slug_redirects_guard BEFORE INSERT ON "slug_redirects"
  FOR EACH ROW EXECUTE FUNCTION slug_redirects_guard();
--> statement-breakpoint
CREATE TRIGGER communities_record_old_slug AFTER UPDATE OF slug ON "communities"
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug) EXECUTE FUNCTION communities_record_old_slug();
--> statement-breakpoint
CREATE TRIGGER categories_record_old_slug AFTER UPDATE OF slug ON "categories"
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug) EXECUTE FUNCTION categories_record_old_slug();
