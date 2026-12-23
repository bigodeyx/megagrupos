import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  allowsUnsafeEval,
  applyStaticHeaders,
  buildCsp,
  newNonce,
  STATIC_HEADERS,
} from "../../admin/lib/headers";

describe("admin headers (owner decision D42, proposal 8.1)", () => {
  const headers = Object.fromEntries(STATIC_HEADERS.map(([k, v]) => [k.toLowerCase(), v]));

  it("sets every header of section 8.1, with no HSTS preload", () => {
    expect(headers["strict-transport-security"]).toMatch(/^max-age=\d+/);
    expect(headers["strict-transport-security"]).not.toMatch(/preload/i);
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(headers["cache-control"]).toMatch(/no-store/);
  });

  it("is noindex unconditionally and does not read the site's indexing switch", () => {
    expect(headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    const previous = process.env.SITE_INDEXING_ENABLED;
    process.env.SITE_INDEXING_ENABLED = "true";
    try {
      const target = new Headers();
      applyStaticHeaders(target);
      expect(target.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    } finally {
      if (previous === undefined) delete process.env.SITE_INDEXING_ENABLED;
      else process.env.SITE_INDEXING_ENABLED = previous;
    }
  });

  it("allows passkeys only for the own origin and nothing else powerful", () => {
    const policy = headers["permissions-policy"] ?? "";
    expect(policy).toContain("publickey-credentials-get=(self)");
    expect(policy).toContain("publickey-credentials-create=(self)");
    for (const feature of ["camera", "microphone", "geolocation", "payment", "usb"]) {
      expect(policy).toContain(`${feature}=()`);
    }
  });

  it("builds a strict CSP with the nonce and no unsafe source in production", () => {
    const csp = buildCsp("abc123==");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'nonce-abc123==' 'strict-dynamic'");
    expect(csp).toContain("style-src 'self' 'nonce-abc123=='");
    for (const directive of [
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'self'",
      "connect-src 'self'",
    ]) {
      expect(csp).toContain(directive);
    }
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*|https?:/);
  });

  it("allows unsafe-eval only for the development server", () => {
    expect(buildCsp("n", true)).toContain("'unsafe-eval'");
    expect(buildCsp("n", false)).not.toContain("'unsafe-eval'");
  });

  it("generates a different 128-bit nonce every time", () => {
    const seen = new Set(Array.from({ length: 200 }, () => newNonce()));
    expect(seen.size).toBe(200);
    for (const nonce of seen) {
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    }
  });

  it("allows unsafe-eval only for NODE_ENV=development AND ADMIN_ENVIRONMENT=local", () => {
    expect(allowsUnsafeEval("development", "local")).toBe(true);
    for (const nodeEnv of ["development", "production", "test", "", undefined]) {
      for (const environment of ["staging", "production", "Local", "", undefined]) {
        expect(allowsUnsafeEval(nodeEnv, environment), `${nodeEnv} / ${environment}`).toBe(false);
      }
    }
    for (const nodeEnv of ["production", "test", "", undefined, "Development"]) {
      expect(allowsUnsafeEval(nodeEnv, "local"), String(nodeEnv)).toBe(false);
    }
  });

  it("the proxy decides unsafe-eval only through allowsUnsafeEval, never from NODE_ENV alone", () => {
    const proxy = readFileSync(new URL("../../admin/proxy.ts", import.meta.url), "utf8");
    expect(proxy).toContain("allowsUnsafeEval(process.env.NODE_ENV, result.config.environment)");
    expect(proxy).not.toMatch(/NODE_ENV\s*===/);
    expect(proxy).toMatch(/result\.state === "enabled" &&/);
  });
});
