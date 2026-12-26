import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { configureAuth, createInvitedUser } from "../../src/auth/operator.ts";
import { sealSecret } from "../../src/auth/secret-box.ts";
import { stepAt, totpCodeAt } from "../../src/auth/totp.ts";
import { createVerifierClient } from "../../src/auth/verifier-client.ts";
import { openVerifierDatabases } from "../../src/auth-verifier/databases.ts";
import { createVerifierServer } from "../../src/auth-verifier/server.ts";
import { createAuthVerifier } from "../../src/auth-verifier/service.ts";
import { createShutdown } from "../../src/auth-verifier/shutdown.ts";
import { createSyntheticAuthenticator } from "../support/synthetic-authenticator.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// A user row locked for a long time, against real PostgreSQL, the real HTTP client, the real wiring
// of the process (openVerifierDatabases) and the real limits. Synthetic data only.
const RP_ID = "localhost";
const ORIGIN = "http://localhost:3000";
const LOCK_MS = 50_000;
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
const count = async (sql: string, userId: number) =>
  Number((await disposable.pool.query(sql, [userId])).rows[0].n);
const failures = (userId: number) =>
  count(
    "SELECT count(*) AS n FROM auth_events WHERE user_id = $1 AND kind = 'totp_rejected'",
    userId,
  );
const totpSessions = (userId: number) =>
  count("SELECT count(*) AS n FROM sessions WHERE user_id = $1 AND method = 'totp'", userId);
const lastStep = (userId: number) =>
  count("SELECT last_step AS n FROM totp_factors WHERE user_id = $1", userId);

/** The verifier as the process builds it, listening on a random loopback port. */
async function verifier() {
  const databases = openVerifierDatabases(login.url, () => undefined);
  const logFailures: string[] = [];
  const service = createAuthVerifier({
    ...databases.service,
    onLogFailure: (kind, code) => logFailures.push(`${kind} ${code}`),
    rpId: RP_ID,
    rpName: "MegaGrupos (test)",
    origins: [ORIGIN],
    totpKey,
    issuer: "MegaGrupos",
  });
  const server = createVerifierServer({ service, channelSecret, report: () => undefined });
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
    await vi.waitFor(() => expect(server.pendingRequests()).toBe(0), { timeout: 20_000 });
    await Promise.all([databases.main.end(), databases.reserved.end()]);
  };
  cleanups.push(close);
  return { databases, service, server, client, close, logFailures };
}
type Verifier = Awaited<ReturnType<typeof verifier>>;

/** An active user with a confirmed TOTP and, when asked, one passkey. */
async function activeUser(v: Verifier, withPasskey = false) {
  const email = `lock-${Date.now().toString(36)}-${seq++}@example.test`;
  const { userId, invitationToken } = await createInvitedUser(disposable.pool, {
    email,
    displayName: "Teste",
  });
  const key = createSyntheticAuthenticator({ rpId: RP_ID, origin: ORIGIN });
  if (withPasskey) {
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
  }
  const secret = randomBytes(20);
  await disposable.pool.query(
    "UPDATE users SET state = 'active', activated_at = now() WHERE id = $1",
    [userId],
  );
  await disposable.pool.query(
    "INSERT INTO totp_factors (user_id, secret_enc, confirmed_at) VALUES ($1, $2, now())",
    [userId, sealSecret(totpKey, secret)],
  );
  const right = () => totpCodeAt(secret, stepAt(Date.now()));
  const wrong = () => {
    const near = [-3, -2, -1, 0, 1, 2, 3].map((o) => totpCodeAt(secret, stepAt(Date.now()) + o));
    return ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777"].find(
      (code) => !near.includes(code),
    )!;
  };
  return { userId, email, key, right, wrong };
}

/** Holds FOR UPDATE on the user row; releasing twice is harmless. */
async function lockUser(userId: number) {
  const holder: PoolClient = await disposable.pool.connect();
  await holder.query("BEGIN");
  await holder.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
  let released = false;
  const unlock = async () => {
    if (released) return;
    released = true;
    await holder.query("COMMIT");
    holder.release();
  };
  cleanups.push(unlock);
  return unlock;
}

async function attempt(v: Verifier, email: string, code: string) {
  const startedAt = Date.now();
  const reply = await v.client.call("/totp/login", { email, code });
  return { status: reply.status, body: reply.body, ms: Date.now() - startedAt };
}

/** Commands of the verifier role currently waiting for a lock. */
const waitingOnLock = async () =>
  Number(
    (
      await disposable.pool.query(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'",
        [login.name],
      )
    ).rows[0].n,
  );

describe(`a user row locked for ${LOCK_MS / 1000} seconds`, () => {
  it.for(["wrong", "right"] as const)(
    "answers right and wrong codes alike, loses no failure and hands out no session (%s code first)",
    { timeout: 90_000 },
    async (first, context) => {
      if (!enabled) return context.skip();
      const v = await verifier();
      const user = await activeUser(v);
      const unlock = await lockUser(user.userId);
      const second = first === "wrong" ? "right" : "wrong";

      const replies: Promise<{ kind: string; status: number; body: object; ms: number }>[] = [];
      const lockedAt = Date.now();
      for (let index = 0; Date.now() - lockedAt < LOCK_MS; index += 1) {
        const kind = index % 2 === 0 ? first : second;
        replies.push(attempt(v, user.email, user[kind]()).then((reply) => ({ kind, ...reply })));
        await sleep(2_500);
      }
      const all = await Promise.all(replies);
      // While locked: nothing written, nothing issued, and the first statement still waits.
      expect(await failures(user.userId)).toBe(0);
      expect(await totpSessions(user.userId)).toBe(0);
      expect(await waitingOnLock()).toBe(1);
      expect(v.server.pendingRequests()).toBe(2);

      for (const reply of all) {
        expect([503, 504], reply.kind).toContain(reply.status);
        expect(reply.body, reply.kind).toEqual({ ok: false });
      }
      // The two admitted ones, one of each kind, end the same way at the same time.
      expect(all.slice(0, 2).map((reply) => reply.status)).toEqual([504, 504]);
      for (const reply of all.slice(0, 2)) {
        expect(reply.ms).toBeGreaterThan(8_500);
        expect(reply.ms).toBeLessThan(9_900);
      }
      expect(all.slice(2).every((reply) => reply.status === 503)).toBe(true);

      await unlock();
      await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 10_000 });
      expect(v.logFailures).toEqual([]);
      if (first === "wrong") {
        // The failure is recorded; the right code, late for the deadline, was never sent.
        expect(await failures(user.userId)).toBe(1);
        expect(await totpSessions(user.userId)).toBe(0);
        expect(await lastStep(user.userId)).toBe(0);
      } else {
        // KNOWN: the acceptance was sent before the deadline, so it happens after the 504. The
        // session token was discarded: nobody can use it. The wrong code is recorded.
        expect(await failures(user.userId)).toBe(1);
        expect(await totpSessions(user.userId)).toBe(1);
        expect(await lastStep(user.userId)).toBeGreaterThan(0);
        // It expires 15 minutes after the statement was SENT (now() is the transaction start).
        const { rows } = await disposable.pool.query(
          "SELECT extract(epoch FROM expires_at) * 1000 AS expires FROM sessions WHERE user_id = $1",
          [user.userId],
        );
        expect(Number(rows[0].expires)).toBeLessThan(lockedAt + 8_000 + 15 * 60_000);
      }
      await v.close();
    },
  );

  it("keeps passkey login of another user served while both restricted slots are stuck", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const locked = await activeUser(v, true);
    const other = await activeUser(v, true);
    const unlock = await lockUser(locked.userId);
    const stuck = [locked.wrong(), locked.wrong()].map((code) => attempt(v, locked.email, code));
    await vi.waitFor(async () => {
      expect(v.server.pendingRequests()).toBe(2);
      expect(await waitingOnLock()).toBe(1);
    });

    const passkey = async (user: typeof other) => {
      const begun = await v.client.call("/login/begin", {});
      const options = begun.body.options as { challenge: string };
      return v.client.call("/login/finish", { response: user.key.assert(options.challenge) });
    };
    const startedAt = Date.now();
    const served = await passkey(other);
    expect(served.status).toBe(200);
    expect(typeof served.body.token).toBe("string");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(v.server.pendingRequests()).toBe(2); // the two were stuck the whole time
    // NOT full isolation: the locked user's own passkey login waits for the same row and fails.
    expect((await passkey(locked)).status).toBe(500);

    await unlock();
    await Promise.all(stuck);
    await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 10_000 });
    expect(await failures(locked.userId)).toBe(2);
    await v.close();
  }, 60_000);
});

describe("the 8 second send deadline on the reserved connection", () => {
  // The only thing delayed here is the acquisition: the test holds the single reserved connection.
  it.for([
    { holdMs: 3_000, sent: true, status: 200 },
    { holdMs: 9_500, sent: false, status: 504 },
  ])(
    "connection obtained after $holdMs ms: acceptance sent = $sent",
    { timeout: 40_000 },
    async ({ holdMs, sent, status }, context) => {
      if (!enabled) return context.skip();
      const v = await verifier();
      const user = await activeUser(v);
      const held = await v.databases.reserved.connect();
      const commands: string[] = [];
      const original = held.query;
      held.query = ((...args: unknown[]) => {
        commands.push(String(args[0]));
        return (original as (...a: unknown[]) => unknown).apply(held, args);
      }) as typeof held.query;

      const reply = attempt(v, user.email, user.right());
      await vi.waitFor(() => expect(v.databases.reserved.waitingCount).toBe(1));
      await sleep(holdMs);
      held.release();

      expect((await reply).status).toBe(status);
      await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 10_000 });
      expect(commands.some((text) => text.includes("auth_verifier_accept_totp"))).toBe(sent);
      expect(await totpSessions(user.userId)).toBe(sent ? 1 : 0);
      expect((await lastStep(user.userId)) > 0).toBe(sent);
      await v.close();
    },
  );
});

describe("a lock released between the send deadline and the response ceiling", () => {
  // Before the server answered 504 to late refusals: wrong code 401, right code 504.
  it.for(["wrong", "right"] as const)(
    "a queued %s code is answered 504",
    { timeout: 40_000 },
    async (kind, context) => {
      if (!enabled) return context.skip();
      const v = await verifier();
      const user = await activeUser(v);
      const unlock = await lockUser(user.userId);
      const first = attempt(v, user.email, user.wrong());
      await vi.waitFor(async () => expect(await waitingOnLock()).toBe(1));
      const queued = attempt(v, user.email, user[kind]());
      await vi.waitFor(() => expect(v.databases.reserved.waitingCount).toBe(1));
      await sleep(8_400);
      await unlock();

      const replies = await Promise.all([first, queued]);
      expect(replies.map((reply) => reply.status)).toEqual([504, 504]);
      expect(replies.map((reply) => reply.body)).toEqual([{ ok: false }, { ok: false }]);
      await vi.waitFor(() => expect(v.server.pendingRequests()).toBe(0), { timeout: 10_000 });
      expect(await failures(user.userId)).toBe(kind === "wrong" ? 2 : 1);
      expect(await totpSessions(user.userId)).toBe(0);
      expect(await lastStep(user.userId)).toBe(0);
      await v.close();
    },
  );
});

describe("shutdown and lost connections with a write pending", () => {
  it("waits for stuck writes, says their outcome is unknown, and drops none", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await activeUser(v);
    const unlock = await lockUser(user.userId);
    // One is waiting in the database, the other for the reserved connection.
    const both = [user.wrong(), user.wrong()].map((code) =>
      attempt(v, user.email, code).catch(() => undefined),
    );
    await vi.waitFor(async () => {
      expect(v.server.pendingRequests()).toBe(2);
      expect(await waitingOnLock()).toBe(1);
    });
    const lines: string[] = [];
    const codes: number[] = [];
    const stop = createShutdown({
      server: v.server,
      pools: [v.databases.main, v.databases.reserved],
      log: (line) => lines.push(line),
      exit: (code) => codes.push(code),
    });
    const stopping = stop();
    await sleep(2_000);
    expect(codes).toEqual([]); // neither finished nor cancelled
    expect(await failures(user.userId)).toBe(0);
    expect(lines[0]).toContain("outcome is not known yet");

    await unlock();
    await stopping;
    await Promise.all(both);
    expect(codes).toEqual([0]);
    expect(await failures(user.userId)).toBe(2);
  }, 60_000);

  it("reports a client-side lost connection as unknown: the write still happens", async (context) => {
    if (!enabled) return context.skip();
    const v = await verifier();
    const user = await activeUser(v);
    const connections: Client[] = [];
    v.databases.reserved.on("connect", (client) => connections.push(client as unknown as Client));
    const unlock = await lockUser(user.userId);
    const reply = attempt(v, user.email, user.wrong());
    await vi.waitFor(async () => expect(await waitingOnLock()).toBe(1));
    (
      connections[0] as unknown as { connection: { stream: { destroy(): void } } }
    ).connection.stream.destroy();
    expect((await reply).status).toBe(500);
    expect(v.logFailures).toHaveLength(1);
    // The server was not told: the statement is still waiting, not cancelled.
    expect(await waitingOnLock()).toBe(1);
    await unlock();
    await vi.waitFor(async () => expect(await failures(user.userId)).toBe(1));
    await v.close();
  }, 60_000);

  it("after the process is killed, a sent write still happens and an unsent one is lost", async (context) => {
    if (!enabled) return context.skip();
    const helper = await verifier(); // only used to create the user
    const user = await activeUser(helper);
    await helper.close();

    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const chosen = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(chosen));
      });
    });
    const directory = mkdtempSync(join(tmpdir(), "mg-verifier-kill-"));
    const child = spawn(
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
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    try {
      await vi.waitFor(() => expect(output).toContain("listening"), { timeout: 20_000 });
      const client = createVerifierClient({ secret: channelSecret, host: "127.0.0.1", port });
      const unlock = await lockUser(user.userId);
      const both = [user.wrong(), user.wrong()].map((code) =>
        client.call("/totp/login", { email: user.email, code }).catch(() => undefined),
      );
      await vi.waitFor(async () => expect(await waitingOnLock()).toBe(1));
      await sleep(1_000); // the second is now waiting for the reserved connection
      child.kill("SIGKILL");
      await exited;
      await Promise.all(both);
      expect(await failures(user.userId)).toBe(0);
      await unlock();
      await vi.waitFor(async () => expect(await failures(user.userId)).toBe(1));
      await sleep(1_000);
      expect(await failures(user.userId)).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await exited;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("forced shutdown", () => {
  it("exits non-zero and says what may or may not have been written", async () => {
    const lines: string[] = [];
    const codes: number[] = [];
    let pending = 1;
    const stop = createShutdown({
      server: { close: () => undefined, pendingRequests: () => pending },
      pools: [{ end: () => Promise.reject(new Error("must not be closed")) }],
      log: (line) => lines.push(line),
      exit: (code) => codes.push(code),
      pollMs: 10,
    });
    const first = stop();
    await sleep(30);
    await stop();
    pending = 0;
    await first;
    expect(codes).toEqual([1]);
    expect(lines.at(-1)).toContain("may still be committed");
  });
});
