import { expect, test } from "@playwright/test";

// The administrative area with ADMIN_AREA_ENABLED unset: everything is 404 (fail closed), with the
// security headers on every response, and the database/verifier are never involved (none is configured).
const PATHS = [
  "/",
  "/entrar",
  "/painel",
  "/sonda",
  "/saude",
  "/api/x",
  "/_next/static/x.js",
  "/a/b/c",
  "/sitemap.xml",
];

test.describe("admin area disabled (default)", () => {
  for (const path of PATHS) {
    test(`GET ${path} is a 404 with the security headers`, async ({ request }) => {
      const response = await request.get(path);
      expect(response.status()).toBe(404);
      const headers = response.headers();
      expect(headers["content-security-policy"]).toMatch(/default-src 'none'/);
      expect(headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
      expect(headers["cache-control"]).toMatch(/no-store/);
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["set-cookie"]).toBeUndefined();
      expect(headers["x-powered-by"]).toBeUndefined();
    });
  }

  test("a mutation is a 404 too, not a 405 or a 403", async ({ request }) => {
    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const response = await request.fetch("/saude", {
        method,
        headers: { origin: "http://localhost" },
      });
      expect(response.status(), method).toBe(404);
    }
  });

  test("robots.txt is the only answer: it blocks every crawler", async ({ request }) => {
    const response = await request.get("/robots.txt");
    expect(response.status()).toBe(200);
    expect(await response.text()).toMatch(/Disallow: \//);
    expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
  });

  test("the pages do not even reveal that an area exists (same body for every path)", async ({
    request,
  }) => {
    const bodies = new Set<string>();
    for (const path of PATHS) bodies.add(await (await request.get(path)).text());
    expect(bodies.size).toBe(1);
  });
});
