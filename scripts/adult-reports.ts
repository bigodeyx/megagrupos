// Manual moderation of the adult reports, from the owner's computer. No web panel: whoever holds
// ADULT_MODERATOR_DATABASE_URL is the moderator, so keep it in .env.local only.
//   pnpm adult:reports init        (ADULT_ADMIN_DATABASE_URL, once)
//   pnpm adult:reports test-alert
//   pnpm adult:reports backup              (encrypted, needs pg_dump and ADULT_BACKUP_PASSPHRASE)
//   pnpm adult:reports decrypt <file>      (writes <file>.sql; delete it after restoring)
//   pnpm adult:reports list
//   pnpm adult:reports show <protocol>
//   pnpm adult:reports take|uphold|restore <protocol> --by <name> [--note "..."]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { needsAlert, sendAlert } from "../src/lib/adult/alert.ts";
import { open, pgEnvironment, seal } from "../src/lib/adult/backup.ts";
import { adultRecordExists } from "../src/lib/adult/records.ts";
import { REPORT_REASONS, type Decision } from "../src/lib/adult/reports.ts";
import {
  assertSafeDatabaseUrl,
  createPgStore,
  initReportTables,
} from "../src/lib/adult/store-pg.ts";

const [command, protocol = "", ...rest] = process.argv.slice(2);
const option = (name: string) => {
  const at = rest.indexOf(`--${name}`);
  return at < 0 ? "" : (rest[at + 1] ?? "");
};

const passphrase = () => process.env.ADULT_BACKUP_PASSPHRASE ?? "";

function backup(url: string) {
  // Outside the repository, so that it can never be committed.
  const folder = process.env.ADULT_BACKUP_DIR || join(homedir(), "MegaGrupos-backups");
  const dump = execFileSync(process.env.PG_DUMP || "pg_dump", ["--schema=adult", "--no-owner"], {
    env: { ...process.env, ...pgEnvironment(url) },
    maxBuffer: 256 * 1024 * 1024,
  });
  const sealed = seal(dump, passphrase());
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `adult-${new Date().toISOString().replace(/[:.]/g, "-")}.mgb`);
  writeFileSync(file, sealed, { mode: 0o600 });
  console.log(`Backup written: ${file}`);
}

async function main() {
  if (command === "decrypt") {
    const target = `${protocol}.sql`;
    writeFileSync(target, open(readFileSync(protocol), passphrase()), { mode: 0o600, flag: "wx" });
    console.log(`Decrypted to ${target}. It holds personal data: delete it after use.`);
    return;
  }
  if (command === "test-alert") {
    const sample = { priority: 1, protocol: "TESTE", slug: "teste", reason: "other" as const };
    const sent = await sendAlert(sample);
    console.log(sent ? "Aviso enviado." : "Aviso NAO enviado.");
    if (!sent) process.exitCode = 1;
    return;
  }
  // Creating tables needs the administrator; everything else only the moderator login.
  const name = command === "init" ? "ADULT_ADMIN_DATABASE_URL" : "ADULT_MODERATOR_DATABASE_URL";
  const url = process.env[name];
  if (!url) throw new Error(`Set ${name} (in .env.local).`);
  assertSafeDatabaseUrl(url);
  if (command === "backup") return backup(url);
  const pool = new Pool({ connectionString: url, max: 1 });
  const store = createPgStore(pool, adultRecordExists);
  try {
    if (command === "init") {
      await initReportTables(pool);
      console.log("Report tables are ready.");
    } else if (command === "list") {
      const queue = await store.queue();
      for (const r of queue) {
        const age = Math.round((Date.now() - r.createdAt) / 3_600_000);
        console.log(
          `P${r.priority} ${r.protocol} ${r.slug} ${REPORT_REASONS[r.reason]} ${age}h` +
            `${r.suspends ? " [suspensa]" : ""}${r.flag ? ` [${r.flag}]` : ""}` +
            `${needsAlert(r) && !r.alertedAt ? " [SEM AVISO]" : ""}`,
        );
      }
      console.log(`${queue.length} open`);
    } else if (command === "show") {
      const found = (await store.queue()).find((r) => r.protocol === protocol);
      // Free text and contact were typed by strangers: print them as data, one JSON value.
      console.log(
        JSON.stringify({ report: found, history: await store.history(protocol) }, null, 2),
      );
    } else if (command === "take" || command === "uphold" || command === "restore") {
      const result = await store.decide(
        protocol,
        command as Decision,
        option("by"),
        option("note"),
      );
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    } else {
      console.error(
        "Commands: init, test-alert, list, show, take, uphold, restore, backup, decrypt",
      );
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "failed");
  process.exitCode = 1;
});
