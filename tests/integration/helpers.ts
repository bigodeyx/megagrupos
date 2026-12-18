import {
  databaseName,
  getDatabaseUrl,
  loadLocalEnv,
  withDatabaseName,
} from "../../src/db/config.ts";
import { createDb, createPool, type Database } from "../../src/db/client.ts";
import {
  assertDisposableDatabaseName,
  createDisposableDatabaseName,
} from "../../src/db/disposable.ts";
import type { Pool } from "pg";

/** Base connection (from .env.local locally, from the environment in CI). */
export function baseDatabaseUrl(): URL {
  loadLocalEnv();
  return getDatabaseUrl();
}

export interface DisposableDatabase {
  name: string;
  pool: Pool;
  db: Database;
  drop: () => Promise<void>;
}

/**
 * Creates a uniquely named throwaway database. The only database a test may ever drop is one
 * whose name matches the disposable pattern, and never the one the base URL points to.
 */
export async function createDisposableDatabase(): Promise<DisposableDatabase> {
  const base = baseDatabaseUrl();
  const name = createDisposableDatabaseName();
  assertDisposableDatabaseName(name);

  const admin = createPool(base);
  await admin.query(`CREATE DATABASE "${name}"`);

  const pool = createPool(withDatabaseName(base, name));
  return {
    name,
    pool,
    db: createDb(pool),
    async drop() {
      assertDisposableDatabaseName(name);
      if (name === databaseName(base)) throw new Error("Refusing to drop the base database.");
      await pool.end();
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}
