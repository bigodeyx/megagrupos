import { randomBytes } from "node:crypto";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signRequest } from "../../src/auth/channel.ts";
import { sealSecret } from "../../src/auth/secret-box.ts";
import { stepAt, totpCodeAt } from "../../src/auth/totp.ts";
import { createVerifierClient } from "../../src/auth/verifier-client.ts";
import {
  markReserved,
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

  function harness(
    options: { begin?: () => Promise<void>; finish?: () => Promise<void> } = {},
    clock: () => number = () => 0,
  ) {
    const main = scriptedPool(async (sql) => {
      if (sql.includes("begin_secret_login")) {
        await options.begin?.();
        return [{ out_status: "ok", out_attempt: "1", out_secret_enc: sealed, out_last_step: "0" }];
      }
      if (sql.includes("finish_totp_login")) {
        await options.finish?.();
        return [{ out_status: "rejected_code" }];
      }
      return [];
    });
    const service = createAuthVerifier({
      pool: createGatedDatabase(main.pool, { deadlineMs: 8_000, now: clock }),
      rpId: "localhost",
      rpName: "test",
      origins: ["http://localhost:3000"],
      totpKey,
      issuer: "test",
    });
    return { main, service };
  }
  const attempt = () => ({ email: "a@example.test", code: wrongCode() });
  const names = (sent: string[]) => sent.map((sql) => /auth_verifier_(\w+)/.exec(sql)![1]);
  const quick = { totpResponseMs: 200 };
  const failWith = (code: string) => () =>
    Promise.reject(Object.assign(new Error("secret detail"), { code }));

  it("reserves before comparing and answers an ordinary rejection", async () => {
    const h = harness();
    const { client } = await start(h.service, quick);
    expect((await client.call("/totp/login", attempt())).status).toBe(401);
    expect(names(h.main.sent)).toEqual(["begin_secret_login", "finish_totp_login"]);
  });

  it("stays counted when the deadline passes after the reservation", async () => {
    let time = 0;
    const h = harness({ begin: async () => void (time = 8_500) }, () => time);
    const { client } = await start(h.service, quick, () => time);
    expect((await client.call("/totp/login", attempt())).status).toBe(401);
    expect(names(h.main.sent)).toEqual(["begin_secret_login"]); // reserved; nothing decided
  });

  it("never compares a code whose reservation failed, however often it is retried", async () => {
    const h = harness({ begin: failWith("25006") });
    const { client, reports } = await start(h.service, quick);
    for (let index = 0; index < 7; index += 1) {
      const reply = await client.call("/totp/login", attempt());
      expect([reply.status, reply.body]).toEqual([503, { ok: false }]);
    }
    expect(names(h.main.sent)).toEqual(Array(7).fill("begin_secret_login"));
    expect(reports[0]).toBe("request failed route=/totp/login code=25006");
    expect(reports.join()).not.toContain("secret detail");
  });

  it("answers 401, never 200 or 500, when the decision fails, and reports it", async () => {
    const h = harness({ finish: failWith("53100") });
    const { client, reports } = await start(h.service, quick);
    const reply = await client.call("/totp/login", attempt());
    expect([reply.status, reply.body]).toEqual([401, { ok: false }]);
    expect(reports).toEqual(["request failed route=/totp/login code=53100"]);
  });

  it("evaluates nothing and issues nothing when the database is unreachable", async () => {
    const h = harness();
    h.main.state.reachable = false;
    const { client } = await start(h.service, quick);
    expect((await client.call("/totp/login", attempt())).status).toBe(503);
    expect(h.main.sent).toEqual([]);
  });

  it("reserves nothing when the request is already too old", async () => {
    let time = 0;
    const h = harness({}, () => time);
    const connect = h.main.pool.connect.bind(h.main.pool);
    const service = {
      loginWithTotp: (email: unknown, code: unknown) => {
        time = 1_001;
        return h.service.loginWithTotp(email, code);
      },
    } as unknown as AuthVerifier;
    h.main.pool.connect = connect;
    const { client } = await start(service, quick, () => time);
    expect((await client.call("/totp/login", attempt())).status).toBe(503);
    expect(h.main.sent).toEqual([]);
  });
});

describe("the fixed-time answer of /totp/login", () => {
  const call = async (client: Awaited<ReturnType<typeof start>>["client"]) => {
    const startedAt = performance.now();
    const reply = await client.call("/totp/login", {});
    return { ...reply, ms: performance.now() - startedAt };
  };
  const loginService = (work: () => Promise<unknown>) =>
    ({
      loginWithTotp: () => {
        markReserved();
        return work();
      },
    }) as unknown as AuthVerifier;

  it.each([
    ["a success", () => Promise.resolve({ ok: true, token: "t" }), 200],
    ["a rejection", () => Promise.resolve({ ok: false }), 401],
    ["an error", () => Promise.reject(new Error("x")), 401],
  ])("holds %s until the fixed instant", async (_label, work, status) => {
    const { client } = await start(loginService(work), { totpResponseMs: 300 });
    const reply = await call(client);
    expect(reply.status).toBe(status);
    expect(reply.ms).toBeGreaterThanOrEqual(295);
  });

  it("never delivers a token that arrives after the answer left", async () => {
    let finish = () => {};
    const late = new Promise<unknown>(
      (resolve) => (finish = () => resolve({ ok: true, token: "late" })),
    );
    const { client, server } = await start(
      loginService(() => late),
      { totpResponseMs: 100 },
    );
    const reply = await call(client);
    expect([reply.status, reply.body]).toEqual([401, { ok: false }]);
    expect(server.pendingRequests()).toBe(1); // the slot is kept until the work ends
    finish();
    await until(() => server.pendingRequests() === 0);
  });

  it("refuses, before any work, more pending answers than the cap", async () => {
    let calls = 0;
    const service = loginService(() => {
      calls += 1;
      return Promise.resolve({ ok: false });
    });
    const { client, server } = await start(service, {
      totpResponseMs: 400,
      maxPendingTotpResponses: 2,
    });
    const first = [call(client), call(client)];
    await until(() => calls === 2);
    expect(server.pendingRequests()).toBe(2); // answers still waiting count for the shutdown
    expect((await call(client)).status).toBe(503);
    expect(calls).toBe(2);
    expect((await Promise.all(first)).map((reply) => reply.status)).toEqual([401, 401]);
    expect((await call(client)).status).toBe(401); // the places are given back
  });
});
