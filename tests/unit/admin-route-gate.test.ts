import { describe, expect, it } from "vitest";
import { isTokenShape as databaseLayerShape } from "../../src/auth/tokens.ts";
import { isTokenShape, OPEN_PATHS, routeGate, sessionCookieName } from "../../admin/lib/route-gate";

describe("route gate (the optimistic check of the proxy)", () => {
  it("opens only the explicit allow-list, and the probe outside production", () => {
    for (const path of OPEN_PATHS) {
      for (const env of ["local", "staging", "production"] as const) {
        expect(routeGate(path, env)).toBe("open");
      }
    }
    expect(routeGate("/sonda", "local")).toBe("open");
    expect(routeGate("/sonda", "staging")).toBe("open");
    expect(routeGate("/sonda", "production")).toBe("deny");
  });

  it.each([
    "/",
    "/entrar",
    "/painel",
    "/admin",
    "/api/anything",
    "/saude/",
    "/saude/x",
    "/SAUDE",
    "/sonda/",
    "/sonda/../",
    "/%73aude",
    "/_next/data/x.json",
    "/_next/image",
    "/_next/static",
    "//saude",
    "/robots.txt/",
    "/sitemap.xml",
  ])("denies %s", (path) => {
    expect(routeGate(path, "production")).toBe("deny");
  });

  it("uses the __Host- cookie everywhere except local development", () => {
    expect(sessionCookieName("production")).toBe("__Host-mg_admin");
    expect(sessionCookieName("staging")).toBe("__Host-mg_admin");
    expect(sessionCookieName("local")).toBe("mg_admin_local");
  });

  it("recognises the same token shape as the database layer", () => {
    const samples = [
      "A".repeat(43),
      "a-_".repeat(14) + "a",
      "A".repeat(42),
      "A".repeat(44),
      "A".repeat(42) + "=",
      "A".repeat(42) + " ",
      "A".repeat(42) + "!",
      "",
      "../" + "A".repeat(40),
      "A".repeat(42) + "\n",
      undefined,
      null,
      42,
    ];
    for (const sample of samples) {
      expect(isTokenShape(sample), String(sample)).toBe(databaseLayerShape(sample));
    }
  });
});
