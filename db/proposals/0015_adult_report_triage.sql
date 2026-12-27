-- PROPOSED migration 0015. NOT in drizzle/meta/_journal.json: `db:migrate` never runs it. It is
-- applied only to disposable test databases. See docs/ADULT-INTEGRATION.md for the numbering, the
-- review it still needs and how it becomes a real migration.
CREATE TABLE adult_report_triage (
  report_id bigint PRIMARY KEY REFERENCES reports (id) ON DELETE RESTRICT,
  protocol text NOT NULL UNIQUE CHECK (protocol ~ '^[0-9A-F]{8}$'),
  ui_reason text NOT NULL
    CHECK (ui_reason IN ('minor', 'intimate', 'exploitation', 'illegal', 'copyright', 'rating', 'other')),
  priority smallint NOT NULL CHECK (priority BETWEEN 1 AND 6),
  suspends boolean NOT NULL,
  flag text CHECK (flag IN ('burst', 'limit')),
  -- HMAC of a trusted address, for the limits only; emptied after 24 hours.
  reporter_hash bytea
);
CREATE INDEX adult_report_triage_reporter_idx ON adult_report_triage (reporter_hash)
  WHERE reporter_hash IS NOT NULL;

-- The only way the public role files an adult report: validation and limits in one transaction.
CREATE FUNCTION adult_file_report(
  p_slug text, p_ui_reason text, p_details text, p_contact text, p_reporter bytea
) RETURNS TABLE (out_protocol text, out_refused boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_community bigint;
  v_report bigint;
  v_protocol text;
  v_severe boolean := p_ui_reason IN ('minor', 'intimate', 'exploitation', 'illegal');
  v_reason text;
  v_priority smallint;
  v_suspends boolean;
  v_flag text;
  v_other int := 0;
  v_grave int := 0;
  v_taken int := 0;
  v_already boolean := false;
BEGIN
  SELECT CASE p_ui_reason WHEN 'minor' THEN 'minors' WHEN 'intimate' THEN 'non_consensual_intimate'
      WHEN 'exploitation' THEN 'illegal' WHEN 'illegal' THEN 'illegal' WHEN 'copyright' THEN 'copyright'
      WHEN 'rating' THEN 'wrong_age_rating' WHEN 'other' THEN 'other' END,
    CASE p_ui_reason WHEN 'minor' THEN 1 WHEN 'intimate' THEN 2 WHEN 'exploitation' THEN 2
      WHEN 'illegal' THEN 3 WHEN 'rating' THEN 4 WHEN 'copyright' THEN 5 ELSE 6 END
    INTO v_reason, v_priority;
  SELECT c.id INTO v_community FROM communities c WHERE c.slug = p_slug AND c.age_rating = 'adult';
  IF v_reason IS NULL OR v_community IS NULL THEN
    RAISE EXCEPTION 'unknown adult community or reason' USING ERRCODE = '22023';
  END IF;

  IF p_reporter IS NOT NULL THEN
    -- One report of an address at a time, so the limits cannot be raced.
    PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_reporter, 'hex'), 0));
    UPDATE adult_report_triage t SET reporter_hash = NULL FROM reports r
     WHERE r.id = t.report_id AND t.reporter_hash IS NOT NULL
       AND r.created_at < now() - interval '24 hours';
    SELECT t.protocol INTO v_protocol FROM adult_report_triage t JOIN reports r ON r.id = t.report_id
     WHERE t.reporter_hash = p_reporter AND r.community_id = v_community
       AND t.ui_reason = p_ui_reason AND r.status IN ('open', 'reviewing')
     LIMIT 1;
    IF v_protocol IS NOT NULL THEN
      RETURN QUERY SELECT v_protocol, false;
      RETURN;
    END IF;
    SELECT count(*) FILTER (WHERE t.ui_reason IN ('copyright', 'rating', 'other')),
        count(*) FILTER (WHERE t.ui_reason IN ('minor', 'intimate', 'exploitation', 'illegal')),
        count(DISTINCT r.community_id) FILTER (WHERE t.suspends),
        coalesce(bool_or(t.suspends AND r.community_id = v_community), false)
      INTO v_other, v_grave, v_taken, v_already
      FROM adult_report_triage t JOIN reports r ON r.id = t.report_id
     WHERE t.reporter_hash = p_reporter;
  END IF;

  IF NOT v_severe AND v_other >= 10 THEN
    RETURN QUERY SELECT NULL::text, true;
    RETURN;
  END IF;
  -- Potentially illegal content goes down at once. Reports of a minor are outside every limit.
  v_suspends := v_severe
    AND NOT (p_reporter IS NOT NULL AND p_ui_reason <> 'minor' AND NOT v_already AND v_taken >= 5);
  v_flag := CASE WHEN v_severe AND NOT v_suspends THEN 'limit'
                 WHEN v_severe AND v_grave + 1 >= 3 THEN 'burst' END;

  INSERT INTO reports (community_id, reason, details, reporter_contact)
  VALUES (v_community, v_reason, nullif(p_details, ''), nullif(p_contact, ''))
  RETURNING id INTO v_report;
  v_protocol := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
  INSERT INTO adult_report_triage
    (report_id, protocol, ui_reason, priority, suspends, flag, reporter_hash)
  VALUES (v_report, v_protocol, p_ui_reason, v_priority, v_suspends, v_flag, p_reporter);
  RETURN QUERY SELECT v_protocol, false;
END
$fn$;

-- What must not be shown. Derived: a report never changes communities.status.
CREATE VIEW adult_hidden_communities WITH (security_barrier) AS
  SELECT DISTINCT c.slug FROM reports r
    JOIN adult_report_triage t ON t.report_id = r.id
    JOIN communities c ON c.id = r.community_id
   WHERE r.status = 'actioned' OR (t.suspends AND r.status <> 'dismissed');

REVOKE ALL ON FUNCTION adult_file_report(text, text, text, text, bytea) FROM PUBLIC;
ALTER FUNCTION adult_file_report(text, text, text, text, bytea) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION adult_file_report(text, text, text, text, bytea) TO megagrupos_app_public;
GRANT SELECT, INSERT, UPDATE (reporter_hash) ON adult_report_triage TO megagrupos_definer;
GRANT SELECT (id, slug, age_rating) ON communities TO megagrupos_definer;
GRANT SELECT (id, community_id, reason, status, created_at) ON reports TO megagrupos_definer;
GRANT INSERT (community_id, reason, details, reporter_contact) ON reports TO megagrupos_definer;
GRANT SELECT ON adult_report_triage TO megagrupos_app_admin;
GRANT SELECT ON adult_hidden_communities TO megagrupos_app_public, megagrupos_app_admin;
