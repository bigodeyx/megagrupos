import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDatabaseName } from "../../src/db/config.ts";
import { ADULT_DEMO } from "../../src/lib/adult/demo.ts";
import { createPgStore, initReportTables } from "../../src/lib/adult/store-pg.ts";
import { baseDatabaseUrl, createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// The adult reports need no migration of the general catalogue: an empty database is enough.
let database: DisposableDatabase;

beforeAll(async () => {
  database = await createDisposableDatabase();
  await initReportTables(database.pool);
  await initReportTables(database.pool); // running it again changes nothing
});

afterAll(async () => {
  await database?.drop();
});

const known = (slug: string) => ADULT_DEMO.some((c) => c.slug === slug);
const store = () => createPgStore(database.pool, known);
const input = { slug: "exemplo-01", reason: "other", details: "", contact: "", reporter: "a" };
const code = (n: number) => `exemplo-${String(n).padStart(2, "0")}`;

async function file(change: object = {}) {
  const result = await store().file({ ...input, ...change });
  if (!result.ok) throw new Error(result.error);
  return result.report;
}

describe("adult reports in PostgreSQL", () => {
  it("persists a report and hides the record at once", async () => {
    const report = await file({ reason: "intimate", contact: "a@example.com" });
    // A new store, as after a restart, sees the same state.
    expect((await store().hidden()).has("exemplo-01")).toBe(true);
    expect((await store().queue())[0]).toEqual(report);
  });

  it("does not repeat a report, even when sent at the same time", async () => {
    const sent = await Promise.all([1, 2, 3, 4].map(() => file({ slug: code(2), reporter: "b" })));
    expect(new Set(sent.map((r) => r.protocol)).size).toBe(1);
  });

  it("cannot be raced past the suspension limit", async () => {
    const sent = await Promise.all(
      [3, 4, 5, 6, 7, 8, 9, 10].map((n) =>
        file({ slug: code(n), reason: "illegal", reporter: "c" }),
      ),
    );
    expect(sent.filter((r) => r.suspends)).toHaveLength(5);
    expect(sent.filter((r) => r.flag === "limit")).toHaveLength(3);
  });

  it("needs two moderators to restore, and keeps an unchangeable history", async () => {
    const { protocol } = await file({ slug: code(11), reason: "minor", reporter: "d" });
    expect(await store().decide(protocol, "take", "ana")).toMatchObject({ status: "reviewing" });
    expect(await store().decide(protocol, "restore", "ana")).toMatchObject({
      awaitingSecond: true,
    });
    expect((await store().decide(protocol, "restore", "ana")).ok).toBe(false);
    expect(await store().decide(protocol, "restore", "bia")).toMatchObject({ status: "dismissed" });
    expect((await store().hidden()).has(code(11))).toBe(false);
    expect((await store().history(protocol)).map((h) => [h.action, h.moderator])).toEqual([
      ["take", "ana"],
      ["propose_restore", "ana"],
      ["restore", "bia"],
    ]);
    for (const sql of [
      "DELETE FROM adult_report_history",
      "UPDATE adult_report_history SET note = 'x'",
    ]) {
      await expect(database.pool.query(sql)).rejects.toThrow(/append-only/);
    }
  });

  it("lets the owner see and decide the queue from the command line", async () => {
    const { protocol } = await file({ slug: code(15), reason: "intimate", reporter: "h" });
    const run = (...args: string[]) =>
      execFileSync(
        process.execPath,
        ["--no-warnings", "--experimental-strip-types", "scripts/adult-reports.ts", ...args],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ADULT_DATABASE_URL: withDatabaseName(baseDatabaseUrl(), database.name).href,
          },
        },
      );
    expect(run("list")).toContain(protocol);
    expect(run("uphold", protocol, "--by", "ana", "--note", "confirmado")).toContain("actioned");
    expect(run("show", protocol)).toContain("confirmado");
    expect((await store().hidden()).has(code(15))).toBe(true);
  });

  it("forgets the address hash after a day", async () => {
    await file({ slug: code(13), reporter: "f" });
    await database.pool.query("UPDATE adult_reports SET created_at = now() - interval '2 days'");
    await file({ slug: code(14), reporter: "g" });
    const kept = await database.pool.query(
      "SELECT count(*)::int AS n FROM adult_reports WHERE reporter_hash IS NOT NULL",
    );
    expect(kept.rows[0].n).toBe(1);
  });
});
