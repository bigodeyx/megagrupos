import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getDatabaseUrl } from "./config.ts";
import * as schema from "./schema/index.ts";

export type Database = NodePgDatabase<typeof schema>;

export function createPool(url: URL): Pool {
  const pool = new Pool({
    connectionString: url.href,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // An idle client error must not crash the process or leak connection details.
  pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error:", error.message);
  });
  return pool;
}

export function createDb(pool: Pool): Database {
  return drizzle(pool, { schema });
}

let shared: { pool: Pool; db: Database } | undefined;

/** Lazy singleton: importing this module never opens a connection. */
export function getDb(): Database {
  if (!shared) {
    const pool = createPool(getDatabaseUrl());
    shared = { pool, db: createDb(pool) };
  }
  return shared.db;
}

export async function closeDb(): Promise<void> {
  if (shared) {
    const { pool } = shared;
    shared = undefined;
    await pool.end();
  }
}
