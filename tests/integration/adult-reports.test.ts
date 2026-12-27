import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDatabaseName } from "../../src/db/config.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { ADULT_DEMO } from "../../src/lib/adult/demo.ts";
import { createMemoryStore } from "../../src/lib/adult/store-memory.ts";
import { createPgStore, prepareAdultTestDatabase } from "../../src/lib/adult/store-pg.ts";
import { resolveGraveReportAs } from "../../src/services/two-person-decisions.ts";
import { createModerationKit } from "./moderation-kit.ts";
import { baseDatabaseUrl, createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

let database: DisposableDatabase;
let pool: Pool;

beforeAll(async () => {
  database = await createDisposableDatabase();
  await runMigrations(database.db);
  pool = database.pool;
  await prepareAdultTestDatabase(pool);
  await prepareAdultTestDatabase(pool); // running it again changes nothing
});

afterAll(async () => {
  await database?.drop();
});

const input = { slug: "exemplo-01", reason: "other", details: "", contact: "", reporter: "a" };
const code = (n: number) => `exemplo-${String(n).padStart(2, "0")}`;

async function file(change: Partial<typeof input> = {}) {
  const result = await createPgStore(pool).file({ ...input, ...change });
  if (!result.ok) throw new Error(result.error);
  return result.report;
}

describe("adult reports in PostgreSQL", () => {
  it("keeps the fictitious records out of the general catalogue", async () => {
    const rows = await pool.query(
      `SELECT count(*)::int AS total,
          count(*) FILTER (WHERE status = 'published' OR age_rating <> 'adult' OR NOT is_synthetic)::int
            AS wrong
        FROM communities`,
    );
    expect(rows.rows[0].wrong).toBe(0);
    expect(rows.rows[0].total).toBeGreaterThan(0);
    await expect(
      pool.query("UPDATE communities SET status = 'published' WHERE slug = 'exemplo-01'"),
    ).rejects.toThrow();
    await expect(
      pool.query("UPDATE communities SET is_synthetic = false WHERE slug = 'exemplo-01'"),
    ).rejects.toThrow();
  });

  it("persists a report, holds the severe ones and hides the record", async () => {
    const report = await file({ reason: "intimate", contact: "a@example.com" });
    const stored = await pool.query(
      "SELECT reason, legal_hold, status FROM reports ORDER BY id DESC LIMIT 1",
    );
    expect(stored.rows[0]).toEqual({
      reason: "non_consensual_intimate",
      legal_hold: true,
      status: "open",
    });
    // A new store, as after a restart, sees the same state.
    expect((await createPgStore(pool).hidden()).has("exemplo-01")).toBe(true);
    expect((await createPgStore(pool).queue())[0]).toEqual(report);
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

  it("needs two moderators to restore, and keeps the history", async () => {
    const store = createPgStore(pool);
    const { protocol } = await file({ slug: code(11), reason: "minor", reporter: "d" });
    expect(await store.decide(protocol, "take", "ana")).toMatchObject({ status: "reviewing" });
    expect(await store.decide(protocol, "restore", "ana")).toMatchObject({ awaitingSecond: true });
    expect((await store.decide(protocol, "restore", "ana")).ok).toBe(false);
    expect(await store.decide(protocol, "restore", "bia")).toMatchObject({ status: "dismissed" });
    expect((await store.hidden()).has(code(11))).toBe(false);
    expect((await store.history(protocol)).map((h) => [h.action, h.moderator])).toEqual([
      ["take", "ana"],
      ["propose_restore", "ana"],
      ["restore", "bia"],
    ]);
    await expect(pool.query("DELETE FROM adult_report_history")).rejects.toThrow();
    await expect(pool.query("UPDATE adult_report_history SET note = 'x'")).rejects.toThrow();
  });

  it("keeps unauthenticated decisions out of the official moderation trail", async () => {
    const store = createPgStore(pool);
    const { protocol } = await file({ slug: code(12), reason: "copyright", reporter: "e" });
    expect(await store.decide(protocol, "uphold", "ana", "confirmado")).toMatchObject({
      status: "actioned",
    });
    expect((await store.hidden()).has(code(12))).toBe(true);
    expect((await store.history(protocol))[0]).toMatchObject({ note: "confirmado" });
    const events = await pool.query("SELECT count(*)::int AS n FROM moderation_events");
    expect(events.rows[0].n).toBe(0);
  });

  it("applies the same limits in the database as in memory", async () => {
    const memory = createMemoryStore((slug) => ADULT_DEMO.some((c) => c.slug === slug));
    const persisted = createPgStore(pool);
    const sent = [
      ...[15, 16, 17, 18, 19, 20].map((n) => [n, "illegal"] as const),
      [15, "illegal"] as const,
      [21, "minor"] as const,
      [16, "intimate"] as const,
      ...Array.from({ length: 11 }, (_, i) => [i + 1, "rating"] as const),
    ];
    for (const [n, reason] of sent) {
      const change = { ...input, slug: code(n), reason, reporter: "parity" };
      const summary = async (store: typeof memory) => {
        const result = await store.file(change);
        if (!result.ok) return result.error;
        const { suspends, flag, priority } = result.report;
        return { suspends, flag, priority };
      };
      expect(await summary(persisted)).toEqual(await summary(memory));
    }
  });

  it("gives the public role the function and the hidden list, nothing else", async () => {
    const client = await pool.connect();
    try {
      await client.query("SET ROLE megagrupos_app_public");
      const filed = await client.query(
        "SELECT * FROM adult_file_report('exemplo-22', 'minor', '', '', NULL)",
      );
      expect(filed.rows[0].out_refused).toBe(false);
      const hidden = await client.query("SELECT slug FROM adult_hidden_communities");
      expect(hidden.rows.map((row) => row.slug)).toContain("exemplo-22");
      for (const forbidden of [
        "SELECT * FROM adult_report_triage",
        "SELECT * FROM reports",
        "UPDATE reports SET status = 'dismissed'",
        "DELETE FROM adult_report_triage",
      ]) {
        await expect(client.query(forbidden)).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await client.query("RESET ROLE");
      client.release();
    }
  });

  it("cannot yet be decided through the official moderation, which is closed to adult", async () => {
    const people = createModerationKit(() => pool, "adult");
    const report = await file({ slug: code(23), reason: "illegal", reporter: "h" });
    const id = await pool.query("SELECT report_id FROM adult_report_triage WHERE protocol = $1", [
      report.protocol,
    ]);
    const moderator = await people.person("trust_safety", "general");
    const result = await resolveGraveReportAs(
      pool,
      { reportId: Number(id.rows[0].report_id), outcome: "actioned", reason: "confirmed" },
      moderator.session,
    );
    expect(result).toMatchObject({ ok: false, error: { code: "report_not_found" } });
    await expect(people.person("trust_safety", "adult")).rejects.toThrow();
    expect((await createPgStore(pool).hidden()).has(code(23))).toBe(true);
  });

  it("forgets the address hash after a day", async () => {
    await file({ slug: code(13), reporter: "f" });
    const admin = new Pool({
      connectionString: withDatabaseName(baseDatabaseUrl(), database.name).toString(),
      max: 1,
    });
    try {
      await admin.query("SET session_replication_role = replica");
      await admin.query("UPDATE reports SET created_at = now() - interval '2 days'");
    } finally {
      await admin.end();
    }
    await file({ slug: code(14), reporter: "g" });
    const kept = await pool.query(
      "SELECT count(*)::int AS n FROM adult_report_triage WHERE reporter_hash IS NOT NULL",
    );
    expect(kept.rows[0].n).toBe(1);
  });
});

describe("reverting proposed migration 0015", () => {
  it("refuses while there are records, and removes everything once they are gone", async () => {
    const revert = readFileSync("db/proposals/0015_adult_report_triage_revert.sql", "utf8");
    await expect(pool.query(revert)).rejects.toThrow(/export them/);
    const empty = await createDisposableDatabase();
    try {
      await runMigrations(empty.db);
      await empty.pool.query(readFileSync("db/proposals/0015_adult_report_triage.sql", "utf8"));
      await empty.pool.query(revert);
      const left = await empty.pool.query(
        "SELECT to_regclass('adult_report_triage') AS t, to_regclass('adult_hidden_communities') AS v",
      );
      expect(left.rows[0]).toEqual({ t: null, v: null });
    } finally {
      await empty.drop();
    }
  });
});
