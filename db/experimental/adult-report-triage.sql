-- EXPERIMENTAL, not a migration and not in the Drizzle journal. Applied only to disposable test
-- databases (src/lib/adult/store-pg.ts refuses any other). It adds to the existing `reports` table
-- what triage needs; it becomes a numbered migration, with roles and grants, when integrated
-- (docs/ADULT-INTEGRATION.md).
CREATE TABLE IF NOT EXISTS adult_report_triage (
  report_id bigint PRIMARY KEY REFERENCES reports (id) ON DELETE RESTRICT,
  protocol text NOT NULL UNIQUE,
  ui_reason text NOT NULL
    CHECK (ui_reason IN ('minor', 'intimate', 'exploitation', 'illegal', 'copyright', 'rating', 'other')),
  priority smallint NOT NULL CHECK (priority BETWEEN 1 AND 6),
  suspends boolean NOT NULL,
  flag text CHECK (flag IN ('burst', 'limit')),
  -- HMAC of the address, for the limits only; emptied after 24 hours.
  reporter_hash bytea
);

-- Audit trail of the moderators' steps. Append-only.
CREATE TABLE IF NOT EXISTS adult_report_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id bigint NOT NULL REFERENCES reports (id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('take', 'uphold', 'propose_restore', 'restore')),
  moderator text NOT NULL CHECK (char_length(btrim(moderator)) BETWEEN 1 AND 60),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE TRIGGER adult_report_history_append_only
  BEFORE UPDATE OR DELETE ON adult_report_history
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();
