-- Public submission entry point. The public role gets ONE function and no table access: it can
-- only add a pending submission. The answer never says whether a link is listed or already waiting.

CREATE TABLE submission_rate (
  ip_hash bytea NOT NULL CHECK (octet_length(ip_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX submission_rate_ip_idx ON submission_rate (ip_hash, created_at);
--> statement-breakpoint
REVOKE ALL ON submission_rate FROM PUBLIC;
--> statement-breakpoint
-- Serialises submissions. A row lock, not an advisory lock: a login without rights on this table
-- cannot hold it.
CREATE TABLE submission_gate (only_row boolean PRIMARY KEY CHECK (only_row));
--> statement-breakpoint
INSERT INTO submission_gate VALUES (true);
--> statement-breakpoint
REVOKE ALL ON submission_gate FROM PUBLIC;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO megagrupos_definer;
--> statement-breakpoint
SET ROLE megagrupos_definer;
--> statement-breakpoint
-- Retention (docs/DATA-RETENTION.md). No arguments: the periods cannot be chosen by the caller.
CREATE FUNCTION public_submission_retention()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  DELETE FROM submission_rate WHERE created_at < now() - interval '1 day';
  DELETE FROM submissions WHERE status = 'received' AND created_at < now() - interval '90 days';
  UPDATE submissions SET contact = NULL, contact_purged_at = now()
   WHERE status <> 'received' AND contact_purged_at IS NULL
     AND reviewed_at < now() - interval '30 days';
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public_submission_retention() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public_submission_retention() TO megagrupos_app_public;
--> statement-breakpoint
CREATE FUNCTION public_submit_community(
  p_type text, p_title text, p_description text, p_raw_url text, p_username text, p_url text,
  p_category text, p_contact text, p_ip_hash bytea)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  -- The limits below need each statement to see what the previous lock holder committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'read committed required' USING ERRCODE = '25001';
  END IF;
  -- One submission at a time, so the limits below cannot be raced.
  PERFORM 1 FROM submission_gate FOR UPDATE;
  PERFORM public_submission_retention();
  IF (SELECT count(*) FROM submission_rate
       WHERE ip_hash = p_ip_hash AND created_at > now() - interval '1 hour') >= 5
     -- One address cannot keep the shared cap busy all day.
     OR (SELECT count(*) FROM submission_rate WHERE ip_hash = p_ip_hash) >= 10 THEN
    RETURN 'rate_limited';
  END IF;
  -- Holds even if the address is wrong or the database login leaks.
  IF (SELECT count(*) FROM submission_rate WHERE created_at > now() - interval '1 hour') >= 30 THEN
    RETURN 'rate_limited';
  END IF;
  IF (SELECT count(*) FROM submissions WHERE status = 'received') >= 500 THEN
    RETURN 'queue_full';
  END IF;
  INSERT INTO submission_rate (ip_hash) VALUES (p_ip_hash);
  IF EXISTS (SELECT 1 FROM communities WHERE normalized_telegram_url = p_url)
     OR EXISTS (SELECT 1 FROM submissions
                 WHERE normalized_telegram_url = p_url AND status = 'received') THEN
    RETURN 'received';
  END IF;
  INSERT INTO submissions (type, title, description, raw_telegram_url, telegram_username,
    normalized_telegram_url, language, proposed_age_rating, suggested_category_name, contact)
  VALUES (p_type, p_title, p_description, p_raw_url, p_username, p_url, 'pt-BR', 'general',
    p_category, p_contact)
  ON CONFLICT DO NOTHING;
  RETURN 'received';
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  public_submit_community(text, text, text, text, text, text, text, text, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  public_submit_community(text, text, text, text, text, text, text, text, bytea)
  TO megagrupos_app_public;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM megagrupos_definer;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON submission_rate TO megagrupos_definer;
--> statement-breakpoint
-- UPDATE is what a row lock requires.
GRANT SELECT, UPDATE ON submission_gate TO megagrupos_definer;
--> statement-breakpoint
-- Retention: delete expired pending rows and blank old contacts, still without reading them.
GRANT DELETE, SELECT (reviewed_at, contact_purged_at), UPDATE (contact, contact_purged_at)
  ON submissions TO megagrupos_definer;
--> statement-breakpoint
-- The definer may write these columns on insert; it still cannot read raw_telegram_url or contact.
GRANT INSERT (type, title, description, raw_telegram_url, telegram_username, normalized_telegram_url,
              language, proposed_age_rating, suggested_category_name, contact)
  ON submissions TO megagrupos_definer;
