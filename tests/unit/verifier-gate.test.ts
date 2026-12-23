import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGatedDatabase,
  createSlotGate,
  DATABASE_POOL_OPTIONS,
  DeadlineExceededError,
  FAILURE_POOL_OPTIONS,
  RESTRICTED_ROUTES,
  runAsRequest,
  VERIFIER_LIMITS,
  type GatedPool,
} from "../../src/auth-verifier/gate.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("the T2 values", () => {
  it("are the approved ones", () => {
    expect(VERIFIER_LIMITS).toEqual({
      maxBodyBytes: 65_536,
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
    expect(DATABASE_POOL_OPTIONS).toMatchObject({
      max: 5,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 5_000,
      query_timeout: 7_000,
    });
  });

  it("bounds the reserved connection, and lets the server cancel before the client gives up", () => {
    expect(FAILURE_POOL_OPTIONS.max).toBe(1);
    expect(FAILURE_POOL_OPTIONS.statement_timeout).toBeGreaterThan(
      DATABASE_POOL_OPTIONS.statement_timeout,
    );
    for (const options of [DATABASE_POOL_OPTIONS, FAILURE_POOL_OPTIONS]) {
      expect(options.query_timeout).toBeGreaterThan(options.statement_timeout);
    }
    expect(FAILURE_POOL_OPTIONS.connectionTimeoutMillis).toBeGreaterThan(
      FAILURE_POOL_OPTIONS.query_timeout,
    );
  });

  it("restricts every route that takes a secret or writes totp_rejected", () => {
    expect([...RESTRICTED_ROUTES].sort()).toEqual([
      "/invitation/redeem",
      "/recovery-code/login",
      "/totp/confirm",
      "/totp/login",
    ]);
  });
});

describe("createSlotGate", () => {
  it("never runs more than the limits and refuses once the queues are full", async () => {
    const gate = createSlotGate(VERIFIER_LIMITS);
    const restricted = Array.from({ length: 10 }, () => gate.acquire(true));
    expect(gate.usage()).toEqual({ running: 2, restrictedRunning: 2, queued: 4 });
    expect((await Promise.all(restricted.slice(6))).every((slot) => slot === null)).toBe(true);

    const general = Array.from({ length: 6 }, () => gate.acquire(false));
    expect(gate.usage().running).toBe(8); // six general slots remain despite the restricted queue
    for (const slot of await Promise.all(general)) expect(slot).not.toBeNull();
  });

  it("gives a freed slot to the oldest eligible waiter, and releasing twice frees one slot", async () => {
    const gate = createSlotGate({ ...VERIFIER_LIMITS, maxRunning: 2, maxRestrictedRunning: 1 });
    const first = (await gate.acquire(true))!;
    const second = (await gate.acquire(false))!;
    const order: string[] = [];
    const blocked = gate.acquire(true).then((slot) => (order.push("restricted"), slot));
    const general = gate.acquire(false).then((slot) => (order.push("general"), slot));
    second();
    second();
    await general;
    expect(order).toEqual(["general"]); // the restricted waiter cannot overtake its own limit
    expect(gate.usage().running).toBe(2);
    first();
    await blocked;
    expect(order).toEqual(["general", "restricted"]);
  });

  it("refuses a waiter after the maximum wait and forgets it", async () => {
    vi.useFakeTimers();
    const gate = createSlotGate({ ...VERIFIER_LIMITS, maxRunning: 1 });
    const release = (await gate.acquire(false))!;
    const waiting = gate.acquire(false);
    await vi.advanceTimersByTimeAsync(VERIFIER_LIMITS.maxQueueWaitMs);
    expect(await waiting).toBeNull();
    expect(gate.usage().queued).toBe(0);
    release();
    expect(gate.usage().running).toBe(0);
  });
});

function fakePool(
  behaviour: { connect?: () => Promise<void>; query?: () => Promise<unknown> } = {},
) {
  const sent: string[] = [];
  const released: boolean[] = [];
  let listeners = 0;
  const pool: GatedPool = {
    async connect() {
      await behaviour.connect?.();
      return {
        async query(text) {
          sent.push(text);
          return behaviour.query ? behaviour.query() : { rows: [] };
        },
        release: (destroy) => void released.push(destroy === true),
        on: () => void (listeners += 1),
        off: () => void (listeners -= 1),
      };
    },
  };
  return { pool, sent, released, listeners: () => listeners };
}

describe("createGatedDatabase", () => {
  it("sends at 7999 ms and not at 8000 ms", async () => {
    let time = 0;
    const fake = fakePool();
    const database = createGatedDatabase(fake.pool, { deadlineMs: 8_000, now: () => time });
    const context = { startedAt: 0, sent: 0 };
    await runAsRequest(context, async () => {
      time = 7_999;
      await database.query("first");
      time = 8_000;
      await expect(database.query("second")).rejects.toThrow(DeadlineExceededError);
    });
    expect(fake.sent).toEqual(["first"]);
    expect(context.sent).toBe(1);
  });

  it("sends nothing when the connection is only obtained after the deadline, and returns it", async () => {
    let time = 7_000;
    const fake = fakePool({ connect: async () => void (time = 9_000) });
    const database = createGatedDatabase(fake.pool, { deadlineMs: 8_000, now: () => time });
    const context = { startedAt: 0, sent: 0 };
    await runAsRequest(context, () =>
      expect(database.query("late")).rejects.toThrow(DeadlineExceededError),
    );
    expect(fake.sent).toEqual([]);
    expect(context.sent).toBe(0);
    expect(fake.released).toEqual([false]); // healthy connection, kept
    expect(fake.listeners()).toBe(0);
  });

  it("lets the failure log write after the deadline", async () => {
    const fake = fakePool();
    const database = createGatedDatabase(fake.pool, { deadlineMs: null, now: () => 60_000 });
    await runAsRequest({ startedAt: 0, sent: 0 }, () => database.query("log"));
    expect(fake.sent).toEqual(["log"]);
  });

  it("destroys a connection whose command failed", async () => {
    const fake = fakePool({ query: () => Promise.reject(new Error("lost")) });
    const database = createGatedDatabase(fake.pool, { deadlineMs: 8_000 });
    await expect(database.query("x")).rejects.toThrow("lost");
    expect(fake.released).toEqual([true]);
    expect(fake.listeners()).toBe(0);
  });
});
