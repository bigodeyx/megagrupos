import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { withDatabaseName } from "../../src/db/config.ts";
import { baseDatabaseUrl } from "./helpers.ts";

/**
 * Real PostgreSQL logins for the privilege tests. The application roles are NOLOGIN in the
 * migration (an operator enables login outside the repository), so each test file creates its own
 * throwaway login role that is a plain member of the role under test and nothing else, connects
 * with it and drops it afterwards. It needs a connection allowed to CREATE ROLE (CI: the service
 * superuser). Locally, without that right, the privilege tests are skipped; CI refuses to skip.
 */
export type TestRoleName =
  | "megagrupos_app_public"
  | "megagrupos_app_admin"
  | "megagrupos_auth_verifier"
  | "megagrupos_chain_exporter";

export async function canCreateRoles(admin: Pool): Promise<boolean> {
  const result = await admin.query<{ ok: boolean }>(
    "SELECT rolsuper OR rolcreaterole AS ok FROM pg_roles WHERE rolname = current_user",
  );
  const ok = result.rows[0]?.ok === true;
  if (!ok && process.env.CI === "true") {
    throw new Error("the privilege tests must run in CI: the connection cannot create roles");
  }
  return ok;
}

export interface LoginRole {
  name: string;
  /** Connection URL of this login (disposable database, synthetic password). */
  url: string;
  pool: Pool;
  /** Closes the pool and drops the role. */
  drop: () => Promise<void>;
}

export async function createLoginRole(
  admin: Pool,
  databaseName: string,
  memberOf: TestRoleName | null,
): Promise<LoginRole> {
  const name = `megagrupos_t_login_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(18).toString("hex");
  const membership = memberOf ? ` IN ROLE "${memberOf}"` : "";
  await admin.query(
    `CREATE ROLE "${name}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE${membership}`,
  );
  const url = withDatabaseName(baseDatabaseUrl(), databaseName);
  url.username = name;
  url.password = password;
  const pool = new Pool({ connectionString: url.href, max: 3 });
  pool.on("error", () => undefined);
  let dropped = false;
  return {
    name,
    url: url.href,
    pool,
    drop: async () => {
      if (dropped) return;
      dropped = true;
      await pool.end().catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${name}"`);
    },
  };
}
