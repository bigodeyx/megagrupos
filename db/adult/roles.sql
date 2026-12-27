-- Least privilege. `adult_web` is what the site uses: it files reports and reads what must be
-- hidden, never the text or the contact of a report. `adult_moderator` reads everything and decides,
-- but cannot delete. Neither can create or drop anything. Passwords are set by hand afterwards
-- (psql: \password adult_web) and never written here.
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'adult_web') THEN
    CREATE ROLE adult_web LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'adult_moderator') THEN
    CREATE ROLE adult_moderator LOGIN;
  END IF;
END
$do$;

REVOKE ALL ON ALL TABLES IN SCHEMA adult FROM adult_web, adult_moderator;
GRANT USAGE ON SCHEMA adult TO adult_web, adult_moderator;

GRANT SELECT (id, protocol, slug, reason, status, priority, suspends, flag, reporter_hash,
  created_at, alerted_at) ON adult.reports TO adult_web;
GRANT INSERT (protocol, slug, reason, details, contact, priority, suspends, flag, reporter_hash)
  ON adult.reports TO adult_web;
GRANT UPDATE (reporter_hash, alerted_at) ON adult.reports TO adult_web;

GRANT SELECT ON adult.reports, adult.report_history TO adult_moderator;
-- pg_dump also reads the sequences.
GRANT SELECT ON ALL SEQUENCES IN SCHEMA adult TO adult_moderator;
GRANT UPDATE (status) ON adult.reports TO adult_moderator;
GRANT INSERT (report_id, action, moderator, note) ON adult.report_history TO adult_moderator;
