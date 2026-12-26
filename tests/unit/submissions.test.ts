import { describe, expect, it, vi } from "vitest";
import { securityHeaders } from "@/lib/security-headers";
import { readSubmissionConfig } from "@/lib/submissions/config";
import { parseSubmission } from "@/lib/submissions/input";
import { clientAddress, hashAddress } from "@/lib/submissions/address";
import { verifyTurnstile } from "@/lib/submissions/turnstile";

const env = {
  SUBMISSIONS_ENABLED: "true",
  SUBMISSIONS_DATABASE_URL: "postgres://user@localhost/db",
  TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET_KEY: "secret",
  SUBMISSIONS_IP_SECRET: "x".repeat(32),
  SUBMISSIONS_TRUSTED_PROXY_HOPS: "1",
};
const form: Record<string, string> = {
  type: "group",
  title: "Receitas da Vovó",
  link: "https://t.me/receitas_da_vovo",
  category: "culinaria",
};
const parse = (change: Record<string, string> = {}) =>
  parseSubmission((name) => ({ ...form, ...change })[name], ["culinaria"]);

describe("public submission form", () => {
  it("is off unless every setting is present and well formed", () => {
    expect(readSubmissionConfig(env)).not.toBeNull();
    expect(readSubmissionConfig({})).toBeNull();
    for (const key of Object.keys(env)) {
      expect(readSubmissionConfig({ ...env, [key]: "" }), key).toBeNull();
    }
    expect(readSubmissionConfig({ ...env, SUBMISSIONS_IP_SECRET: "short" })).toBeNull();
  });

  it("validates what the visitor typed", () => {
    expect(parse()).toMatchObject({ ok: true, value: { username: "receitas_da_vovo" } });
    for (const change of [
      { type: "bot" },
      { title: "a" },
      { link: "https://t.me/+abcdef" },
      { category: "adulto" },
      { description: "a".repeat(2001) },
      { contact: "not-an-address" },
    ]) {
      expect(parse(change as unknown as Record<string, string>).ok, JSON.stringify(change)).toBe(
        false,
      );
    }
  });

  it("refuses a remote database without verified TLS and a bad hop count", () => {
    const off = (change: Record<string, string>) => readSubmissionConfig({ ...env, ...change });
    const remote = "postgres://user@db.example.com/db";
    expect(off({ SUBMISSIONS_DATABASE_URL: remote })).toBeNull();
    expect(off({ SUBMISSIONS_DATABASE_URL: `${remote}?sslmode=no-verify` })).toBeNull();
    expect(off({ SUBMISSIONS_DATABASE_URL: `${remote}?sslmode=verify-full` })).not.toBeNull();
    for (const hops of ["0", "4", "all"]) {
      expect(off({ SUBMISSIONS_TRUSTED_PROXY_HOPS: hops }), hops).toBeNull();
    }
  });

  it("requires success, the expected host and the expected action", async () => {
    const check = { secretKey: "s", token: "t", hostname: "megagrupos.com", address: "192.0.2.1" };
    const good = { success: true, hostname: "megagrupos.com", action: "submit_community" };
    const answer = (body: unknown, status = 200) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    expect(await verifyTurnstile(check, answer(good))).toBe(true);
    for (const bad of [
      { ...good, success: false, "error-codes": ["timeout-or-duplicate"] },
      { ...good, hostname: "example.com" },
      { ...good, action: "login" },
      { success: true },
    ]) {
      expect(await verifyTurnstile(check, answer(bad)), JSON.stringify(bad)).toBe(false);
    }
    expect(await verifyTurnstile(check, answer(good, 500))).toBe(false);
    expect(await verifyTurnstile({ ...check, token: "" }, answer(good))).toBe(false);
  });

  it("ignores what the visitor writes in x-forwarded-for", () => {
    expect(clientAddress("1.1.1.1, 203.0.113.9", 1)).toBe("203.0.113.9");
    expect(clientAddress("1.1.1.1, 203.0.113.9, 10.0.0.1", 2)).toBe("203.0.113.9");
    expect(clientAddress("203.0.113.9", 2)).toBeNull();
    expect(clientAddress("not an address", 1)).toBeNull();
    expect(clientAddress(null, 1)).toBeNull();
  });

  it("limits by IPv6 network and stores only a keyed hash", () => {
    expect(hashAddress("k", "2001:db8:0:1::1")).toEqual(hashAddress("k", "2001:0db8:0:1:ffff::2"));
    expect(hashAddress("k", "2001:db8:0:1::1")).not.toEqual(hashAddress("k", "2001:db8:0:2::1"));
    expect(hashAddress("k", "::ffff:192.0.2.1")).toEqual(hashAddress("k", "192.0.2.1"));
    expect(hashAddress("k", "192.0.2.1")).toHaveLength(32);
  });

  it("opens the content policy to the widget only when the form is on", () => {
    const csp = (turnstile: boolean) =>
      securityHeaders({ indexing: false, https: true, development: false, turnstile })[0]!.value;
    expect(csp(false)).not.toContain("cloudflare");
    expect(csp(true)).toContain("frame-src https://challenges.cloudflare.com");
  });
});
