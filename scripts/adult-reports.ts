// Manual moderation of the adult reports, from the owner's computer. No web panel: whoever holds
// ADULT_DATABASE_URL is the moderator, so keep it in .env.local only.
//   pnpm adult:reports init
//   pnpm adult:reports list
//   pnpm adult:reports show <protocol>
//   pnpm adult:reports take|uphold|restore <protocol> --by <name> [--note "..."]
import { Pool } from "pg";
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

async function main() {
  const url = process.env.ADULT_DATABASE_URL;
  if (!url) throw new Error("Set ADULT_DATABASE_URL (in .env.local).");
  assertSafeDatabaseUrl(url);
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
            `${r.suspends ? " [suspensa]" : ""}${r.flag ? ` [${r.flag}]` : ""}`,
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
      console.error("Commands: init, list, show, take, uphold, restore");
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
