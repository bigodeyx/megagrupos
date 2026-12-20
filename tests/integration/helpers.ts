import {
  databaseName,
  getDatabaseUrl,
  loadLocalEnv,
  withDatabaseName,
} from "../../src/db/config.ts";
import { createDb, createPool, type Database } from "../../src/db/client.ts";
import {
  assertDisposableDatabaseName,
  assertDroppableDatabase,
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
  /** Idempotent. Closes every pool and drops the database; reports every failure. */
  drop: () => Promise<void>;
}

export interface CreateDisposableOptions {
  /** Test-only: force a name (must still match the disposable pattern). */
  name?: string;
  /** Test-only: runs after creation, to exercise the cleanup of partial failures. */
  afterCreate?: (name: string) => Promise<void>;
}

const DUPLICATE_DATABASE = "42P04";
// 55006 = object_in_use: a backend of the closed pool has not finished exiting yet.
// 42501 = insufficient_privilege: DROP ... WITH (FORCE) tried to terminate a superuser-owned
// backend (for example an autovacuum worker that attached to the new database).
const RETRYABLE_DROP_ERRORS = new Set(["55006", "42501"]);
const DROP_ATTEMPTS = 10;

/** Plain DROP (no FORCE: autovacuum workers are cancelled by the server) with a short retry. */
async function dropDatabaseWithRetry(admin: Pool, name: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      return;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (attempt >= DROP_ATTEMPTS || !RETRYABLE_DROP_ERRORS.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/**
 * Creates a uniquely named throwaway database. The only database a test may ever drop is one
 * whose name matches the disposable pattern and that this call created; protected names and the
 * database of the base URL are always refused. If any step fails, everything opened so far is
 * closed and the half-created database is removed before the error is rethrown.
 */
export async function createDisposableDatabase(
  options: CreateDisposableOptions = {},
): Promise<DisposableDatabase> {
  const base = baseDatabaseUrl();
  const name = options.name ?? createDisposableDatabaseName();
  assertDisposableDatabaseName(name);
  assertDroppableDatabase(name, databaseName(base));

  const admin = createPool(base);
  let pool: Pool | undefined;
  // True once CREATE DATABASE was attempted and did not fail with "already exists":
  // only then do we own a database with this name.
  let owned = false;
  let cleanup: Promise<void> | undefined;

  const drop = (): Promise<void> => {
    cleanup ??= (async () => {
      const failures: unknown[] = [];
      if (pool) {
        try {
          await pool.end();
        } catch (error) {
          failures.push(error);
        }
      }
      if (owned) {
        try {
          assertDroppableDatabase(name, databaseName(base));
          await dropDatabaseWithRetry(admin, name);
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await admin.end();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, `Cleanup of ${name} had ${failures.length} failure(s).`);
      }
    })();
    return cleanup;
  };

  try {
    try {
      owned = true;
      await admin.query(`CREATE DATABASE "${name}"`);
    } catch (error) {
      if ((error as { code?: string }).code === DUPLICATE_DATABASE) owned = false;
      throw error;
    }
    pool = createPool(withDatabaseName(base, name));
    await options.afterCreate?.(name);
    return { name, pool, db: createDb(pool), drop };
  } catch (error) {
    await drop().catch((cleanupError: unknown) => {
      console.error(
        "Cleanup after a failed setup also failed:",
        cleanupError instanceof Error ? cleanupError.message : "unknown error",
      );
    });
    throw error;
  }
}

/**
 * TEST FIXTURE ONLY. Simulates elapsed time for a recovery request by moving its protected
 * timestamps back, with triggers off for one transaction (session_replication_role = replica, which
 * needs a superuser). Refuses to run anywhere but a disposable test database; production code never
 * uses it (a test scans src, scripts and drizzle for it).
 */
export async function ageRecoveryRequestForTest(pool: Pool, requestId: number): Promise<void> {
  const client = await pool.connect();
  try {
    const current = await client.query<{ name: string }>("SELECT current_database() AS name");
    assertDisposableDatabaseName(current.rows[0]!.name);
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      "UPDATE recovery_requests SET opened_at = now() - interval '3 days', not_before = now() - interval '2 days' WHERE id = $1",
      [requestId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
