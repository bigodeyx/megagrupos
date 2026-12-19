-- Extensions required by the Portuguese text search plan (docs/STAGE-2-DATABASE-PLAN.md, section 6).
-- Both are trusted extensions: the database owner can create them without superuser rights.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;
