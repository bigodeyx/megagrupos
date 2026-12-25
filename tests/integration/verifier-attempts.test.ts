import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { configureAuth, createInvitedUser } from "../../src/auth/operator.ts";
import { openSecret, sealSecret } from "../../src/auth/secret-box.ts";
import { generateRecoveryCodes, hashRecoveryCode } from "../../src/auth/tokens.ts";
import { stepAt, totpCodeAt } from "../../src/auth/totp.ts";
import { createVerifierClient } from "../../src/auth/verifier-client.ts";
import { openVerifierDatabases } from "../../src/auth-verifier/databases.ts";
import type { VerifierLimits } from "../../src/auth-verifier/gate.ts";
import { createVerifierServer } from "../../src/auth-verifier/server.ts";
import { createAuthVerifier } from "../../src/auth-verifier/service.ts";
import { createShutdown } from "../../src/auth-verifier/shutdown.ts";
import { createSyntheticAuthenticator } from "../support/synthetic-authenticator.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// EXPERIMENT (docs/STAGE-5-S5-TOTP-ARCHITECTURE-PROPOSAL.md, section 8): reserved attempts against
// real PostgreSQL, with the real HTTP client, the real wiring and the real limits unless a test says
// otherwise. Synthetic data only.
const RP_ID = "localhost";
const ORIGIN = "http://localhost:3000";
const totpKey = randomBytes(32);
const channelSecret = randomBytes(32);

let disposable: DisposableDatabase;
let enabled = false;
let login: LoginRole;
const cleanups: (() => Promise<unknown>)[] = [];
let seq = 0;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  enabled = await canCreateRoles(disposable.pool);
  if (!enabled) return;
  login = await createLoginRole(disposable.pool, disposable.name, "megagrupos_auth_verifier");
  await configureAuth(disposable.pool, RP_ID, [ORIGIN]);
});
afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  await login?.drop();
  await disposable.drop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sql = async (text: string, values?: unknown[]) =>
  (await disposable.pool.query(text, values)).rows;
const outcomes = async (userId: number) =>
  (await sql("SELECT outcome FROM auth_attempts WHERE user_id = $1 ORDER BY id", [userId])).map(
    (row) => row.outcome as string,
  );
const sessionsOf = async (userId: number) =>
  Number((await sql("SELECT count(*) AS n FROM sessions WHERE user_id = $1", [userId]))[0].n);
const verifierBackendsBusy = async () =>
  Number(
    (
      await sql(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE usename = $1 AND state <> 'idle'",
        [login.name],
      )
    )[0].n,
  );

async function verifier(
  options: { url?: string; limits?: Partial<VerifierLimits> } = {},
): Promise<Verifier> {
  const databases = openVerifierDatabases(options.url ?? login.url, () => undefined);
  const reports: string[] = [];
  const service = createAuthVerifier({
    ...databases.service,
    rpId: RP_ID,
    rpName: "MegaGrupos (test)",
    origins: [ORIGIN],
    totpKey,
    issuer: "MegaGrupos",
  });
  const server = createVerifierServer({
    service,
    channelSecret,
    limits: options.limits,
    report: (event) => reports.push(event),
  });
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const client = createVerifierClient({
    secret: channelSecret,
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    server.close();
    await vi.waitFor(() => expect(server.pendingRequests()).toBe(0), { timeout: 15_000 });
    await databases.main.end();
  };
  cleanups.push(close);
  return { databases, service, server, client, reports, close };
}
type Verifier = {
  databases: ReturnType<typeof openVerifierDatabases>;
  service: ReturnType<typeof createAuthVerifier>;
  server: ReturnType<typeof createVerifierServer>;
  client: ReturnType<typeof createVerifierClient>;
  reports: string[];
  close: () => Promise<void>;
};

/** An active account with a confirmed TOTP factor, inserted directly. */
async function account(prefix = "a") {
  const email = `${prefix}-${Date.now().toString(36)}-${seq++}@example.test`;
  const { userId, invitationToken } = await createInvitedUser(disposable.pool, {
    email,
    displayName: "Teste",
  });
  const secret = randomBytes(20);
  await sql("UPDATE users SET state = 'active', activated_at = now() WHERE id = $1", [userId]);
  await sql("INSERT INTO totp_factors (user_id, secret_enc, confirmed_at) VALUES ($1, $2, now())", [
    userId,
    sealSecret(totpKey, secret),
  ]);
  const right = () => totpCodeAt(secret, stepAt(Date.now()));
  const wrong = () => {
    const near = [-3, -2, -1, 0, 1, 2, 3].map((o) => totpCodeAt(secret, stepAt(Date.now()) + o));
    return ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777"].find(
      (code) => !near.includes(code),
    )!;
  };
  return { userId, email, invitationToken, right, wrong };
}
type Account = Awaited<ReturnType<typeof account>>;

async function recoveryCodes(userId: number) {
  const { codes } = generateRecoveryCodes(10);
  for (const code of codes) {
    await sql("INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1, $2)", [
      userId,
      hashRecoveryCode(code),
    ]);
  }
  return codes;
}

async function attempt(
  v: Pick<Verifier, "client">,
  email: string,
  code: string,
  path = "/totp/login",
) {
  const startedAt = performance.now();
  const reply = await v.client.call(path, { email, code });
  return { status: reply.status, body: reply.body, ms: performance.now() - startedAt };
}

/** A transaction of the administrator holding a lock until released. */
async function holding(statement: string, values?: unknown[]) {
  const holder: PoolClient = await disposable.pool.connect();
  await holder.query("BEGIN");
  await holder.query(statement, values);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.query("COMMIT");
    holder.release();
  };
  cleanups.push(release);
  return release;
}
const lockUser = (userId: number) =>
  holding("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);

const atFixedInstant = (ms: number) => {
  expect(ms).toBeGreaterThanOrEqual(3_990);
  expect(ms).toBeLessThan(4_700);
};

/** A TCP proxy between the verifier and PostgreSQL that can lose traffic. */
async function proxy() {
  const target = new URL(login.url);
  const state = {
    /** Nothing passes in either direction, also for new connections. */
    blackHole: false,
    /** Once a statement containing this text is forwarded, its replies are dropped. */
    loseReplyOf: null as string | null,
    /** The connection is cut instead of forwarding a statement containing this text. */
    cutBefore: null as string | null,
  };
  const sockets: Socket[] = [];
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    sockets.push(client, upstream);
    let deaf = false;
    client.on("data", (chunk) => {
      if (state.blackHole) return;
      if (state.cutBefore && chunk.includes(state.cutBefore)) {
        client.destroy();
        upstream.destroy();
        return;
      }
      if (state.loseReplyOf && chunk.includes(state.loseReplyOf)) deaf = true;
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (!state.blackHole && !deaf) client.write(chunk);
    });
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
    client.on("close", () => upstream.end());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(login.url);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { url: url.href, state };
}

/** A real verifier process. */
async function spawnVerifier() {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(chosen));
    });
  });
  const directory = mkdtempSync(join(tmpdir(), "mg-verifier-"));
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--no-warnings",
      "--experimental-strip-types",
      fileURLToPath(new URL("../../scripts/auth-verifier.ts", import.meta.url)),
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        DATABASE_URL_AUTH_VERIFIER: login.url,
        AUTH_TOTP_KEY: totpKey.toString("hex"),
        AUTH_CHANNEL_SECRET: channelSecret.toString("hex"),
        WEBAUTHN_RP_ID: RP_ID,
        WEBAUTHN_ORIGINS: ORIGIN,
        AUTH_VERIFIER_LISTEN: `127.0.0.1:${port}`,
      } as unknown as NodeJS.ProcessEnv,
    },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let output = "";
  child.stdout!.on("data", (chunk) => (output += String(chunk)));
  const kill = async () => {
    child.kill("SIGKILL");
    await exited;
    rmSync(directory, { recursive: true, force: true });
  };
  cleanups.push(kill);
  await vi.waitFor(() => expect(output).toContain("listening"), { timeout: 20_000 });
  const client = createVerifierClient({ secret: channelSecret, host: "127.0.0.1", port });
  return { client, kill };
}

describe("concurrency", () => {
  it("two verifier processes with production limits reserve exactly five guesses", async (context) => {
    if (!enabled) return context.skip();
    const processes = [await spawnVerifier(), await spawnVerifier()];
    const user = await account();
    const statuses: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const replies = await Promise.all(
        Array.from({ length: 12 }, (_, i) => attempt(processes[i % 2]!, user.email, user.wrong())),
      );
      statuses.push(...replies.map((reply) => reply.status));
    }
    expect(statuses.filter((status) => status !== 401 && status !== 503)).toEqual([]);
    expect(await outcomes(user.userId)).toEqual(Array(5).fill("rejected"));
    expect(await sessionsOf(user.userId)).toBe(0);
    for (const one of processes) await one.kill();
  }, 90_000);

  it("25 admitted requests over two instances: exactly five compared", async (context) => {
    if (!enabled) return context.skip();
    const wide = {
      maxQueued: 100,
      maxRestrictedQueued: 100,
      maxQueueWaitMs: 20_000,
      maxPendingTotpResponses: 100,
    };
    const [one, two] = [await verifier({ limits: wide }), await verifier({ limits: wide })];
    const user = await account();
    const replies = await Promise.all(
      Array.from({ length: 25 }, (_, i) => attempt(i % 2 ? one : two, user.email, user.wrong())),
    );
    expect(replies.every((reply) => reply.status === 401 || reply.status === 503)).toBe(true);
    expect(await outcomes(user.userId)).toEqual(Array(5).fill("rejected"));
    await one.close();
    await two.close();
  }, 60_000);

  it("is refused by the database under any other isolation level", async (context) => {
    if (!enabled) return context.skip();
    const user = await account();
    const client = await disposable.pool.connect();
    try {
      for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
        await client.query(`BEGIN ISOLATION LEVEL ${level}`);
        await expect(
          client.query("SELECT * FROM auth_verifier_begin_secret_login($1, 'totp_login', 3000)", [
            user.email,
          ]),
        ).rejects.toMatchObject({ code: "25001" });
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
  });
});

describe("the limit: at most five guesses that are not successes, in fifteen minutes", () => {
  it("successes do not count; TOTP, recovery and old events share the limit", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await account();
    const codes = await recoveryCodes(user.userId);
    // Old-source failure (the previous verifier's event) plus new ones.
    await sql("SELECT auth_verifier_log_rejection('totp_rejected', $1, 'code')", [user.userId]);
    expect((await attempt(v, user.email, user.wrong())).status).toBe(401);
    expect((await attempt(v, user.email, "no-such-code", "/recovery-code/login")).status).toBe(401);
    expect((await attempt(v, user.email, user.right())).status).toBe(200);
    expect((await attempt(v, user.email, codes[0]!, "/recovery-code/login")).status).toBe(200);
    expect((await attempt(v, user.email, user.wrong())).status).toBe(401);
    expect((await attempt(v, user.email, "no-such-code", "/recovery-code/login")).status).toBe(401);
    expect(await outcomes(user.userId)).toEqual([
      "rejected",
      "rejected",
      "succeeded",
      "succeeded",
      "rejected",
      "rejected",
    ]);
    // Five non-successes: everything by secret is refused, on the new and on the old functions.
    expect((await attempt(v, user.email, codes[1]!, "/recovery-code/login")).status).toBe(401);
    await sleep(31_000); // a fresh TOTP step, so only the lockout can refuse it
    expect((await attempt(v, user.email, user.right())).status).toBe(401);
    expect(await outcomes(user.userId)).toHaveLength(6);
    const old = await v.databases.main.query(
      "SELECT out_status FROM auth_verifier_accept_totp($1, $2, $3)",
      [user.userId, stepAt(Date.now()) + 1, randomBytes(32)],
    );
    expect(old.rows[0].out_status).toBe("rejected_locked");
    await v.close();
  }, 90_000);

  it("limits the confirmation of a new factor in the same way", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await account();
    await sql("UPDATE totp_factors SET revoked_at = now() WHERE user_id = $1", [user.userId]);
    await sql("UPDATE users SET state = 'invited', activated_at = NULL WHERE id = $1", [
      user.userId,
    ]);
    const redeemed = await v.service.redeemInvitation(user.invitationToken);
    if (!redeemed.ok) throw new Error("invitation refused");
    const begun = await v.service.beginTotp(redeemed.token);
    if (!begun.ok) throw new Error("enrolment refused");
    for (let i = 0; i < 7; i += 1) {
      expect(await v.service.confirmTotp(redeemed.token, "000000")).toEqual({ ok: false });
    }
    expect(await outcomes(user.userId)).toEqual(Array(5).fill("rejected"));
    await v.close();
  });
});

/**
 * One fault applied to the database; a right and a wrong code of two accounts answer it.
 * `before`: the fault hits the reservation (nothing may be compared).
 */
const trigger = (table: string, event: "INSERT" | "UPDATE") => ({
  apply: async () => {
    await sql(`CREATE TRIGGER injected BEFORE ${event} ON ${table}
                 FOR EACH ROW EXECUTE FUNCTION injected_fault()`);
    return () => sql(`DROP TRIGGER injected ON ${table}`);
  },
});
const revoke = (privilege: string, table: string) => ({
  apply: async () => {
    await sql(`REVOKE ${privilege} ON ${table} FROM megagrupos_definer`);
    return () => sql(`GRANT ${privilege} ON ${table} TO megagrupos_definer`);
  },
});
const tableLock = (table: string, mode = "EXCLUSIVE") => ({
  apply: () => holding(`LOCK TABLE ${table} IN ${mode} MODE`),
});

const FAULTS: {
  name: string;
  before: boolean;
  apply: (users: Account[]) => Promise<() => Promise<unknown>>;
}[] = [
  {
    name: "user rows locked",
    before: false,
    apply: async (users) => {
      const releases = [await lockUser(users[0]!.userId), await lockUser(users[1]!.userId)];
      return async () => {
        for (const release of releases) await release();
      };
    },
  },
  { name: "auth_throttle locked", before: true, ...tableLock("auth_throttle") },
  { name: "auth_attempts locked", before: true, ...tableLock("auth_attempts") },
  { name: "sessions locked", before: false, ...tableLock("sessions") },
  { name: "auth_events locked", before: false, ...tableLock("auth_events") },
  { name: "disk full on auth_throttle", before: true, ...trigger("auth_throttle", "UPDATE") },
  { name: "disk full on reserving", before: true, ...trigger("auth_attempts", "INSERT") },
  { name: "disk full on deciding", before: false, ...trigger("auth_attempts", "UPDATE") },
  { name: "disk full on sessions", before: false, ...trigger("sessions", "INSERT") },
  {
    name: "disk full on verifications",
    before: false,
    ...trigger("login_verifications", "INSERT"),
  },
  { name: "disk full on events", before: false, ...trigger("auth_events", "INSERT") },
  { name: "disk full on the factor", before: false, ...trigger("totp_factors", "UPDATE") },
  { name: "no INSERT on attempts", before: true, ...revoke("INSERT", "auth_attempts") },
  { name: "no UPDATE on attempts", before: false, ...revoke("UPDATE", "auth_attempts") },
  { name: "no INSERT on sessions", before: false, ...revoke("INSERT", "sessions") },
  { name: "no INSERT on events", before: false, ...revoke("INSERT", "auth_events") },
];

describe("fault × code: the answer never tells a right code from a wrong one", () => {
  beforeAll(async () => {
    if (!enabled) return;
    // 53100 is disk_full. SIMULATED: a really full volume was not available.
    await sql(`CREATE FUNCTION injected_fault() RETURNS trigger LANGUAGE plpgsql AS $$
               BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '53100'; END $$`);
    // A row for the sentinel and for each case must exist for the UPDATE trigger to fire.
  });

  it.for(FAULTS)("$name", { timeout: 30_000 }, async (fault, context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const users = [await account("r"), await account("w")];
    // Give each account its throttle row, so that an UPDATE of it happens under the fault.
    for (const user of users) {
      await sql("INSERT INTO auth_throttle (user_id) VALUES ($1)", [user.userId]);
    }
    const undo = await fault.apply(users);
    let right, wrong;
    try {
      [right, wrong] = await Promise.all([
        attempt(v, users[0]!.email, users[0]!.right()),
        attempt(v, users[1]!.email, users[1]!.wrong()),
      ]);
      await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 10_000 });
    } finally {
      await undo();
    }
    const status = fault.before ? 503 : 401;
    expect([right.status, wrong.status]).toEqual([status, status]);
    expect([right.body, wrong.body]).toEqual([{ ok: false }, { ok: false }]);
    if (!fault.before) {
      atFixedInstant(right.ms);
      atFixedInstant(wrong.ms);
      expect(Math.abs(right.ms - wrong.ms)).toBeLessThan(250);
    }
    // Nothing was issued; a guess that was reserved is still counted.
    expect((await sessionsOf(users[0]!.userId)) + (await sessionsOf(users[1]!.userId))).toBe(0);
    for (const user of users) {
      const left = await outcomes(user.userId);
      expect(left).toHaveLength(fault.before ? 0 : 1);
      expect(left).not.toContain("succeeded");
    }
    expect(await verifierBackendsBusy()).toBe(0);
    await v.close();
  });

  it("a read-only database: 503 for both, nothing reserved", async (context) => {
    if (!enabled) return context.skip();
    const users = [await account("r"), await account("w")];
    await sql(`ALTER ROLE ${login.name} SET default_transaction_read_only = on`);
    try {
      const v = await verifier();
      const [right, wrong] = await Promise.all([
        attempt(v, users[0]!.email, users[0]!.right()),
        attempt(v, users[1]!.email, users[1]!.wrong()),
      ]);
      expect([right.status, wrong.status]).toEqual([503, 503]);
      const unknown = await attempt(v, "nobody@example.test", "000000");
      expect(unknown.status).toBe(503);
      expect(v.reports.every((line) => line.endsWith("code=25006"))).toBe(true);
      await v.close();
    } finally {
      await sql(`ALTER ROLE ${login.name} RESET default_transaction_read_only`);
    }
    expect(await outcomes(users[0]!.userId)).toEqual([]);
  });

  it("an unknown account and a locked one answer like a wrong code", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await account();
    const locked = await account();
    for (let i = 0; i < 5; i += 1) {
      await sql("SELECT auth_verifier_log_rejection('totp_rejected', $1, 'code')", [locked.userId]);
    }
    const replies = await Promise.all([
      attempt(v, user.email, user.wrong()),
      attempt(v, "nobody@example.test", "000000"),
      attempt(v, locked.email, locked.right()),
    ]);
    expect(replies.map((reply) => reply.status)).toEqual([401, 401, 401]);
    for (const reply of replies) atFixedInstant(reply.ms);
    expect(
      Number((await sql("SELECT count(*) AS n FROM auth_attempts WHERE user_id = 0"))[0].n),
    ).toBe(0);
    await v.close();
  });
});

describe("a user row locked for 50 seconds", () => {
  it("answers every code alike, frees every slot, counts five guesses and issues nothing", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await account();
    const unlock = await lockUser(user.userId);
    const replies: Promise<Awaited<ReturnType<typeof attempt>>>[] = [];
    const startedAt = Date.now();
    for (let i = 0; Date.now() - startedAt < 50_000; i += 1) {
      replies.push(attempt(v, user.email, i % 2 ? user.right() : user.wrong()));
      await sleep(2_500);
    }
    const all = await Promise.all(replies);
    expect(all.map((reply) => reply.status)).toEqual(all.map(() => 401));
    for (const reply of all) atFixedInstant(reply.ms);
    // Still locked: nothing is left waiting.
    expect(v.server.pendingRequests()).toBe(0);
    expect(await verifierBackendsBusy()).toBe(0);
    await unlock();
    expect(await outcomes(user.userId)).toEqual(Array(5).fill("pending"));
    expect(await sessionsOf(user.userId)).toBe(0);
    await v.close();
  }, 90_000);

  it("released within the lock wait, the right code signs in and the wrong one does not", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const users = [await account(), await account()];
    for (const first of ["right", "wrong"] as const) {
      const releases = [await lockUser(users[0]!.userId), await lockUser(users[1]!.userId)];
      const order = first === "right" ? [0, 1] : [1, 0];
      const pending = order.map((i) =>
        attempt(v, users[i]!.email, i === 0 ? users[0]!.right() : users[1]!.wrong()),
      );
      await sleep(400);
      for (const release of releases) await release();
      const replies = await Promise.all(pending);
      expect(replies.map((reply) => reply.status)).toEqual(order.map((i) => (i === 0 ? 200 : 401)));
      for (const reply of replies) atFixedInstant(reply.ms);
      if (first === "right") await sleep(31_000); // the next TOTP step
    }
    await v.close();
  }, 90_000);
});

describe("the database deadline", () => {
  const begin = async (user: Account, ttl: number) =>
    (
      await sql("SELECT * FROM auth_verifier_begin_secret_login($1, 'totp_login', $2)", [
        user.email,
        ttl,
      ])
    )[0].out_attempt as string;
  const finish = (id: string, step: number | null) =>
    sql("SELECT * FROM auth_verifier_finish_totp_login($1, $2, $3)", [id, step, randomBytes(32)]);

  it.for([
    ["a lock on the user row, before the first check", "SELECT 1 FROM users FOR UPDATE", false],
    ["a lock on sessions, after the first check", "LOCK TABLE sessions IN EXCLUSIVE MODE", true],
  ] as const)("%s: a late right code issues nothing", async ([, lock, rolledBack], context) => {
    if (!enabled) return context.skip();
    const user = await account();
    const id = await begin(user, 300);
    const release = await holding(lock);
    const decided = finish(id, stepAt(Date.now()));
    const outcome = rolledBack
      ? expect(decided).rejects.toMatchObject({ code: "MG001" })
      : expect(decided).resolves.toMatchObject([{ out_status: "rejected_deadline" }]);
    await sleep(600);
    await release();
    await outcome;
    expect(await sessionsOf(user.userId)).toBe(0);
    expect(await outcomes(user.userId)).toEqual([rolledBack ? "pending" : "expired"]);
    const [factor] = await sql("SELECT last_step FROM totp_factors WHERE user_id = $1", [
      user.userId,
    ]);
    expect(Number(factor.last_step)).toBe(0);
  });

  it("a reservation is decided once, and never changed or deleted", async (context) => {
    if (!enabled) return context.skip();
    const user = await account();
    const id = await begin(user, 3000);
    expect((await finish(id, null))[0].out_status).toBe("rejected_code");
    expect((await finish(id, stepAt(Date.now())))[0].out_status).toBe("rejected_attempt");
    for (const statement of [
      "UPDATE auth_attempts SET outcome = 'succeeded' WHERE id = $1",
      "DELETE FROM auth_attempts WHERE id = $1",
    ]) {
      await expect(sql(statement, [id])).rejects.toMatchObject({ code: "42501" });
    }
    await expect(sql("TRUNCATE auth_attempts")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("network faults between the verifier and PostgreSQL", () => {
  async function behindProxy() {
    const net = await proxy();
    const v = await verifier({ url: net.url });
    // One connection is already open, as in a running process.
    await v.databases.main.query("SELECT 1");
    return { v, net };
  }
  /** Bounded on every side: no request, slot or client connection is left occupied. */
  async function expectNothingStuck(v: Verifier) {
    await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 8_000 });
    await vi.waitFor(
      () => expect(v.databases.main.totalCount - v.databases.main.idleCount).toBe(0),
      { timeout: 8_000 },
    );
    expect(v.databases.main.waitingCount).toBe(0);
  }

  it("a black hole: 503 in bounded time, connections destroyed, shutdown possible", async (context) => {
    if (!enabled) return context.skip();
    const { v, net } = await behindProxy();
    const user = await account();
    net.state.blackHole = true;
    // The open connection (query_timeout), then a new one (connection timeout).
    for (const limit of [3_900, 1_900]) {
      const reply = await attempt(v, user.email, user.right());
      expect(reply.status).toBe(503);
      expect(reply.ms).toBeLessThan(limit);
    }
    await expectNothingStuck(v);
    expect(v.databases.main.totalCount).toBe(0);
    const codes: number[] = [];
    await createShutdown({
      server: v.server,
      pools: [v.databases.main],
      log: () => undefined,
      exit: (code) => codes.push(code),
    })();
    expect(codes).toEqual([0]);
    expect(await outcomes(user.userId)).toEqual([]);
  }, 30_000);

  it.for([
    ["the reservation", "begin_secret_login", 503, ["pending"], 0],
    ["the decision (an ambiguous COMMIT)", "finish_totp_login", 401, ["succeeded"], 1],
  ] as const)(
    "the reply of %s is lost",
    { timeout: 30_000 },
    async ([, statement, status, left, sessions], context) => {
      if (!enabled) return context.skip();
      const { v, net } = await behindProxy();
      const user = await account();
      net.state.loseReplyOf = statement;
      const reply = await attempt(v, user.email, user.right());
      expect(reply.status).toBe(status);
      expect(reply.body).toEqual({ ok: false }); // no token, whatever was committed
      expect(await outcomes(user.userId)).toEqual(left);
      expect(await sessionsOf(user.userId)).toBe(sessions);
      await expectNothingStuck(v);
      await v.close();
    },
  );

  it.for([
    ["before the reservation", "begin_secret_login", 503, []],
    ["before the decision", "finish_totp_login", 401, ["pending"]],
  ] as const)("the connection is cut %s", async ([, statement, status, left], context) => {
    if (!enabled) return context.skip();
    const { v, net } = await behindProxy();
    const user = await account();
    net.state.cutBefore = statement;
    expect((await attempt(v, user.email, user.right())).status).toBe(status);
    expect(await outcomes(user.userId)).toEqual(left);
    expect(await sessionsOf(user.userId)).toBe(0);
    await expectNothingStuck(v);
    await v.close();
  });
});

describe("what an undelivered session leaves behind", () => {
  const snapshot = async (userId: number) => ({
    user: (await sql("SELECT state FROM users WHERE id = $1", [userId]))[0].state as string,
    step: Number(
      (
        await sql("SELECT coalesce(max(last_step), 0) AS n FROM totp_factors WHERE user_id = $1", [
          userId,
        ])
      )[0].n,
    ),
    unusedCodes: Number(
      (
        await sql(
          "SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL",
          [userId],
        )
      )[0].n,
    ),
    events: (
      await sql("SELECT kind FROM auth_events WHERE user_id = $1 ORDER BY id", [userId])
    ).map((row) => row.kind as string),
  });

  it("TOTP: the step is spent and an issue is audited; nothing else changes", async (context) => {
    if (!enabled) return context.skip();
    const net = await proxy();
    const v = await verifier({ url: net.url });
    const user = await account();
    await recoveryCodes(user.userId);
    const before = await snapshot(user.userId);
    net.state.loseReplyOf = "finish_totp_login";
    const code = user.right();
    expect((await attempt(v, user.email, code)).status).toBe(401);
    const after = await snapshot(user.userId);
    expect(after).toEqual({
      ...before,
      step: after.step,
      events: [...before.events, "totp_session_issued"],
    });
    expect(after.step).toBeGreaterThan(before.step);
    // The same code is refused (and counts); the orphan expires 15 minutes after it was issued.
    net.state.loseReplyOf = null;
    expect((await attempt(v, user.email, code)).status).toBe(401);
    const [orphan] = await sql(
      "SELECT extract(epoch FROM expires_at - created_at) AS life, aal FROM sessions WHERE user_id = $1",
      [user.userId],
    );
    expect([Number(orphan.life), orphan.aal]).toEqual([900, 1]);
    await v.close();
  }, 30_000);

  it("recovery code: the code is consumed for good", async (context) => {
    if (!enabled) return context.skip();
    const net = await proxy();
    const v = await verifier({ url: net.url });
    const user = await account();
    const codes = await recoveryCodes(user.userId);
    net.state.loseReplyOf = "finish_recovery_login";
    const reply = await attempt(v, user.email, codes[0]!, "/recovery-code/login");
    // This route keeps its T2 statuses: the outcome is unknown.
    expect(reply.status).toBe(500);
    expect((await snapshot(user.userId)).unusedCodes).toBe(9);
    expect(await sessionsOf(user.userId)).toBe(1);
    await v.close();
  }, 30_000);
});

describe("a confirmation whose reply is lost", () => {
  it("stays confirmed although the caller got a failure", async (context) => {
    if (!enabled) return context.skip();
    const net = await proxy();
    const v = await verifier({ url: net.url });
    const user = await account();
    await sql("UPDATE totp_factors SET revoked_at = now() WHERE user_id = $1", [user.userId]);
    await sql("UPDATE users SET state = 'invited', activated_at = NULL WHERE id = $1", [
      user.userId,
    ]);
    const redeemed = await v.service.redeemInvitation(user.invitationToken);
    if (!redeemed.ok) throw new Error("invitation refused");
    const begun = await v.service.beginTotp(redeemed.token);
    if (!begun.ok) throw new Error("enrolment refused");
    const [factor] = await sql(
      "SELECT secret_enc FROM totp_factors WHERE user_id = $1 AND revoked_at IS NULL",
      [user.userId],
    );
    const code = totpCodeAt(openSecret(totpKey, factor.secret_enc), stepAt(Date.now()));
    net.state.loseReplyOf = "finish_totp_confirm";
    const reply = await v.client.call("/totp/confirm", { session: redeemed.token, code });
    expect(reply.status).toBe(500);
    const [after] = await sql(
      "SELECT confirmed_at IS NOT NULL AS confirmed FROM totp_factors WHERE user_id = $1 AND revoked_at IS NULL",
      [user.userId],
    );
    expect(after.confirmed).toBe(true);
    expect(await outcomes(user.userId)).toEqual(["succeeded"]);
    await v.close();
  }, 30_000);
});

describe("interruptions and restarts", () => {
  it("a killed verifier leaves the guess counted and no session", async (context) => {
    if (!enabled) return context.skip();
    const first = await spawnVerifier();
    const user = await account();
    const unlock = await lockUser(user.userId);
    const lost = attempt(first, user.email, user.wrong()).catch(() => undefined);
    await vi.waitFor(async () => expect(await outcomes(user.userId)).toEqual(["pending"]), {
      interval: 20,
    });
    await first.kill();
    await lost;
    await unlock();
    await vi.waitFor(async () => expect(await verifierBackendsBusy()).toBe(0));
    const after = await outcomes(user.userId);
    expect(after).toHaveLength(1);
    expect(after).not.toContain("succeeded");
    expect(await sessionsOf(user.userId)).toBe(0);
    const second = await spawnVerifier(); // restart: the count is in the database
    for (let i = 0; i < 6; i += 1) await attempt(second, user.email, user.wrong());
    expect(await outcomes(user.userId)).toHaveLength(5);
    await second.kill();
  }, 90_000);

  it("a graceful shutdown ends by itself while a user row stays locked", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await account();
    await lockUser(user.userId);
    const reply = attempt(v, user.email, user.wrong());
    await vi.waitFor(async () => expect(await outcomes(user.userId)).toEqual(["pending"]), {
      interval: 20,
    });
    const codes: number[] = [];
    const startedAt = Date.now();
    await createShutdown({
      server: v.server,
      pools: [v.databases.main],
      log: () => undefined,
      exit: (code) => codes.push(code),
    })();
    expect(codes).toEqual([0]);
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect((await reply).status).toBe(401);
  }, 30_000);
});

describe("passkey of another account while secret routes are stuck", () => {
  it("is served; isolation is not complete", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const enrolled = async () => {
      const email = `p-${seq++}@example.test`;
      const { invitationToken, userId } = await createInvitedUser(disposable.pool, {
        email,
        displayName: "Teste",
      });
      const key = createSyntheticAuthenticator({ rpId: RP_ID, origin: ORIGIN });
      const redeemed = await v.service.redeemInvitation(invitationToken);
      if (!redeemed.ok) throw new Error("invitation refused");
      const begun = await v.service.beginRegistration(redeemed.token);
      if (!begun.ok) throw new Error("registration refused");
      const done = await v.service.finishRegistration(
        redeemed.token,
        key.register(begun.options.challenge) as never,
        "chave",
      );
      if (!done.ok) throw new Error("attestation refused");
      await sql("UPDATE users SET state = 'active', activated_at = now() WHERE id = $1", [userId]);
      return key;
    };
    const key = await enrolled();
    const stuck = await account();
    const unlock = await lockUser(stuck.userId);
    const flood = Array.from({ length: 6 }, () => attempt(v, stuck.email, stuck.wrong()));
    await sleep(200);
    const startedAt = performance.now();
    const begun = await v.client.call("/login/begin", {});
    const options = begun.body.options as { challenge: string };
    const served = await v.client.call("/login/finish", {
      response: key.assert(options.challenge),
    });
    expect(served.status).toBe(200);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    await unlock();
    await Promise.all(flood);
    await v.close();
  }, 30_000);
});

describe("privileges of the new tables and functions", () => {
  it("only the verifier runs the five entry points; no application role touches the tables", async (context) => {
    if (!enabled) return context.skip();
    const roles = {
      site: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public"),
      panel: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_admin"),
      verifier: login,
    };
    cleanups.push(async () => {
      await roles.site.drop();
      await roles.panel.drop();
    });
    const code = (role: LoginRole, statement: string) =>
      role.pool.query(statement).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
    for (const [name, role] of Object.entries(roles)) {
      for (const table of ["auth_attempts", "auth_throttle"]) {
        for (const statement of [
          `SELECT 1 FROM ${table}`,
          `SELECT 1 FROM ${table} FOR UPDATE`,
          `INSERT INTO ${table} (user_id) VALUES (1)`,
          `UPDATE ${table} SET user_id = user_id`,
          `DELETE FROM ${table}`,
          `TRUNCATE ${table}`,
        ]) {
          expect(await code(role, statement), `${name}: ${statement}`).toBe("42501");
        }
        // LOCK TABLE needs a privilege on the table too.
        const client = await role.pool.connect();
        try {
          await client.query("BEGIN");
          await expect(client.query(`LOCK TABLE ${table}`)).rejects.toMatchObject({
            code: "42501",
          });
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
      }
      for (const helper of [
        "SELECT auth_lockout_count(1)",
        "SELECT auth_reserve_attempt(1, 'totp_login', 1)",
        "SELECT auth_close_attempt(1, 'succeeded')",
      ]) {
        expect(await code(role, helper), `${name}: ${helper}`).toBe("42501");
      }
      if (name !== "verifier") {
        expect(
          await code(role, "SELECT auth_verifier_finish_totp_login(1, NULL, NULL)"),
          name,
        ).toBe("42501");
      }
    }
  });
});
