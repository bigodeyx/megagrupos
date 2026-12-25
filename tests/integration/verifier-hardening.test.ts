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

function mainPool(overrides: Partial<VerifierPoolOptions> = {}) {
  const config = { ...DATABASE_POOL_OPTIONS, ...overrides };
  const pool = new Pool({ connectionString: login.url, ...config });
  pool.on("error", () => undefined);
  pools.push(pool);
  return pool;
}

async function invited() {
  const email = `t2-${Date.now().toString(36)}-${seq++}@example.test`;
  const { userId } = await createInvitedUser(disposable.pool, { email, displayName: "Teste" });
  return { email, userId };
}
const attempts = async (userId: number) =>
  (
    await disposable.pool.query(
      "SELECT outcome FROM auth_attempts WHERE user_id = $1 ORDER BY id",
      [userId],
    )
  ).rows.map((row) => row.outcome as string);

const RESERVE = "SELECT * FROM auth_verifier_begin_secret_login($1, 'totp_login', 3000)";
const DECIDE = "SELECT * FROM auth_verifier_finish_totp_login($1, NULL, $2)";
const database = (pool: Pool) => createGatedDatabase(pool, { deadlineMs: null });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An active account with a confirmed TOTP factor. */
async function enrolled() {
  const person = await invited();
  const secret = randomBytes(20);
  await disposable.pool.query(
    "UPDATE users SET state = 'active', activated_at = now() WHERE id = $1",
    [person.userId],
  );
  await disposable.pool.query(
    "INSERT INTO totp_factors (user_id, secret_enc, confirmed_at) VALUES ($1, $2, now())",
    [person.userId, sealSecret(totpKey, secret)],
  );
  return { ...person, secret };
}

/** Holds FOR UPDATE on the user row. */
async function lockUser(userId: number) {
  const client = await disposable.pool.connect();
  await client.query("BEGIN");
  await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
  return async () => {
    await client.query("COMMIT");
    client.release();
  };
}

describe("the verifier's database pool", () => {
  it("evaluates nothing when it is saturated: no reservation, no comparison", async (context) => {
    if (!enabled) return context.skip();
    const { email, userId } = await enrolled();
    const pool = mainPool();
    const busy = Array.from({ length: 5 }, () => pool.query("SELECT pg_sleep(1.5)"));
    await sleep(300);
    await expect(database(pool).query(RESERVE, [email])).rejects.toThrow(/timeout/);
    expect(await attempts(userId)).toEqual([]);
    await Promise.all(busy);
  });

  it("reserves under a locked user row; the decision gives up and the guess stays counted", async (context) => {
    if (!enabled) return context.skip();
    const { email, userId } = await enrolled();
    const db = database(mainPool());
    const unlock = await lockUser(userId);
    const { rows } = await db.query(RESERVE, [email]);
    await expect(db.query(DECIDE, [rows[0].out_attempt, randomBytes(32)])).rejects.toMatchObject({
      code: "55P03", // lock_timeout
    });
    await unlock();
    expect(await attempts(userId)).toEqual(["pending"]);
    expect((await db.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });

  it("survives a connection terminated in the middle of a decision and keeps the count", async (context) => {
    if (!enabled) return context.skip();
    const { email, userId } = await enrolled();
    const db = database(mainPool());
    const { rows } = await db.query(RESERVE, [email]);
    const unlock = await lockUser(userId);
    const rejected = expect(
      db.query(DECIDE, [rows[0].out_attempt, randomBytes(32)]),
    ).rejects.toThrow();
    await sleep(300);
    await disposable.pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'",
      [login.name],
    );
    await rejected;
    await unlock();
    expect(await attempts(userId)).toEqual(["pending"]);
    expect((await db.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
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
  it("evaluates exactly five codes before the lockout", async (context) => {
    if (!enabled) return context.skip();
    const { email, userId, secret } = await enrolled();
    const channelSecret = randomBytes(32);
    const service = createAuthVerifier({
      pool: createGatedDatabase(mainPool(), { deadlineMs: VERIFIER_LIMITS.commandDeadlineMs }),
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
      limits: {
        maxQueued: 100,
        maxRestrictedQueued: 100,
        maxQueueWaitMs: 20_000,
        maxPendingTotpResponses: 100,
      },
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
      // Five reservations, each decided once; the other twenty never got a secret to compare.
      expect(await attempts(userId)).toEqual(Array(5).fill("rejected"));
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
