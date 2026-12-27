-- Undoes proposed migration 0015. Refuses while there are triage records: the reports themselves
-- stay (legal holds), but their protocol and priority would be lost.
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM adult_report_triage) THEN
    RAISE EXCEPTION 'adult_report_triage holds records; export them before reverting';
  END IF;
END
$do$;
DROP VIEW adult_hidden_communities;
DROP FUNCTION adult_file_report(text, text, text, text, bytea);
DROP TABLE adult_report_triage;
