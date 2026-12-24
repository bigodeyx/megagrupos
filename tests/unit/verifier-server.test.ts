import { randomBytes } from "node:crypto";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signRequest } from "../../src/auth/channel.ts";
import { sealSecret } from "../../src/auth/secret-box.ts";
import { stepAt, totpCodeAt } from "../../src/auth/totp.ts";
import { createVerifierClient } from "../../src/auth/verifier-client.ts";
import {
  createGatedDatabase,
  type GatedPool,
  type VerifierLimits,
} from "../../src/auth-verifier/gate.ts";
import { createVerifierServer } from "../../src/auth-verifier/server.ts";
import { createAuthVerifier, type AuthVerifier } from "../../src/auth-verifier/service.ts";

// The HTTP face of the verifier with a fake service or a fake database: no PostgreSQL needed.
const secret = randomBytes(32);
const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function start(
  service: AuthVerifier,
  limits: Partial<VerifierLimits> = {},
  now?: () => number,
) {
  const reports: string[] = [];
  const server = createVerifierServer({
    service,
    channelSecret: secret,
    limits,
    now,
    report: (event) => reports.push(event),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const port = (server.address() as AddressInfo).port;
  const client = createVerifierClient({ secret, host: "127.0.0.1", port });
  return { server, port, client, reports };
}

/** A service whose every route waits until the test releases it. */
function holdingService() {
  const calls: string[] = [];
  const held: { route: string; finish: () => void }[] = [];
  const open = new Set<string>();
  const method = (name: string) => () => {
    calls.push(name);
    if (open.has(name)) return Promise.resolve({ ok: true });
    return new Promise((resolve) =>
      held.push({ route: name, finish: () => resolve({ ok: true }) }),
    );
  };
  const service = new Proxy({}, { get: (_, name) => method(String(name)) }) as AuthVerifier;
  const finishAll = () => {
    for (const entry of held.splice(0)) entry.finish();
  };
  return { service, calls, open, finishAll };
}

const until = (condition: () => boolean) =>
  vi.waitFor(() => expect(condition()).toBe(true), { timeout: 5_000 });

function raw(port: number, text: string) {
  const socket = connect(port, "127.0.0.1", () => socket.write(text));
  sockets.push(socket);
  let data = "";
  socket.on("data", (chunk) => (data += String(chunk)));
  socket.on("error", () => undefined);
  const closed = new Promise<string>((resolve) => socket.on("close", () => resolve(data)));
  return { socket, closed, data: () => data };
}

const head = "POST /login/begin HTTP/1.1\r\nHost: verifier\r\n";
const signedHead = (body: string) => {
  const headers = signRequest(secret, "POST", "/login/begin", Buffer.from(body));
  return (
    head +
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("")
  );
};

describe("request framing", () => {
  it.each([
    [
      "Content-Length with Transfer-Encoding",
      "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n",
      "400",
    ],
    ["Transfer-Encoding alone", "Transfer-Encoding: chunked\r\n", "400"],
    ["no Content-Length", "", "411"],
    ["a malformed Content-Length", "Content-Length: +2\r\n", "400"],
    ["two Content-Length", "Content-Length: 2\r\nContent-Length: 2\r\n", "400"],
    ["a declared length over the cap, without its body", "Content-Length: 65537\r\n", "413"],
  ])("refuses %s before any work", async (_label, headers, status) => {
    const fake = holdingService();
    const { port } = await start(fake.service);
    const reply = await raw(port, `${head}${headers}\r\n`).closed;
    expect(reply.split(" ")[1]).toBe(status);
    expect(fake.calls).toEqual([]);
  });

  it("answers a large body with 413 or by closing the connection, never by working on it", async () => {
    const fake = holdingService();
    const { client } = await start(fake.service);
    const outcome = await client.call("/login/begin", { pad: "x".repeat(8_000_000) }).then(
      (reply) => reply.status,
      (error: NodeJS.ErrnoException) => error.code,
    );
    expect([413, "ECONNRESET", "EPIPE"]).toContain(outcome);
    expect(fake.calls).toEqual([]);
  });

  it("serves one request per connection", async () => {
    const fake = holdingService();
    fake.open.add("beginLogin");
    const { port } = await start(fake.service);
    const one = `${signedHead("{}")}Content-Length: 2\r\n\r\n{}`;
    const two = `${signedHead("{}")}Content-Length: 2\r\n\r\n{}`;
    const reply = await raw(port, one + two).closed;
    expect(reply).toMatch(/connection: close/i);
    expect(reply.match(/HTTP\/1\.1 200/g)).toHaveLength(1);
    expect(fake.calls).toEqual(["beginLogin"]);
  });

  it("does no work for an aborted or incomplete body, and frees what it held", async () => {
    const fake = holdingService();
    fake.open.add("beginLogin");
    const { port, client } = await start(fake.service, {
      maxRunning: 1,
      requestTimeoutMs: 500,
      headersTimeoutMs: 500,
      connectionsCheckingIntervalMs: 100,
    });
    const aborted = raw(port, `${signedHead("{}")}Content-Length: 10\r\n\r\nabc`);
    setTimeout(() => aborted.socket.destroy(), 100);
    await aborted.closed;
    await raw(port, `${signedHead("{}")}Content-Length: 10\r\n\r\nabc`).closed; // closed by the server
    expect(fake.calls).toEqual([]);
    expect((await client.call("/login/begin", {})).status).toBe(200);
  });

  it("closes slow headers at the configured time", async () => {
    const fake = holdingService();
    const { port } = await start(fake.service, {
      headersTimeoutMs: 500,
      requestTimeoutMs: 800,
      connectionsCheckingIntervalMs: 100,
    });
    const startedAt = Date.now();
    await raw(port, "POST /login/begin HTTP/1.1\r\n").closed;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("drops connections over the cap without an answer", async () => {
    const fake = holdingService();
    const { port, server } = await start(fake.service, { maxConnections: 2 });
    const held = [raw(port, head), raw(port, head)];
    await until(() => held.every((each) => !each.socket.connecting));
    await vi.waitFor(async () => {
      const count = await new Promise<number>((resolve) =>
        server.getConnections((_, value) => resolve(value)),
      );
      expect(count).toBe(2);
    });
    expect(await raw(port, `${head}Content-Length: 0\r\n\r\n`).closed).toBe("");
  });
});

describe("slots and queue", () => {
  it("keeps six general slots and passkey working while the shared slots are stuck", async () => {
    const fake = holdingService();
    fake.open.add("beginLogin").add("finishLogin");
    const { client } = await start(fake.service, { maxQueueWaitMs: 20_000 });
    const statuses: number[] = [];
    const received = 10;
    const confirms = Array.from({ length: received }, () =>
      client.call("/totp/confirm", {}).then((reply) => (statuses.push(reply.status), reply.status)),
    );
    // Two run, four wait, four are refused at once.
    await until(() => statuses.length === 4);
    expect(statuses).toEqual([503, 503, 503, 503]);
    expect(fake.calls.filter((name) => name === "confirmTotp")).toHaveLength(2);
    expect((await client.call("/login/begin", {})).status).toBe(200);
    expect((await client.call("/login/finish", {})).status).toBe(200);
    // The other restricted routes share the same two slots and full queue.
    for (const path of ["/totp/login", "/recovery-code/login", "/invitation/redeem"]) {
      expect((await client.call(path, {})).status, path).toBe(503);
    }
    // Release: the four queued run two at a time. received = admitted + refused.
    await vi.waitFor(() => {
      fake.finishAll();
      expect(statuses).toHaveLength(received);
    });
    await Promise.all(confirms);
    const admitted = fake.calls.filter((name) => name === "confirmTotp").length;
    expect(admitted + statuses.filter((status) => status === 503).length).toBe(received);
    expect(admitted).toBe(6);
  });

  it("answers 503 when the queue is full or the wait is over, without running anything", async () => {
    const fake = holdingService();
    const { client } = await start(fake.service, {
      maxRunning: 1,
      maxQueued: 1,
      maxQueueWaitMs: 200,
    });
    const running = client.call("/login/begin", {});
    await until(() => fake.calls.length === 1);
    const replies = await Promise.all([
      client.call("/login/begin", {}),
      client.call("/login/begin", {}),
    ]);
    expect(replies.map((reply) => reply.status)).toEqual([503, 503]);
    expect(fake.calls).toHaveLength(1);
    fake.finishAll();
    expect((await running).status).toBe(200);
  });

  it("gives no slot to a request without a valid signature", async () => {
    const fake = holdingService();
    const { client } = await start(fake.service, { maxRunning: 1 });
    const running = client.call("/login/begin", {});
    await until(() => fake.calls.length === 1);
    const unsigned = await client.call("/login/begin", {}, { "x-auth-signature": "0".repeat(64) });
    expect(unsigned.status).toBe(403);
    fake.finishAll();
    await running;
  });

  it("does nothing for a caller that left while queued", async () => {
    const fake = holdingService();
    const { client, port } = await start(fake.service, { maxRunning: 1, maxQueueWaitMs: 20_000 });
    const running = client.call("/login/begin", {});
    await until(() => fake.calls.length === 1);
    const leaving = raw(port, `${signedHead("{}")}Content-Length: 2\r\n\r\n{}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    leaving.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    fake.finishAll();
    await running;
    fake.open.add("beginLogin");
    expect((await client.call("/login/begin", {})).status).toBe(200);
    expect(fake.calls).toHaveLength(2);
  });

  it("keeps the slot until the work ends, even after answering at the ceiling", async () => {
    const fake = holdingService();
    const { client } = await start(fake.service, {
      maxRunning: 1,
      maxQueueWaitMs: 100,
      responseCeilingMs: 200,
    });
    expect((await client.call("/login/begin", {})).status).toBe(503); // nothing sent to a database
    expect((await client.call("/login/begin", {})).status).toBe(503);
    expect(fake.calls).toHaveLength(1); // the second never started: the slot is still taken
    fake.finishAll();
    fake.open.add("beginLogin");
    expect((await client.call("/login/begin", {})).status).toBe(200);
  });
});

/** A database pool whose commands the test controls. */
function scriptedPool(run: (sql: string) => Promise<Record<string, unknown>[]>) {
  const sent: string[] = [];
  const state = { reachable: true };
  const pool: GatedPool = {
    async connect() {
      if (!state.reachable) throw new Error("unreachable");
      return {
        async query(sql) {
          sent.push(sql);
          return { rows: await run(sql) };
        },
        release: () => undefined,
        on: () => undefined,
        off: () => undefined,
      };
    },
  };
  return { pool, sent, state };
}

/** A service that sends two commands, with a step in between controlled by the test. */
function twoCommands(pool: GatedPool, now: () => number, between: () => void | Promise<void>) {
  const database = createGatedDatabase(pool, { deadlineMs: 8_000, now });
  return {
    async beginLogin() {
      await database.query("first");
      await between();
      await database.query("second");
      return { ok: true };
    },
  } as unknown as AuthVerifier;
}

describe("deadline and unknown outcomes", () => {
  it("answers 504 when one command ran and the next is refused by the deadline", async () => {
    let time = 0;
    const db = scriptedPool(async () => []);
    const service = twoCommands(
      db.pool,
      () => time,
      () => void (time = 8_000),
    );
    const { client } = await start(service, {}, () => time);
    expect((await client.call("/login/begin", {})).status).toBe(504);
    expect(db.sent).toEqual(["first"]);
  });

  it("answers 503 when the deadline passes before anything is sent", async () => {
    let time = 0;
    const db = scriptedPool(async () => []);
    const database = createGatedDatabase(db.pool, { deadlineMs: 8_000, now: () => time });
    const service = {
      async beginLogin() {
        time = 8_000;
        await database.query("first");
        return { ok: true };
      },
    } as unknown as AuthVerifier;
    const { client } = await start(service, {}, () => time);
    expect((await client.call("/login/begin", {})).status).toBe(503);
    expect(db.sent).toEqual([]);
  });

  it("answers 500 after a command fails and 503 when no connection is available", async () => {
    const db = scriptedPool(async () => {
      throw Object.assign(new Error("secret detail"), { code: "57014" });
    });
    const service = twoCommands(
      db.pool,
      () => 0,
      () => undefined,
    );
    const { client, reports } = await start(service, {}, () => 0);
    expect((await client.call("/login/begin", {})).status).toBe(500);
    db.state.reachable = false;
    expect((await client.call("/login/begin", {})).status).toBe(503);
    expect(reports).toEqual([
      "request failed route=/login/begin code=57014",
      "request failed route=/login/begin code=Error",
    ]);
    expect(reports.join()).not.toContain("secret detail");
  });

  it("answers 504 at the ceiling and the write still happens afterwards", async () => {
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const written: string[] = [];
    const db = scriptedPool(async (sql) => {
      if (sql === "second") {
        await slow;
        written.push(sql);
      }
      return [];
    });
    const service = twoCommands(
      db.pool,
      () => performance.now(),
      () => undefined,
    );
    const { client } = await start(service, { responseCeilingMs: 300 });
    expect((await client.call("/login/begin", {})).status).toBe(504);
    expect(written).toEqual([]);
    finish();
    await until(() => written.length === 1);
  });

  it("is not moved by the wall clock", async () => {
    const realNow = Date.now.bind(Date);
    const db = scriptedPool(async () => []);
    const service = twoCommands(
      db.pool,
      () => performance.now(),
      () => void vi.spyOn(Date, "now").mockImplementation(() => realNow() + 3_600_000),
    );
    const { client } = await start(service);
    expect((await client.call("/login/begin", {})).status).toBe(200);
    expect(db.sent).toEqual(["first", "second"]);
  });
});

describe("failures that count towards the lockout", () => {
  const totpKey = randomBytes(32);
  const totpSecret = randomBytes(20);
  const sealed = sealSecret(totpKey, totpSecret);
  const wrongCode = () => {
    const near = [-2, -1, 0, 1, 2].map((offset) =>
      totpCodeAt(totpSecret, stepAt(Date.now()) + offset),
    );
    return ["000000", "111111", "222222", "333333", "444444", "555555"].find(
      (code) => !near.includes(code),
    )!;
  };

  function harness(logWrite: () => Promise<void>, clock: () => number = () => 0) {
    const main = scriptedPool(async (sql) => {
      if (sql.includes("find_user"))
        return [{ out_id: "7", out_state: "active", out_locked: false }];
      if (sql.includes("user_totp")) return [{ out_secret_enc: sealed, out_last_step: "0" }];
      if (sql.includes("accept_totp")) return [{ out_status: "ok" }];
      return [];
    });
    const log = scriptedPool(async () => {
      await logWrite();
      return [];
    });
    const failures: string[] = [];
    const service = createAuthVerifier({
      pool: createGatedDatabase(main.pool, { deadlineMs: 8_000, now: clock }),
      failureLog: createGatedDatabase(log.pool, { deadlineMs: null, now: clock }),
      onLogFailure: (kind, code) => failures.push(`${kind} ${code}`),
      rpId: "localhost",
      rpName: "test",
      origins: ["http://localhost:3000"],
      totpKey,
      issuer: "test",
    });
    return { main, log, service, failures };
  }
  const attempt = () => ({ email: "a@example.test", code: wrongCode() });

  it("writes them on the reserved connection and answers an ordinary rejection", async () => {
    const h = harness(async () => undefined);
    const { client } = await start(h.service);
    expect((await client.call("/totp/login", attempt())).status).toBe(401);
    expect(h.log.sent).toHaveLength(1);
    expect(h.main.sent.some((sql) => sql.includes("log_rejection"))).toBe(false);
  });

  it("writes them even after the command deadline", async () => {
    let time = 0;
    const h = harness(
      async () => undefined,
      () => time,
    );
    const find = h.main.pool.connect.bind(h.main.pool);
    h.main.pool.connect = async () => {
      const client = await find();
      const query = client.query.bind(client);
      client.query = async (sql, values) => {
        const result = await query(sql, values);
        if (sql.includes("user_totp")) time = 8_500;
        return result;
      };
      return client;
    };
    const { client } = await start(h.service, {}, () => time);
    // 504, not 401: a late right code (never sent) must look the same.
    expect((await client.call("/totp/login", attempt())).status).toBe(504);
    expect(h.log.sent).toHaveLength(1);
  });

  it("never answers 401 or 200 for a wrong code when the write fails, and reports it", async () => {
    const h = harness(async () => {
      throw Object.assign(new Error("disk full"), { code: "53100" });
    });
    const { client, reports } = await start(h.service);
    const reply = await client.call("/totp/login", attempt());
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ ok: false });
    expect(h.failures).toEqual(["totp_rejected 53100"]);
    expect(reports).toEqual(["request failed route=/totp/login code=FailureNotRecordedError"]);
  });

  // KNOWN GAP, not accepted: nothing remembers a failure that could not be written, so the next
  // attempt is evaluated again. Closing it belongs to T6 / D47; this test must change with it.
  it("documents that an unrecorded failure does not stop the next attempt", async () => {
    const h = harness(() => Promise.reject(new Error("read only")));
    const { client } = await start(h.service);
    for (let index = 0; index < 7; index += 1) {
      expect((await client.call("/totp/login", attempt())).status).toBe(500);
    }
    expect(h.main.sent.filter((sql) => sql.includes("user_totp"))).toHaveLength(7);
  });

  it("evaluates nothing and issues nothing when the database is unreachable", async () => {
    const h = harness(async () => undefined);
    h.main.state.reachable = false;
    const { client } = await start(h.service);
    expect((await client.call("/totp/login", attempt())).status).toBe(503);
    expect(h.main.sent).toEqual([]);
    expect(h.log.sent).toEqual([]);
  });
});
