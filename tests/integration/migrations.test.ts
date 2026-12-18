import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isDisposableDatabaseName } from "../../src/db/disposable.ts";
import { migrationsFolder, runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

let disposable: DisposableDatabase;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
});
afterAll(async () => {
  await disposable?.drop();
});

describe("migrations on a disposable database", () => {
  it("runs on a uniquely named disposable database, not on a real one", async () => {
    expect(isDisposableDatabaseName(disposable.name)).toBe(true);
    const result = await disposable.pool.query<{ name: string }>(
      "SELECT current_database() AS name",
    );
    expect(result.rows[0]?.name).toBe(disposable.name);
  });

  it("applies from an empty database", async () => {
    await runMigrations(disposable.db);
    const result = await disposable.pool.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'unaccent') ORDER BY extname",
    );
    expect(result.rows.map((row) => row.extname)).toEqual(["pg_trgm", "unaccent"]);
  });

  it("is idempotent and records every journal entry exactly once", async () => {
    await runMigrations(disposable.db);
    const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
      entries: unknown[];
    };
    const result = await disposable.pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM drizzle.__drizzle_migrations",
    );
    expect(Number(result.rows[0]?.count)).toBe(journal.entries.length);
  });

  it("makes the extensions usable for Portuguese search", async () => {
    const result = await disposable.pool.query<{ plain: string; sim: number }>(
      "SELECT unaccent('educação ação') AS plain, similarity('educacao', 'educação') AS sim",
    );
    expect(result.rows[0]?.plain).toBe("educacao acao");
    expect(Number(result.rows[0]?.sim)).toBeGreaterThan(0);
  });

  it("creates no domain tables yet", async () => {
    const result = await disposable.pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    expect(result.rows).toEqual([]);
  });
});
