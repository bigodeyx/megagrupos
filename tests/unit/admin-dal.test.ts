import { describe, expect, it } from "vitest";
import { createDal, type SessionResolver } from "../../admin/lib/data/dal-core";

const TOKEN = "A".repeat(43);
class Denied extends Error {}
const deny = (): never => {
  throw new Denied("denied");
};

const dal = (resolve: SessionResolver | null, ...cookie: [string | undefined] | []) =>
  createDal({ readCookie: async () => (cookie.length === 0 ? TOKEN : cookie[0]), resolve, deny });

describe("data access layer (S5.0 skeleton): fails closed", () => {
  it("S5.0 has no resolver: every session and permission check is refused", async () => {
    const layer = dal(null);
    expect(await layer.currentSession()).toBeNull();
    await expect(layer.requireSession()).rejects.toBeInstanceOf(Denied);
    await expect(layer.requireFullSession()).rejects.toBeInstanceOf(Denied);
    await expect(layer.requirePermission("audit.read")).rejects.toBeInstanceOf(Denied);
  });

  it("never asks the resolver for a malformed or absent cookie", async () => {
    let calls = 0;
    const resolve: SessionResolver = async () => {
      calls += 1;
      return { userId: 1, aal: 2 };
    };
    for (const cookie of [undefined, "", "short", "A".repeat(44), "A".repeat(42) + "!"]) {
      await expect(dal(resolve, cookie).requireSession()).rejects.toBeInstanceOf(Denied);
    }
    expect(calls).toBe(0);
  });

  it("treats a resolver failure as a refusal, never as an error page with detail", async () => {
    const resolve: SessionResolver = async () => {
      throw new Error("database down: password=hunter2");
    };
    await expect(dal(resolve).requireSession()).rejects.toBeInstanceOf(Denied);
    expect(await dal(resolve).currentSession()).toBeNull();
  });

  it("treats a cookie reader failure as a refusal", async () => {
    const layer = createDal({
      readCookie: async () => {
        throw new Error("boom");
      },
      resolve: async () => ({ userId: 1, aal: 2 }),
      deny,
    });
    await expect(layer.requireSession()).rejects.toBeInstanceOf(Denied);
  });

  it("returns a valid session, and keeps level 1 out of full-session routes", async () => {
    expect(await dal(async () => ({ userId: 7, aal: 2 })).requireFullSession()).toEqual({
      userId: 7,
      aal: 2,
    });
    expect(await dal(async () => ({ userId: 7, aal: 1 })).requireSession()).toEqual({
      userId: 7,
      aal: 1,
    });
    await expect(
      dal(async () => ({ userId: 7, aal: 1 })).requireFullSession(),
    ).rejects.toBeInstanceOf(Denied);
  });

  it("the resolver returning null is a refusal", async () => {
    await expect(dal(async () => null).requireSession()).rejects.toBeInstanceOf(Denied);
  });
});
