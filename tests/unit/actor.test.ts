import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { Actor } from "../../src/auth/actor-type.ts";
import {
  actorSessionHash,
  authorize,
  authorizeSession,
  isActor,
} from "../../src/auth/authorize.ts";
import { generateToken, hashToken } from "../../src/auth/tokens.ts";

// The database is a stub here: these tests are about what the TypeScript layer does with an answer.
const stub = (row: Record<string, unknown>) =>
  ({ query: async () => ({ rows: [row] }) }) as unknown as Pool;
const yes = {
  out_user_id: "7",
  out_role: "auditor",
  out_scope: "global",
  out_permission: "audit.read",
};
const no = { out_user_id: null, out_role: null, out_scope: null, out_permission: null };

describe("the opaque Actor", () => {
  it("is issued only after a positive database answer for exactly what was asked", async () => {
    const token = generateToken();
    const actor = await authorizeSession(stub(yes), token, "audit.read", "global");
    expect(actor).not.toBeNull();
    expect(isActor(actor)).toBe(true);
    expect(actor!.userId).toBe(7);
    expect(Buffer.compare(actorSessionHash(actor!), hashToken(token))).toBe(0);
    expect(await authorizeSession(stub(no), token, "audit.read", "global")).toBeNull();
    // An answer for another permission, scope or with missing fields never yields an actor.
    expect(
      await authorizeSession(
        stub({ ...yes, out_permission: "audit.write" }),
        token,
        "audit.read",
        "global",
      ),
    ).toBeNull();
    expect(
      await authorizeSession(stub({ ...yes, out_scope: "general" }), token, "audit.read", "global"),
    ).toBeNull();
    expect(
      await authorizeSession(stub({ ...yes, out_role: null }), token, "audit.read", "global"),
    ).toBeNull();
  });

  it("never reaches the database for malformed input, an unknown permission or the adult scope", async () => {
    let calls = 0;
    const db = { query: async () => (calls++, { rows: [yes] }) } as unknown as Pool;
    const token = generateToken();
    expect(await authorizeSession(db, "short", "audit.read", "global")).toBeNull();
    expect(await authorizeSession(db, token, "recovery.approve", "global")).toBeNull();
    expect(await authorizeSession(db, token, "audit.read", "adult")).toBeNull();
    expect(await authorizeSession(db, token, "audit.read", undefined)).toBeNull();
    expect(await authorizeSession(db, null, "audit.read", "global")).toBeNull();
    expect(calls).toBe(0);
  });

  it("cannot be forged by a cast, a copy or a clone, and leaks nothing when serialized", async () => {
    const actor = (await authorizeSession(stub(yes), generateToken(), "audit.read", "global"))!;
    const forged = {
      userId: 7,
      role: "admin",
      scope: "global",
      permission: "audit.read",
    } as unknown as Actor;
    expect(isActor(forged)).toBe(false);
    expect(isActor({ ...actor })).toBe(false);
    expect(isActor(structuredClone({ ...actor }))).toBe(false);
    expect(() => actorSessionHash(forged)).toThrow();
    expect(Object.isFrozen(actor)).toBe(true);
    const text = JSON.stringify(actor) + String(actor) + JSON.stringify({ a: actor });
    expect(text).not.toMatch(/[0-9a-f]{32}/);
    expect(Object.keys(actor)).not.toContain("sessionHash");
    expect(() => {
      (actor as unknown as { role: string }).role = "admin";
    }).toThrow();
  });

  it("authorize() answers forbidden / not_found and treats adult as non-existent", async () => {
    const actor = (await authorizeSession(stub(yes), generateToken(), "audit.read", "global"))!;
    expect(authorize(actor, "audit.read", { scope: "global" })).toEqual({ ok: true });
    expect(authorize(actor, "audit.read", { scope: "general" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(authorize(actor, "report.resolve", { scope: "global" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(authorize(actor, "audit.read", { scope: "adult" })).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(authorize(null, "audit.read", { scope: "global" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(authorize({ ...actor }, "audit.read", { scope: "global" })).toEqual({
      ok: false,
      code: "forbidden",
    });
  });

  it("type level: null is the structural actor, a plain object is not an Actor", () => {
    // @ts-expect-error a plain object is not an Actor
    const bad: Actor = { userId: 1, role: "admin", scope: "global", permission: "audit.read" };
    void bad;
    expect(true).toBe(true);
  });
});
