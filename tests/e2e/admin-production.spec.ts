import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// The administrative area ENABLED for the PRODUCTION environment, with synthetic settings
// (scripts/e2e-admin-server.mjs production): host admin.megagrupos.com, https. The server listens on a
// loopback port, so each request names the production host and says it arrived over https, exactly
// as a TLS-terminating reverse proxy would.
const HOST = "admin.megagrupos.com";
const proxied = { host: HOST, "x-forwarded-proto": "https" };

function expectSecurityHeaders(headers: Record<string, string | undefined>, label: string) {
  const csp = headers["content-security-policy"] ?? "";
  expect(csp, label).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
  expect(csp, label).not.toMatch(/unsafe-eval|unsafe-inline/);
  expect(headers["strict-transport-security"], label).toMatch(/max-age=\d+/);
  expect(headers["strict-transport-security"], label).not.toMatch(/preload/);
  expect(headers["x-content-type-options"], label).toBe("nosniff");
  expect(headers["x-frame-options"], label).toBe("DENY");
  expect(headers["referrer-policy"], label).toBe("no-referrer");
  expect(headers["cross-origin-opener-policy"], label).toBe("same-origin");
  expect(headers["cross-origin-resource-policy"], label).toBe("same-origin");
  expect(headers["cache-control"], label).toMatch(/no-store/);
  expect(headers["x-robots-tag"], label).toBe("noindex, nofollow, noarchive");
  expect(headers["set-cookie"], label).toBeUndefined();
}

test.describe("admin area enabled in the production environment", () => {
  test("the security probe does not exist: /sonda is a 404 with every security header", async ({
    request,
  }) => {
    for (const path of ["/sonda", "/sonda/"]) {
      const response = await request.get(path, { headers: proxied });
      expect(response.status(), path).toBe(404);
      expectSecurityHeaders(response.headers(), path);
    }
  });

  test("/saude and /robots.txt answer, with the strict CSP and every security header", async ({
    request,
  }) => {
    const health = await request.get("/saude", { headers: proxied });
    expect(health.status()).toBe(200);
    expect(await health.text()).toBe("");
    expectSecurityHeaders(health.headers(), "/saude");

    const robots = await request.get("/robots.txt", { headers: proxied });
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toMatch(/Disallow: \//);
    expectSecurityHeaders(robots.headers(), "/robots.txt");
  });

  test("everything else is a 404 with the same headers", async ({ request }) => {
    for (const path of [
      "/",
      "/entrar",
      "/painel",
      "/sitemap.xml",
      "/api/x",
      "/_next/static/x.js",
    ]) {
      const response = await request.get(path, { headers: proxied });
      expect(response.status(), path).toBe(404);
      expectSecurityHeaders(response.headers(), path);
    }
  });

  test("a request that is not for the production host or not marked https is a 404 (still with headers)", async ({
    request,
  }) => {
    const cases: Record<string, string>[] = [
      {},
      { host: HOST },
      { host: HOST, "x-forwarded-proto": "http" },
      { host: "localhost:3203", "x-forwarded-proto": "https" },
      { host: HOST, "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" },
    ];
    for (const headers of cases) {
      const response = await request.get("/saude", { headers });
      expect(response.status(), JSON.stringify(headers)).toBe(404);
      expectSecurityHeaders(response.headers(), JSON.stringify(headers));
    }
  });

  test("a mutation is refused unless it names the https production origin", async ({ request }) => {
    const refused = await request.fetch("/saude", {
      method: "POST",
      headers: { ...proxied, origin: "http://localhost:3203" },
    });
    expect(refused.status()).toBe(403);
    expectSecurityHeaders(refused.headers(), "POST refused");
    const passed = await request.fetch("/saude", {
      method: "POST",
      headers: { ...proxied, origin: `https://${HOST}`, "sec-fetch-site": "same-origin" },
    });
    expect(passed.status()).toBe(405);
  });

  test("the production client bundle holds no placeholder secret", async () => {
    const root = join(process.cwd(), "admin", ".next-e2e-admin-production", "static");
    const walk = (directory: string): string[] =>
      readdirSync(directory).flatMap((name) => {
        const path = join(directory, name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    const files = walk(root);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toContain("CHANGE_ME");
    }
  });
});
