/**
 * Resource limits of the verifier (docs/STAGE-5-S5-VERIFIER-HARDENING.md, 3.1; T2): execution
 * slots, the per-request deadline and the database pool settings.
 *
 * This is NOT a rate limit, a mutex per user or a memory of failures (those are T5 and T6).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { QueryResult, QueryResultRow } from "pg";
import type { Queryable } from "./service.ts";

export interface VerifierLimits {
  maxBodyBytes: number;
  maxConnections: number;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  connectionsCheckingIntervalMs: number;
  maxRunning: number;
  maxQueued: number;
  maxRestrictedRunning: number;
  maxRestrictedQueued: number;
  maxQueueWaitMs: number;
  /** No new database command is sent from this long after the request arrived. */
  commandDeadlineMs: number;
  /** The caller gets an answer by then, even if the work has not ended. */
  responseCeilingMs: number;
}

export const VERIFIER_LIMITS: Readonly<VerifierLimits> = Object.freeze({
  maxBodyBytes: 64 * 1024,
  maxConnections: 64,
  headersTimeoutMs: 3_000,
  requestTimeoutMs: 5_000,
  connectionsCheckingIntervalMs: 1_000,
  maxRunning: 8,
  maxQueued: 32,
  maxRestrictedRunning: 2,
  maxRestrictedQueued: 4,
  maxQueueWaitMs: 2_000,
  commandDeadlineMs: 8_000,
  responseCeilingMs: 9_000,
});

/**
 * Routes that share the two restricted slots: the routes that take a secret and every other route
 * that writes `totp_rejected` (/totp/confirm), so that writes stuck in the database can never take
 * all the general slots.
 */
export const RESTRICTED_ROUTES: ReadonlySet<string> = new Set([
  "/totp/login",
  "/recovery-code/login",
  "/invitation/redeem",
  "/totp/confirm",
]);

export interface VerifierPoolOptions {
  max: number;
  connectionTimeoutMillis?: number;
  statement_timeout?: number;
  idle_in_transaction_session_timeout: number;
  query_timeout?: number;
  idleTimeoutMillis?: number;
  keepAlive?: boolean;
  keepAliveInitialDelayMillis?: number;
  /** PostgreSQL startup options. */
  options?: string;
}

/** The normal pool of the verifier. query_timeout only abandons the wait; it cancels nothing. */
export const DATABASE_POOL_OPTIONS: Readonly<VerifierPoolOptions> = Object.freeze({
  max: 5,
  connectionTimeoutMillis: 3_000,
  statement_timeout: 5_000,
  idle_in_transaction_session_timeout: 5_000,
  query_timeout: 7_000,
});

/**
 * The reserved connection for the statements that end a TOTP login. It has NO limit on acquisition or
 * execution, on purpose: a bounded wait cancelled the write of a failure under a locked user row, and
 * the guess was never counted (an exception authorised for T2 only, not a final solution). What
 * bounds it: one connection, at most two waiting statements (the restricted slots) and TCP keepalive
 * for a dead peer. A statement stuck here keeps its slot until it ends or the process stops.
 */
export const FAILURE_POOL_OPTIONS: Readonly<VerifierPoolOptions> = Object.freeze({
  max: 1,
  idle_in_transaction_session_timeout: 5_000,
  idleTimeoutMillis: 0,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  // Overrides any default set on the server, the database or the role.
  options: "-c statement_timeout=0 -c lock_timeout=0",
});

export interface SlotGate {
  /** Resolves with the release function, or null when the request must be refused. */
  acquire(restricted: boolean): Promise<(() => void) | null>;
  usage(): { running: number; restrictedRunning: number; queued: number };
}

export function createSlotGate(limits: VerifierLimits): SlotGate {
  let running = 0;
  let restrictedRunning = 0;
  const queue: { restricted: boolean; grant: () => void }[] = [];

  const eligible = (restricted: boolean) =>
    running < limits.maxRunning && (!restricted || restrictedRunning < limits.maxRestrictedRunning);

  function take(restricted: boolean): () => void {
    running += 1;
    if (restricted) restrictedRunning += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      running -= 1;
      if (restricted) restrictedRunning -= 1;
      // Oldest first, skipping restricted waiters while their two slots are busy.
      for (let index = 0; index < queue.length;) {
        const waiter = queue[index]!;
        if (!eligible(waiter.restricted)) {
          index += 1;
          continue;
        }
        queue.splice(index, 1);
        waiter.grant();
      }
    };
  }

  return {
    acquire(restricted) {
      // Whoever is queued was not eligible at the last release, so taking a free slot is fair.
      if (eligible(restricted)) return Promise.resolve(take(restricted));
      const restrictedQueued = queue.filter((waiter) => waiter.restricted).length;
      if (
        queue.length >= limits.maxQueued ||
        (restricted && restrictedQueued >= limits.maxRestrictedQueued)
      ) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        const waiter = {
          restricted,
          grant: () => {
            clearTimeout(timer);
            resolve(take(restricted));
          },
        };
        const timer = setTimeout(() => {
          queue.splice(queue.indexOf(waiter), 1);
          resolve(null);
        }, limits.maxQueueWaitMs);
        queue.push(waiter);
      });
    },
    usage: () => ({ running, restrictedRunning, queued: queue.length }),
  };
}

/** What the server knows about one request while its handler runs. */
export interface RequestContext {
  /** Monotonic time (performance.now) at which the request arrived. */
  startedAt: number;
  /** Commands handed to the database. Above zero, the outcome of a failure is unknown. */
  sent: number;
}

const requests = new AsyncLocalStorage<RequestContext>();

export function runAsRequest<T>(context: RequestContext, work: () => Promise<T>): Promise<T> {
  return requests.run(context, work);
}

export class DeadlineExceededError extends Error {
  override readonly name = "DeadlineExceededError";
}

export interface GatedClient {
  query(text: string, values?: unknown[]): Promise<unknown>;
  release(destroy?: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

export interface GatedPool {
  connect(): Promise<GatedClient>;
}

const ignore = () => undefined;

/**
 * Runs each command on an acquired connection and checks the deadline immediately before sending, so
 * that time spent waiting for the pool cannot let a late command through. `deadlineMs: null` is for
 * the failure log, the only write allowed after the deadline.
 */
export function createGatedDatabase(
  pool: GatedPool,
  options: { deadlineMs: number | null; now?: () => number },
): Queryable {
  const now = options.now ?? (() => performance.now());
  return {
    async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
      const request = requests.getStore();
      const assertInTime = () => {
        if (
          options.deadlineMs !== null &&
          request &&
          now() - request.startedAt >= options.deadlineMs
        ) {
          throw new DeadlineExceededError("the command deadline has passed");
        }
      };
      assertInTime();
      const client = await pool.connect();
      let broken = false;
      // A connection lost while checked out also emits "error"; unhandled, it would end the process.
      client.on("error", ignore);
      try {
        assertInTime();
        if (request) request.sent += 1;
        try {
          return (await client.query(text, values)) as QueryResult<R>;
        } catch (error) {
          broken = true;
          throw error;
        }
      } finally {
        client.off("error", ignore);
        client.release(broken);
      }
    },
  };
}
