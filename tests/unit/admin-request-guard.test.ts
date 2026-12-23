import { describe, expect, it } from "vitest";
import { guardRequest } from "../../admin/lib/request-guard";

type GuardConfig = Parameters<typeof guardRequest>[0];

const local = { host: "localhost:3200", scheme: "http" as const };
const prod = { host: "admin.megagrupos.com", scheme: "https" as const };
const h = (init: Record<string, string>) => new Headers(init);
const decide = (config: GuardConfig, method: string, init: Record<string, string>) =>
  guardRequest(config, method, h(init)).action;

describe("request guard: host, forwarded headers and scheme", () => {
  it("allows the configured host", () => {
    expect(decide(local, "GET", { host: "localhost:3200" })).toBe("allow");
    expect(
      decide(prod, "GET", { host: "admin.megagrupos.com", "x-forwarded-proto": "https" }),
    ).toBe("allow");
  });

  it.each([
    ["a different host", { host: "evil.example" }],
    ["the public site host", { host: "megagrupos.com" }],
    ["a sibling subdomain", { host: "www.megagrupos.com" }],
    ["a different port", { host: "localhost:3000" }],
    ["a missing host", {}],
    ["an empty host", { host: "" }],
    ["a duplicated host", { host: "localhost:3200, evil.example" }],
  ])("answers 404 for %s", (_label, init) => {
    expect(decide(local, "GET", init)).toBe("not-found");
  });

  it.each([
    ["a forwarded host that differs", { "x-forwarded-host": "evil.example" }],
    ["a forwarded host list", { "x-forwarded-host": "localhost:3200, evil.example" }],
    ["a forwarded proto that differs from the scheme", { "x-forwarded-proto": "https" }],
    ["a forwarded proto list", { "x-forwarded-proto": "http, https" }],
  ])("answers 404 for %s", (_label, extra) => {
    expect(decide(local, "GET", { host: "localhost:3200", ...extra })).toBe("not-found");
  });

  it("never lets a forwarded host replace the real one", () => {
    expect(decide(prod, "GET", { host: "evil.example", "x-forwarded-host": prod.host })).toBe(
      "not-found",
    );
  });

  it("outside local, refuses a request that is not known to be https", () => {
    expect(decide(prod, "GET", { host: prod.host })).toBe("not-found");
    expect(decide(prod, "GET", { host: prod.host, "x-forwarded-proto": "http" })).toBe("not-found");
    expect(decide(prod, "GET", { host: prod.host, "x-forwarded-proto": "HTTPS" })).toBe(
      "not-found",
    );
  });

  it("matches the host case-insensitively but only against the configured value", () => {
    expect(decide(local, "GET", { host: "LOCALHOST:3200" })).toBe("allow");
  });
});

describe("request guard: mutations must come from the same origin", () => {
  const base = { host: "localhost:3200" };
  const ok = { ...base, origin: "http://localhost:3200" };

  it.each(["GET", "HEAD", "OPTIONS", "get"])("does not demand an origin for %s", (method) => {
    expect(decide(local, method, base)).toBe("allow");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "post"])(
    "allows %s from the same origin",
    (method) => {
      expect(decide(local, method, ok)).toBe("allow");
      expect(decide(local, method, { ...ok, "sec-fetch-site": "same-origin" })).toBe("allow");
    },
  );

  it.each([
    ["no origin", base],
    ["the null origin", { ...base, origin: "null" }],
    ["another host", { ...base, origin: "http://evil.example" }],
    ["a sibling subdomain", { ...base, origin: "http://admin2.localhost:3200" }],
    ["another scheme", { ...base, origin: "https://localhost:3200" }],
    ["another port", { ...base, origin: "http://localhost:3000" }],
    ["a trailing path", { ...base, origin: "http://localhost:3200/" }],
    ["an origin list", { ...base, origin: "http://localhost:3200, http://evil.example" }],
    ["cross-site fetch metadata", { ...ok, "sec-fetch-site": "cross-site" }],
    ["same-site fetch metadata", { ...ok, "sec-fetch-site": "same-site" }],
    ["none fetch metadata", { ...ok, "sec-fetch-site": "none" }],
    ["a fetch metadata list", { ...ok, "sec-fetch-site": "same-origin, cross-site" }],
  ])("answers 403 for a POST with %s", (_label, init) => {
    expect(decide(local, "POST", init)).toBe("forbidden");
  });

  it("checks the host before the origin (an unknown host is 404, not 403)", () => {
    expect(decide(local, "POST", { host: "evil.example", origin: "http://evil.example" })).toBe(
      "not-found",
    );
  });

  it("uses https origins outside local", () => {
    const headers = { host: prod.host, "x-forwarded-proto": "https" };
    expect(decide(prod, "POST", { ...headers, origin: "https://admin.megagrupos.com" })).toBe(
      "allow",
    );
    expect(decide(prod, "POST", { ...headers, origin: "http://admin.megagrupos.com" })).toBe(
      "forbidden",
    );
  });
});
