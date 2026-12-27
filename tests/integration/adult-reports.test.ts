import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDatabaseName } from "../../src/db/config.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { createPgStore, prepareAdultTestDatabase } from "../../src/lib/adult/store-pg.ts";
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
