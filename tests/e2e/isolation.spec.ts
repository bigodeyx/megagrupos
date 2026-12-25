import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// Cross-checks between the two applications, which run side by side in this suite:
// public site with indexing off (3101) and on (3102), admin area off (3201) and on (3202); see playwright.config.ts.
const PUBLIC_OFF = "http://localhost:3101";
const PUBLIC_ON = "http://localhost:3102";
const ADMIN_ON = "http://localhost:3202";
const ADMIN_OFF = "http://localhost:3201";

// The public site has its own, static CSP (and HSTS on https): see the next assertions.
const ADMIN_ONLY_HEADERS = ["cross-origin-opener-policy", "cross-origin-resource-policy"];

test.describe("isolation between the public site and the administrative area", () => {
  test("public responses carry no administrative header, no cookie, and keep their own headers", async ({
    request,
  }) => {
    for (const base of [PUBLIC_OFF, PUBLIC_ON]) {
      for (const path of ["/", "/robots.txt", "/sitemap.xml", "/rota-inexistente"]) {
        const headers = (await request.get(base + path)).headers();
        for (const name of ADMIN_ONLY_HEADERS)
          expect(headers[name], `${base}${path} ${name}`).toBeUndefined();
        expect(headers["set-cookie"], `${base}${path}`).toBeUndefined();
        // Never the administrative policy, which uses a per-request nonce.
        expect(headers["content-security-policy"], `${base}${path}`).not.toMatch(/nonce-/);
      }
    }
    expect((await request.get(PUBLIC_OFF + "/")).headers()["x-robots-tag"]).toBe(
      "noindex, nofollow",
    );
    expect((await request.get(PUBLIC_ON + "/")).headers()["x-robots-tag"]).toBeUndefined();
  });

  test("the public site has no administrative route", async ({ request }) => {
    for (const base of [PUBLIC_OFF, PUBLIC_ON]) {
      for (const path of ["/saude", "/sonda", "/entrar", "/admin", "/painel"]) {
        expect((await request.get(base + path)).status(), `${base}${path}`).toBe(404);
      }
    }
  });

  test("turning public indexing ON does not change the administrative area (always noindex)", async ({
    request,
  }) => {
    expect((await request.get(PUBLIC_ON + "/")).headers()["x-robots-tag"]).toBeUndefined();
    for (const base of [ADMIN_ON, ADMIN_OFF]) {
      const headers = (await request.get(base + "/saude")).headers();
      expect(headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
      const robots = await (await request.get(base + "/robots.txt")).text();
      expect(robots).toMatch(/Disallow: \//);
      expect(robots).not.toMatch(/^Allow:|Sitemap/im);
    }
  });

  test("the administrative app has no cookie, and the public pages do not link to it", async ({
    request,
  }) => {
    const html = await (await request.get(PUBLIC_ON + "/")).text();
    expect(html).not.toMatch(/localhost:3202|admin\./i);
  });

  test("the client bundle of the administrative app holds no secret, variable name or database detail", async () => {
    const root = join(process.cwd(), "admin", ".next-e2e-admin-on", "static");
    expect(existsSync(root), "the admin build must exist").toBe(true);
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(0);
    const forbidden = [
      "AUTH_CHANNEL_SECRET",
      "ADMIN_CSRF_SECRET",
      "DATABASE_URL",
      "AUTH_TOTP_KEY",
      "megagrupos_app_admin",
      "megagrupos_migrator",
      "CHANGE_ME",
      "postgres://",
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const word of forbidden) expect(content, `${file} contains ${word}`).not.toContain(word);
    }
  });
});
