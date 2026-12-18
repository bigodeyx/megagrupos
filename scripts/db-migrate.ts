import { describeDatabase, getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";
import { createDb, createPool } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";

loadLocalEnv();

try {
  const url = getDatabaseUrl();
  const pool = createPool(url);
  try {
    await runMigrations(createDb(pool));
    console.log(`Migrations applied to ${describeDatabase(url)}`);
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error("Migration failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
