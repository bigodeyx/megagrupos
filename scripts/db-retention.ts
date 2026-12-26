// Retention of public submissions (docs/DATA-RETENTION.md).
//   db:retention            applies the periods, with the restricted login of the public form.
//   db:retention --erase    erases one person's address, read from standard input, with the owner.
// Nothing personal is printed or taken from the command line.
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { getDatabaseUrl, loadLocalEnv } from "../src/db/config.ts";

/** Pending submissions of this address are deleted; decided ones only lose the address. */
export async function eraseContact(
  pool: Pool,
  contact: string,
): Promise<{ deleted: number; blanked: number }> {
  const address = contact.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(address)) throw new Error("not an e-mail address");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const deleted = await client.query(
      "DELETE FROM submissions WHERE status = 'received' AND lower(contact) = $1",
      [address],
    );
    const blanked = await client.query(
      `UPDATE submissions SET contact = NULL, contact_purged_at = now()
        WHERE status <> 'received' AND lower(contact) = $1`,
      [address],
    );
    await client.query("COMMIT");
    return { deleted: deleted.rowCount ?? 0, blanked: blanked.rowCount ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  loadLocalEnv();
  const erase = process.argv.includes("--erase");
  const url = erase ? getDatabaseUrl().href : process.env.SUBMISSIONS_DATABASE_URL;
  if (!url) throw new Error("SUBMISSIONS_DATABASE_URL is not set");
  const pool = new Pool({ connectionString: url, max: 1, statement_timeout: 30_000 });
  try {
    if (erase) console.log(await eraseContact(pool, await text(process.stdin)));
    else {
      await pool.query("SELECT public_submission_retention()");
      console.log("retention applied");
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // A database error can carry the address or the connection string.
    console.error("retention failed");
    process.exit(1);
  });
}
