import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { configureAuth, createInvitedUser } from "../../src/auth/operator.ts";
import { sealSecret } from "../../src/auth/secret-box.ts";
import { stepAt, totpCodeAt } from "../../src/auth/totp.ts";
import { createVerifierClient } from "../../src/auth/verifier-client.ts";
import {
  createGatedDatabase,
  DATABASE_POOL_OPTIONS,
  FAILURE_POOL_OPTIONS,
  VERIFIER_LIMITS,
  type VerifierPoolOptions,
} from "../../src/auth-verifier/gate.ts";
import { createVerifierServer } from "../../src/auth-verifier/server.ts";
import { createAuthVerifier } from "../../src/auth-verifier/service.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// T2 against real PostgreSQL: the two pools of the verifier under saturation, row locks, timeouts
// and lost connections. Synthetic data only.
let disposable: DisposableDatabase;
let enabled = false;
let login: LoginRole;
const pools: Pool[] = [];
const totpKey = randomBytes(32);
let seq = 0;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  enabled = await canCreateRoles(disposable.pool);
  if (!enabled) return;
  login = await createLoginRole(disposable.pool, disposable.name, "megagrupos_auth_verifier");
  await configureAuth(disposable.pool, "localhost", ["http://localhost:3000"]);
});
afterAll(async () => {
  for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
  await login?.drop();
  await disposable.drop();
});

type Overrides = Partial<VerifierPoolOptions>;
function verifierPool(base: VerifierPoolOptions, overrides: Overrides = {}) {
  const config: Partial<VerifierPoolOptions> = { ...base, ...overrides };
  // A test that bounds the reserved connection must not also send "statement_timeout=0".
  if (overrides.statement_timeout !== undefined) delete config.options;
  const pool = new Pool({ connectionString: login.url, ...config });
  pool.on("error", () => undefined);
  pools.push(pool);
  return pool;
}
const mainPool = (overrides: Overrides = {}) => verifierPool(DATABASE_POOL_OPTIONS, overrides);
const failurePool = (overrides: Overrides = {}) => verifierPool(FAILURE_POOL_OPTIONS, overrides);

async function invited() {
  const email = `t2-${Date.now().toString(36)}-${seq++}@example.test`;
  const { userId } = await createInvitedUser(disposable.pool, { email, displayName: "Teste" });
  return { email, userId };
}
const failures = async (userId: number) =>
  Number(
    (
      await disposable.pool.query(
        "SELECT count(*) AS n FROM auth_events WHERE user_id = $1 AND kind = 'totp_rejected'",
        [userId],
      )
    ).rows[0].n,
  );

const LOG = "SELECT auth_verifier_log_rejection('totp_rejected', $1, 'code')";
const writer = (pool: Pool) => createGatedDatabase(pool, { deadlineMs: null });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds FOR UPDATE on the user row, which the foreign key of auth_events has to wait for. */
async function lockUser(userId: number) {
  const client = await disposable.pool.connect();
  await client.query("BEGIN");
  await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
  return async () => {
    await client.query("COMMIT");
    client.release();
  };
}

describe("the verifier's database pools", () => {
  it("records a failure while the normal pool is saturated", async (context) => {
    if (!enabled) return context.skip();
    const { userId } = await invited();
    const main = mainPool();
    const busy = Array.from({ length: 5 }, () => main.query("SELECT pg_sleep(2)"));
    await sleep(300);
    await writer(failurePool()).query(LOG, [userId]);
    expect(await failures(userId)).toBe(1);
    await Promise.all(busy);
  });

  it("waits for a locked user row longer than the normal statement timeout", async (context) => {
    if (!enabled) return context.skip();
    const { userId } = await invited();
    const unlock = await lockUser(userId);
    const write = writer(failurePool()).query(LOG, [userId]);
    await sleep(DATABASE_POOL_OPTIONS.statement_timeout! + 1_000);
    expect(await failures(userId)).toBe(0);
    await unlock();
    await write;
    expect(await failures(userId)).toBe(1);
  }, 30_000);

  // Production has no bound here; this shows what a bound would do (the reason it was removed).
  it("with a bound set, gives up, records nothing and keeps working", async (context) => {
    if (!enabled) return context.skip();
    const { userId } = await invited();
    const pool = failurePool({ statement_timeout: 500, query_timeout: 2_000 });
    const unlock = await lockUser(userId);
    await expect(writer(pool).query(LOG, [userId])).rejects.toMatchObject({ code: "57014" });
    await unlock();
    expect(await failures(userId)).toBe(0);
    await writer(pool).query(LOG, [userId]);
    expect(await failures(userId)).toBe(1);
    expect(pool.totalCount).toBeLessThanOrEqual(1);
  });

  it("survives a connection terminated in the middle of a write and frees it", async (context) => {
    if (!enabled) return context.skip();
    const { userId } = await invited();
    const pool = failurePool();
    const unlock = await lockUser(userId);
    const write = writer(pool).query(LOG, [userId]);
    const rejected = expect(write).rejects.toThrow();
    await sleep(500);
    await disposable.pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'",
      [login.name],
    );
    await rejected;
    await unlock();
    expect(await failures(userId)).toBe(0);
    await writer(pool).query(LOG, [userId]);
    expect(await failures(userId)).toBe(1);
  });

  it("bounds a slow command and the wait for a saturated pool", async (context) => {
    if (!enabled) return context.skip();
    const pool = mainPool({
      max: 1,
      // Wide margins: opening a connection on a loaded machine can take hundreds of milliseconds.
      statement_timeout: 4_000,
      query_timeout: 6_000,
      connectionTimeoutMillis: 2_000,
    });
    const database = createGatedDatabase(pool, { deadlineMs: null });
    const slow = expect(database.query("SELECT pg_sleep(10)")).rejects.toMatchObject({
      code: "57014",
    });
    await sleep(100);
    await expect(database.query("SELECT 1")).rejects.toThrow(/timeout/);
    await slow;
    expect((await database.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });
});

describe("parallel TOTP guesses on the real database", () => {
  it("evaluates at most six codes before the lockout", async (context) => {
    if (!enabled) return context.skip();
    const { email, userId } = await invited();
    const secret = randomBytes(20);
    await disposable.pool.query(
      "UPDATE users SET state = 'active', activated_at = now() WHERE id = $1",
      [userId],
    );
    await disposable.pool.query(
      "INSERT INTO totp_factors (user_id, secret_enc, confirmed_at) VALUES ($1, $2, now())",
      [userId, sealSecret(totpKey, secret)],
    );
    const channelSecret = randomBytes(32);
    const service = createAuthVerifier({
      pool: createGatedDatabase(mainPool(), { deadlineMs: VERIFIER_LIMITS.commandDeadlineMs }),
      failureLog: writer(failurePool()),
      rpId: "localhost",
      rpName: "test",
      origins: ["http://localhost:3000"],
      totpKey,
      issuer: "test",
    });
    // Queue and waits are widened so that every request is admitted: this tests the lockout, not
    // the queue (which would otherwise refuse most of the burst).
    const server = createVerifierServer({
      service,
      channelSecret,
      limits: { maxQueued: 100, maxRestrictedQueued: 100, maxQueueWaitMs: 20_000 },
    });
    await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    try {
      const client = createVerifierClient({
        secret: channelSecret,
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
      });
      const near = [-2, -1, 0, 1, 2].map((offset) =>
        totpCodeAt(secret, stepAt(Date.now()) + offset),
      );
      const wrong = ["000000", "111111", "222222", "333333", "444444", "555555"].find(
        (code) => !near.includes(code),
      )!;
      const replies = await Promise.all(
        Array.from({ length: 25 }, () => client.call("/totp/login", { email, code: wrong })),
      );
      expect(replies.map((reply) => reply.status)).toEqual(Array(25).fill(401));
      const evaluated = await failures(userId); // one event per code actually compared
      expect(evaluated).toBeGreaterThanOrEqual(5);
      expect(evaluated).toBeLessThanOrEqual(6);
      const right = await client.call("/totp/login", {
        email,
        code: totpCodeAt(secret, stepAt(Date.now())),
      });
      expect(right.status).toBe(401);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
