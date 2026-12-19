import type { Pool, PoolClient } from "pg";
import {
  serviceError,
  type ServiceError,
  type ServiceErrorCode,
  type ServiceResult,
} from "./result.ts";

/** Thrown inside a transaction to roll it back and return a typed failure. */
export class Abort extends Error {
  readonly error: ServiceError;
  constructor(code: ServiceErrorCode, message: string, detail?: string) {
    super(message);
    this.error = serviceError(code, message, detail);
  }
}

export interface PgError {
  code?: string;
  constraint?: string;
}

export const pgError = (error: unknown): PgError =>
  typeof error === "object" && error !== null ? (error as PgError) : {};

/** SQLSTATEs worth a retry of the whole transaction: serialization failure and deadlock. */
const RETRYABLE = new Set(["40001", "40P01"]);
const MAX_ATTEMPTS = 4;

/**
 * Transaction contract (tested in services-submissions.test.ts):
 * - `work` RETURNS a result (success or failure): the transaction is COMMITTED, whatever the
 *   result says. This is intentional. A failure result can carry work that must persist; for
 *   example `approveSubmission` marks the submission `duplicate` and returns `already_listed`.
 * - `work` THROWS an `Abort`: the transaction is ROLLED BACK and the typed failure is returned.
 * - `work` throws anything else: ROLLED BACK and rethrown (serialization failures and
 *   deadlocks are retried first).
 * So a service that returns a failure without throwing must not have written anything it does
 * not want kept.
 *
 * Runs `work` in one transaction on its own connection. Serialization failures and deadlocks
 * are retried with a fresh transaction.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<ServiceResult<T>>,
  isolation: "READ COMMITTED" | "REPEATABLE READ" = "READ COMMITTED",
): Promise<ServiceResult<T>> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (error instanceof Abort) return { ok: false, error: error.error };
      if (RETRYABLE.has(pgError(error).code ?? "") && attempt < MAX_ATTEMPTS) continue;
      throw error;
    } finally {
      client.release();
    }
  }
}

/**
 * Runs `work` under a savepoint. If it throws a PostgreSQL error that `recover` recognises (it
 * returns a value), the savepoint is rolled back and that value is returned; any other error is
 * rethrown.
 */
export async function withSavepoint<T, R>(
  client: PoolClient,
  work: () => Promise<T>,
  recover: (error: PgError) => R | undefined,
): Promise<{ done: true; value: T } | { done: false; value: R }> {
  await client.query("SAVEPOINT service_attempt");
  try {
    const value = await work();
    await client.query("RELEASE SAVEPOINT service_attempt");
    return { done: true, value };
  } catch (error) {
    const recovered = recover(pgError(error));
    if (recovered === undefined) throw error;
    await client.query("ROLLBACK TO SAVEPOINT service_attempt");
    await client.query("RELEASE SAVEPOINT service_attempt");
    return { done: false, value: recovered };
  }
}
