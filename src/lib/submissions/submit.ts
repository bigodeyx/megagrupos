import { Pool } from "pg";
import type { SubmissionConfig } from "./config.ts";
import type { Submission } from "./input.ts";

export type SubmitOutcome = "received" | "rate_limited" | "queue_full";

/** Short limits: a slow or locked database must not pile up requests. */
export const POOL_LIMITS = {
  max: 3,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 5_000,
  query_timeout: 6_000,
  lock_timeout: 3_000,
  idle_in_transaction_session_timeout: 5_000,
};

/**
 * True only for a login that can do nothing but what the public role does. Refuses the migrator,
 * the administrative roles and anything with rights on a table.
 */
export async function isRestrictedRole(pool: Pick<Pool, "query">): Promise<boolean> {
  const result = await pool.query<{ ok: boolean }>(`
    SELECT NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication)
       AND pg_has_role(current_user, 'megagrupos_app_public', 'USAGE')
       AND NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                        WHERE m.member = r.oid AND g.rolname <> 'megagrupos_app_public')
       AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = 'public' AND c.relkind = 'r'
                          AND (has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
                            OR has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE')))
       AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                        WHERE n.nspname = 'public' AND p.prosecdef
                          AND p.proname NOT IN ('public_submit_community', 'public_submission_retention')
                          AND has_function_privilege(p.oid, 'EXECUTE'))
       AND NOT has_schema_privilege('public', 'CREATE') AS ok
      FROM pg_roles r WHERE r.rolname = current_user`);
  return result.rows[0]?.ok === true;
}

let shared: Promise<Pool> | undefined;

async function connect(databaseUrl: string): Promise<Pool> {
  const pool = new Pool({ connectionString: databaseUrl, ...POOL_LIMITS });
  pool.on("error", () => console.error("submission database connection error"));
  if (await isRestrictedRole(pool)) return pool;
  await pool.end();
  throw new Error("the submission database login is not restricted to the public role");
}

export async function saveSubmission(
  config: SubmissionConfig,
  input: Submission,
  ipHash: Buffer,
): Promise<SubmitOutcome> {
  shared ??= connect(config.databaseUrl).catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  const pool = await shared;
  const result = await pool.query<{ outcome: SubmitOutcome }>(
    "SELECT public_submit_community($1,$2,$3,$4,$5,$6,$7,$8,$9) AS outcome",
    [
      input.type,
      input.title,
      input.description,
      input.rawUrl,
      input.username,
      input.url,
      input.category,
      input.contact,
      ipHash,
    ],
  );
  return (result.rows[0] as { outcome: SubmitOutcome }).outcome;
}
