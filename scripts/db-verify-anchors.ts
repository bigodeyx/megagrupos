import { readFileSync } from "node:fs";
import { describeDatabase, getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";
import { parseVerifyAnchorsArgs } from "../src/db/anchors-cli.ts";
import { createPool } from "../src/db/client.ts";
import {
  DirectorySink,
  loadPublicKeys,
  postgresChainSource,
  verifyAnchors,
  type AnchorSink,
} from "../src/db/anchors.ts";

// Read-only. Compares the signed external anchors with the moderation chain of the database. It is
// SEPARATE from db:verify-integrity (which only sees the database): this is the check that detects a
// complete rewrite, lost history or an old backup restored. It runs with its own credentials (the
// read-only chain exporter role) and its own variables, and never writes anywhere.
//
//   DATABASE_URL_ANCHOR       connection of megagrupos_chain_exporter (read-only functions only)
//   ANCHOR_SINK_DIR           primary store (a directory, local and synthetic only for now)
//   ANCHOR_WITNESS_DIR        second, independent store (always required, except in synthetic test mode)
//   ANCHOR_PUBLIC_KEYS_FILE   JSON { "<key id>": "<PEM public key>" } from a source other than the stores
//   --expected-anchor-no N --expected-anchor-hash H   REQUIRED: the last record the owner knows out of band
//   --synthetic-test-mode [--allow-single-store]      ONLY for disposable test databases (megagrupos_test_<16 hex>);
//                                                     never accepted against any other database
//
// Exit code 0 = ok; otherwise the smallest failure kind found: 2 anchors' own signature/continuity,
// 3 an expected anchor is missing or stale, 4 history lost/reverted/rewritten, 5 stores disagree or
// hold less than expected. 1 = configuration or connection error.
loadLocalEnv();

try {
  const url = getDatabaseUrl({ ...process.env, DATABASE_URL: process.env.DATABASE_URL_ANCHOR });
  const config = parseVerifyAnchorsArgs(
    process.argv.slice(2),
    process.env,
    decodeURIComponent(url.pathname.replace(/^\//, "")),
  );
  const witnesses: AnchorSink[] = config.witnessDir ? [new DirectorySink(config.witnessDir)] : [];
  const keysFile = config.keysFile;
  const pool = createPool(url);
  try {
    const problems = await verifyAnchors({
      source: postgresChainSource(pool),
      primary: new DirectorySink(config.sinkDir),
      witnesses,
      publicKeys: loadPublicKeys(readFileSync(keysFile, "utf8")),
      now: new Date(),
      expected: config.expected,
      allowSingleStore: config.allowSingleStore,
    });
    if (problems.length > 0) {
      console.error(`Anchor check FAILED for ${describeDatabase(url)}:`);
      for (const problem of problems) console.error(` - [${problem.code}] ${problem.message}`);
      process.exitCode = Math.min(...problems.map((problem) => problem.code));
    } else {
      console.log(`Anchor check passed for ${describeDatabase(url)}`);
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error("Anchor check failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
