-- Reports of the adult section. Self-contained on purpose: any PostgreSQL, no roles, no dependency
-- on the migrations of the general catalogue. Applied explicitly with `pnpm adult:reports init`,
-- never at build or start. The listing itself lives in data/adult-catalog.json.
CREATE TABLE IF NOT EXISTS adult_reports (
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
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS adult_reports_status_idx ON adult_reports (status, priority, created_at);

-- Every step of a moderator. Append-only.
CREATE TABLE IF NOT EXISTS adult_report_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id bigint NOT NULL REFERENCES adult_reports (id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('take', 'uphold', 'propose_restore', 'restore')),
  moderator text NOT NULL CHECK (char_length(btrim(moderator)) BETWEEN 1 AND 60),
  note text NOT NULL CHECK (char_length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE FUNCTION adult_history_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'the report history is append-only';
END
$fn$;
CREATE OR REPLACE TRIGGER adult_report_history_append_only
  BEFORE UPDATE OR DELETE ON adult_report_history
  FOR EACH ROW EXECUTE FUNCTION adult_history_is_append_only();
