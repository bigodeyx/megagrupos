import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/db/client.ts";
import { baseDatabaseUrl, createDisposableDatabase } from "./helpers.ts";
import type { Pool } from "pg";

// A dedicated, single-connection observer of the server state.
let observer: Pool;

beforeAll(() => {
  observer = createPool(baseDatabaseUrl());
});
afterAll(() => observer.end());

async function databaseExists(name: string): Promise<boolean> {
  const result = await observer.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  return (result.rowCount ?? 0) > 0;
}

async function otherConnectionsToBase(): Promise<number> {
  const result = await observer.query<{ count: string }>(
    `SELECT count(*) AS count FROM pg_stat_activity
     WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()`,
  );
  return Number(result.rows[0]?.count);
}

describe("disposable database cleanup", () => {
  it("removes the database and closes its connections on drop, and drop is idempotent", async () => {
    const before = await otherConnectionsToBase();
    const disposable = await createDisposableDatabase();
    expect(await databaseExists(disposable.name)).toBe(true);

    await disposable.drop();
    await disposable.drop();

    expect(await databaseExists(disposable.name)).toBe(false);
    expect(await otherConnectionsToBase()).toBe(before);
  });

  it("removes the half-created database and closes every pool when a later step fails", async () => {
    const before = await otherConnectionsToBase();
    let createdName = "";

    await expect(
      createDisposableDatabase({
        afterCreate: async (name) => {
          createdName = name;
          throw new Error("simulated failure after creation");
        },
      }),
    ).rejects.toThrow("simulated failure after creation");

    expect(createdName).not.toBe("");
    expect(await databaseExists(createdName)).toBe(false);
    expect(await otherConnectionsToBase()).toBe(before);
  });

  it("never drops a database it did not create when the name already exists", async () => {
    const original = await createDisposableDatabase();
    try {
      // SQLSTATE 42P04 = duplicate_database (the server message is localized).
      await expect(createDisposableDatabase({ name: original.name })).rejects.toMatchObject({
        code: "42P04",
      });
      expect(await databaseExists(original.name)).toBe(true);
    } finally {
      await original.drop();
    }
    expect(await databaseExists(original.name)).toBe(false);
  });

  it.each(["megagrupos_dev", "postgres", "template1", "template0"])(
    "refuses to create or drop the protected database %s",
    async (name) => {
      // megagrupos_dev exists locally but not in CI, so compare the state before and after.
      const existedBefore = await databaseExists(name);
      await expect(createDisposableDatabase({ name })).rejects.toThrow(/disposable/);
      expect(await databaseExists(name)).toBe(existedBefore);
    },
  );
});
