import { describeDatabase, loadLocalEnv } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";

// One-time, idempotent bootstrap of the cluster-wide roles, for environments where the migration
// runner may not create roles (for example a local megagrupos_migrator without CREATEROLE).
// It needs an ADMINISTRATOR connection in DATABASE_ADMIN_URL (never stored in the repository):
// the roles are created NOLOGIN with no privileges; an operator enables login and sets the
// passwords outside the repository when the time comes. Nothing is dropped, nothing is granted
// on any table; existing roles are left as they are.
loadLocalEnv();

const raw = process.env.DATABASE_ADMIN_URL?.trim();
if (!raw) {
  console.error("DATABASE_ADMIN_URL is not set (administrator connection, local host only).");
  process.exit(1);
}
const url = new URL(raw);
if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
  console.error("Refusing a non-local administrator connection.");
  process.exit(1);
}
const migrator = process.env.MIGRATOR_ROLE?.trim() || "megagrupos_migrator";

const pool = createPool(url);
try {
  for (const role of [
    "megagrupos_definer",
    "megagrupos_app_public",
    "megagrupos_app_admin",
    "megagrupos_auth_verifier",
    "megagrupos_chain_exporter",
  ]) {
    const exists = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.rowCount === 0) {
      await pool.query(
        `CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`,
      );
      console.log(`created role ${role}`);
    } else {
      console.log(`role ${role} already exists`);
    }
  }
  // The migration runner hands the definer functions to megagrupos_definer, which needs the right
  // to SET ROLE to it. No inherited privileges: membership gives nothing but that one right.
  await pool.query(`GRANT "megagrupos_definer" TO "${migrator}" WITH INHERIT FALSE, SET TRUE`);
  console.log(`${migrator} may SET ROLE megagrupos_definer (no inherited privileges)`);
  console.log(`done on ${describeDatabase(url)}`);
} catch (error) {
  console.error("Role bootstrap failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await pool.end();
}
