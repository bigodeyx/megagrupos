-- Reports of the adult section. Self-contained: any PostgreSQL, no dependency on the migrations of
-- the general catalogue. Applied with `pnpm adult:reports init` (administrator connection), never at
-- build or start. A schema of its own: hosted services that publish "public" as an API (Supabase)
-- do not expose it.
CREATE SCHEMA IF NOT EXISTS adult;
REVOKE ALL ON SCHEMA adult FROM PUBLIC;

CREATE TABLE IF NOT EXISTS adult.reports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  protocol text NOT NULL UNIQUE,
  slug text NOT NULL,
  reason text NOT NULL
    CHECK (reason IN ('minor', 'intimate', 'exploitation', 'illegal', 'copyright', 'rating', 'other')),
  details text NOT NULL CHECK (char_length(details) <= 1000),
  contact text NOT NULL CHECK (char_length(contact) <= 254),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'actioned', 'dismissed')),
  priority smallint NOT NULL CHECK (priority BETWEEN 1 AND 6),
  suspends boolean NOT NULL,
  flag text CHECK (flag IN ('burst', 'limit')),
  -- HMAC of a trusted address, for the limits only; emptied after 24 hours.
  reporter_hash bytea,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- When the moderator was told. Empty on a grave report means the notice failed.
  alerted_at timestamptz
);
CREATE INDEX IF NOT EXISTS adult_reports_status_idx ON adult.reports (status, priority, created_at);

-- Every decision of a moderator. Append-only.
CREATE TABLE IF NOT EXISTS adult.report_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id bigint NOT NULL REFERENCES adult.reports (id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('take', 'uphold', 'propose_restore', 'restore')),
  moderator text NOT NULL CHECK (char_length(btrim(moderator)) BETWEEN 1 AND 60),
  note text NOT NULL CHECK (char_length(note) <= 500),
  -- The database login that made the change, whatever name was typed.
  db_user text NOT NULL DEFAULT current_user,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE FUNCTION adult.history_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'the report history is append-only';
END
$fn$;
CREATE OR REPLACE TRIGGER report_history_append_only
  BEFORE UPDATE OR DELETE ON adult.report_history
  FOR EACH ROW EXECUTE FUNCTION adult.history_is_append_only();
