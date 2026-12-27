-- TEST ONLY, never a migration: history of the experimental moderator steps, whose names are not
-- authenticated. The panel will use the official permissions and `moderation_events` instead.
CREATE TABLE adult_report_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id bigint NOT NULL REFERENCES reports (id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('take', 'uphold', 'propose_restore', 'restore')),
  moderator text NOT NULL CHECK (char_length(btrim(moderator)) BETWEEN 1 AND 60),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER adult_report_history_append_only
  BEFORE UPDATE OR DELETE ON adult_report_history
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();
