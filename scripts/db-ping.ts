import {
  describeDatabase,
  getDatabaseUrl,
  isLocalOnlyListenAddresses,
  loadLocalEnv,
} from "../src/db/config.ts";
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
    const listen = row?.listen ?? "";
    console.log(`Connected: ${describeDatabase(url)}`);
    console.log(`Server: ${row?.version}`);
    console.log(`listen_addresses: ${listen}`);
    console.log(`Extensions: ${extensions.rows.map((r) => r.extname).join(", ")}`);

    if (!isLocalOnlyListenAddresses(listen)) {
      console.error(
        `ERROR: listen_addresses is "${listen}", but the local database must only listen on localhost.`,
      );
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error("Ping failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
