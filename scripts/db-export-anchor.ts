import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { describeDatabase, getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";
import { DirectorySink, exportAnchor, postgresChainSource } from "../src/db/anchors.ts";

// Writes the next signed anchor of the moderation chain when one is due (a change older than an
// hour, or the daily heartbeat), or always with --force (after a two-person operation). It reads the
// chain only through the two read-only functions of megagrupos_chain_exporter and writes only NEW
// records to the stores. The signing key is a file kept OFF the database host and out of the
// repository. Only local directory stores exist until the real immutable storage is provisioned.
//
//   DATABASE_URL_ANCHOR, ANCHOR_SINK_DIR, ANCHOR_WITNESS_DIR   as in db:verify-anchors
//   ANCHOR_SIGNING_KEY_FILE   PEM Ed25519 private key       ANCHOR_KEY_ID   id of its public key
loadLocalEnv();

try {
  const url = getDatabaseUrl({ ...process.env, DATABASE_URL: process.env.DATABASE_URL_ANCHOR });
  const sinkDir = process.env.ANCHOR_SINK_DIR?.trim();
  const keyFile = process.env.ANCHOR_SIGNING_KEY_FILE?.trim();
  const keyId = process.env.ANCHOR_KEY_ID?.trim();
  if (!sinkDir || !keyFile || !keyId) {
    throw new Error("ANCHOR_SINK_DIR, ANCHOR_SIGNING_KEY_FILE and ANCHOR_KEY_ID are required");
  }
  const witnessDir = process.env.ANCHOR_WITNESS_DIR?.trim();
  const pool = createPool(url);
  try {
    const result = await exportAnchor({
      source: postgresChainSource(pool),
      primary: new DirectorySink(sinkDir),
      witnesses: witnessDir ? [new DirectorySink(witnessDir)] : [],
      signer: { keyId, privateKey: createPrivateKey(readFileSync(keyFile, "utf8")) },
      now: new Date(),
      force: process.argv.includes("--force"),
    });
    console.log(
      result.status === "written"
        ? `Anchor ${result.anchor?.anchorNo} written for ${describeDatabase(url)}`
        : `No anchor written (${result.reason})`,
    );
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error("Anchor export failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
