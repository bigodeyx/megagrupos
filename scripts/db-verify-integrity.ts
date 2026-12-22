import { readFileSync } from "node:fs";
import { describeDatabase, getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";
import { verifyChain } from "../src/db/chain.ts";
import {
  checkRules,
  collectSnapshot,
  diffSnapshots,
  type SchemaSnapshot,
} from "../src/db/integrity.ts";

// Read-only. Compares the database named by DATABASE_URL with db/schema-manifest.json and checks
// the ownership and membership rules. Exit code 1 on any difference. Run it after migrations,
// after every restore and after maintenance (docs/STAGE-5-SECURITY-PLAN.md, sections 6.4 and 8).
loadLocalEnv();

try {
  const url = getDatabaseUrl();
  const manifest = JSON.parse(
    readFileSync(new URL("../db/schema-manifest.json", import.meta.url), "utf8"),
  ) as SchemaSnapshot;
  const pool = createPool(url);
  try {
    const problems = [
      ...diffSnapshots(manifest, await collectSnapshot(pool)),
      ...(await checkRules(pool)),
      ...(await verifyChain(pool)),
    ];
    if (problems.length > 0) {
      console.error(`Integrity check FAILED for ${describeDatabase(url)}:`);
      for (const problem of problems) console.error(` - ${problem}`);
      process.exitCode = 1;
    } else {
      console.log(`Integrity check passed for ${describeDatabase(url)}`);
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(
    "Integrity check failed:",
    error instanceof Error ? error.message : "unknown error",
  );
  process.exitCode = 1;
}
