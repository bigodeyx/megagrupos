import { describe, expect, it, vi } from "vitest";
import { securityHeaders } from "@/lib/security-headers";
import { readSubmissionConfig } from "@/lib/submissions/config";
import { parseSubmission } from "@/lib/submissions/input";
import { hashAddress, verifyTurnstile } from "@/lib/submissions/submit";

const env = {
  SUBMISSIONS_ENABLED: "true",
  SUBMISSIONS_DATABASE_URL: "postgres://user@localhost/db",
  TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET_KEY: "secret",
  SUBMISSIONS_IP_SECRET: "x".repeat(32),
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

  it("accepts only an explicit anti-bot success", async () => {
    const answer = (body: unknown, status = 200) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    expect(await verifyTurnstile("s", "token", answer({ success: true }))).toBe(true);
    expect(await verifyTurnstile("s", "token", answer({ success: false }))).toBe(false);
    expect(await verifyTurnstile("s", "token", answer({ success: true }, 500))).toBe(false);
    expect(await verifyTurnstile("s", "", answer({ success: true }))).toBe(false);
  });

  it("hashes the address added by the proxy, not the one the visitor claims", () => {
    const proxy = hashAddress("k", "203.0.113.9");
    expect(hashAddress("k", "1.1.1.1, 203.0.113.9")).toEqual(proxy);
    expect(proxy).toHaveLength(32);
  });

  it("opens the content policy to the widget only when the form is on", () => {
    const csp = (turnstile: boolean) =>
      securityHeaders({ indexing: false, https: true, development: false, turnstile })[0]!.value;
    expect(csp(false)).not.toContain("cloudflare");
    expect(csp(true)).toContain("frame-src https://challenges.cloudflare.com");
  });
});
