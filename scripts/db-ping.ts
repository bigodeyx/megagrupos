import { describeDatabase, getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";

loadLocalEnv();

try {
  const url = getDatabaseUrl();
  const pool = createPool(url);
  try {
    const info = await pool.query<{ version: string; listen: string }>(
      "SELECT version() AS version, current_setting('listen_addresses') AS listen",
    );
    const extensions = await pool.query<{ extname: string }>(
      "SELECT extname FROM pg_extension ORDER BY extname",
    );
    const row = info.rows[0];
    console.log(`Connected: ${describeDatabase(url)}`);
    console.log(`Server: ${row?.version}`);
    console.log(`listen_addresses: ${row?.listen}`);
    console.log(`Extensions: ${extensions.rows.map((r) => r.extname).join(", ")}`);
    if (!["localhost", "127.0.0.1", "::1"].includes(row?.listen ?? "")) {
      console.warn("WARNING: the server is not restricted to local connections.");
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error("Ping failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
