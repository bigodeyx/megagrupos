import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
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
    // What the site gets back carries neither text nor contact; the moderator reads both.
    expect(report.contact).toBe("");
    expect((await store().queue())[0]).toEqual({
      ...report,
      details: expect.any(String),
      contact: "a@example.com",
    });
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
      "DELETE FROM adult.report_history",
      "UPDATE adult.report_history SET note = 'x'",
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
            ADULT_MODERATOR_DATABASE_URL: withDatabaseName(baseDatabaseUrl(), database.name).href,
          },
        },
      );
    expect(run("list")).toContain(protocol);
    expect(run("uphold", protocol, "--by", "ana", "--note", "confirmado")).toContain("actioned");
    expect(run("show", protocol)).toContain("confirmado");
    expect((await store().hidden()).has(code(15))).toBe(true);
  });

  it("gives the site and the moderator only what each needs", async () => {
    const as = (role: string) =>
      new Pool({
        connectionString: withDatabaseName(baseDatabaseUrl(), database.name).href,
        options: `-c role=${role}`,
        max: 1,
      });
    const web = as("adult_web");
    const moderator = as("adult_moderator");
    try {
      // The whole public flow works with the site's login.
      const site = createPgStore(web, known);
      const sent = await site.file({
        ...input,
        slug: code(16),
        reason: "minor",
        details: "texto",
        contact: "a@example.com",
        reporter: "i",
      });
      if (!sent.ok) throw new Error(sent.error);
      await site.markAlerted(sent.report.protocol);
      expect((await site.hidden()).has(code(16))).toBe(true);
      for (const forbidden of [
        "SELECT details FROM adult.reports",
        "SELECT contact FROM adult.reports",
        "UPDATE adult.reports SET status = 'dismissed'",
        "DELETE FROM adult.reports",
        "SELECT * FROM adult.report_history",
        "CREATE TABLE adult.x (n int)",
      ]) {
        await expect(web.query(forbidden)).rejects.toMatchObject({ code: "42501" });
      }
      const desk = createPgStore(moderator, known);
      expect(await desk.queue()).toContainEqual(
        expect.objectContaining({ details: "texto", contact: "a@example.com" }),
      );
      expect(await desk.decide(sent.report.protocol, "uphold", "ana")).toMatchObject({ ok: true });
      for (const forbidden of [
        "DELETE FROM adult.reports",
        "UPDATE adult.reports SET details = ''",
        "DELETE FROM adult.report_history",
      ]) {
        await expect(moderator.query(forbidden)).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await web.end();
      await moderator.end();
    }
  });

  it("backs up encrypted, readable only with the passphrase", () => {
    const folder = mkdtempSync(join(tmpdir(), "adult-backup-"));
    try {
      const url = withDatabaseName(baseDatabaseUrl(), database.name);
      const run = (...args: string[]) =>
        execFileSync(
          process.execPath,
          ["--no-warnings", "--experimental-strip-types", "scripts/adult-reports.ts", ...args],
          {
            env: {
              ...process.env,
              ADULT_MODERATOR_DATABASE_URL: url.href,
              ADULT_BACKUP_PASSPHRASE: "uma-frase-so-de-teste",
              ADULT_BACKUP_DIR: folder,
              PG_DUMP: process.env.PG_DUMP || "pg_dump",
            },
          },
        );
      run("backup");
      const file = join(folder, readdirSync(folder)[0]!);
      expect(readFileSync(file).includes("adult.reports")).toBe(false);
      run("decrypt", file);
      expect(readFileSync(`${file}.sql`, "utf8")).toContain("CREATE TABLE adult.reports");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("forgets the address hash after a day", async () => {
    await file({ slug: code(13), reporter: "f" });
    await database.pool.query("UPDATE adult.reports SET created_at = now() - interval '2 days'");
    await file({ slug: code(14), reporter: "g" });
    const kept = await database.pool.query(
      "SELECT count(*)::int AS n FROM adult.reports WHERE reporter_hash IS NOT NULL",
    );
    expect(kept.rows[0].n).toBe(1);
  });
});
