import { expect, test } from "@playwright/test";

// The administrative area enabled with synthetic, throwaway settings (scripts/e2e-admin-server.mjs).
// S5.0 exposes no feature: only /saude, /robots.txt and (outside production) the /sonda probe.
const ADMIN_PORT = 3202;
const asHeaders = (list: Record<string, string>[]) => list;
const HOST = `localhost:${ADMIN_PORT}`;

test.describe("admin area enabled: security headers and CSP", () => {
  test("every response carries the headers of proposal 8.1, including 404", async ({ request }) => {
    for (const path of [
      "/saude",
      "/robots.txt",
      "/sonda",
      "/",
      "/entrar",
      "/_next/static/none.js",
    ]) {
      const response = await request.get(path);
      const headers = response.headers();
      expect(headers["content-security-policy"], path).toMatch(
        /script-src 'self' 'nonce-[^']+' 'strict-dynamic'/,
      );
      expect(headers["strict-transport-security"], path).toMatch(/max-age=\d+/);
      expect(headers["strict-transport-security"], path).not.toMatch(/preload/);
      expect(headers["x-content-type-options"], path).toBe("nosniff");
      expect(headers["x-frame-options"], path).toBe("DENY");
      expect(headers["referrer-policy"], path).toBe("no-referrer");
      expect(headers["cross-origin-opener-policy"], path).toBe("same-origin");
      expect(headers["cross-origin-resource-policy"], path).toBe("same-origin");
      expect(headers["permissions-policy"], path).toContain("publickey-credentials-get=(self)");
      expect(headers["cache-control"], path).toMatch(/no-store/);
      expect(headers["x-robots-tag"], path).toBe("noindex, nofollow, noarchive");
      expect(headers["set-cookie"], path).toBeUndefined();
    }
  });

  test("the nonce changes on every request", async ({ request }) => {
    const nonces = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const csp = (await request.get("/saude")).headers()["content-security-policy"] ?? "";
      nonces.add(csp.match(/'nonce-([^']+)'/)?.[1] ?? "");
    }
    expect(nonces.size).toBe(12);
    expect(nonces.has("")).toBe(false);
  });
});

test.describe("admin area enabled: routes", () => {
  test("/saude answers 200 with an empty body", async ({ request }) => {
    const response = await request.get("/saude");
    expect(response.status()).toBe(200);
    expect(await response.text()).toBe("");
  });

  test("/robots.txt blocks everything; there is no sitemap", async ({ request }) => {
    const robots = await request.get("/robots.txt");
    expect(robots.status()).toBe(200);
    const body = await robots.text();
    expect(body).toMatch(/Disallow: \//);
    expect(body).not.toMatch(/Sitemap:|^Allow:/im);
    expect((await request.get("/sitemap.xml")).status()).toBe(404);
  });

  test("everything else is a 404 for an anonymous visitor (no login exists in S5.0)", async ({
    request,
  }) => {
    for (const path of [
      "/",
      "/entrar",
      "/painel",
      "/admin",
      "/api/x",
      "/saude/x",
      "/SAUDE",
      "/_next/data/x.json",
    ]) {
      expect((await request.get(path)).status(), path).toBe(404);
    }
  });

  test("a malformed or forged session cookie changes nothing", async ({ request }) => {
    for (const cookie of [
      "mg_admin_local=x",
      `mg_admin_local=${"A".repeat(43)}`,
      "__Host-mg_admin=" + "A".repeat(43),
    ]) {
      const response = await request.get("/painel", { headers: { cookie } });
      expect(response.status(), cookie).toBe(404);
    }
  });
});

test.describe("admin area enabled: reverse-proxy and origin failures are closed", () => {
  test("a forwarded host or proto that disagrees is a 404", async ({ request }) => {
    for (const headers of asHeaders([
      { "x-forwarded-host": "evil.example" },
      { "x-forwarded-host": `${HOST}, evil.example` },
      { "x-forwarded-proto": "https" },
      { "x-forwarded-proto": "http, https" },
    ])) {
      expect((await request.get("/saude", { headers })).status(), JSON.stringify(headers)).toBe(
        404,
      );
    }
  });

  test("a request for another host is a 404", async ({ request }) => {
    const response = await request.get("/saude", { headers: { host: "evil.example" } });
    expect(response.status()).toBe(404);
  });

  test("a mutation without a same-origin proof is refused with 403 before any handler", async ({
    request,
  }) => {
    for (const headers of asHeaders([
      {},
      { origin: "null" },
      { origin: "http://evil.example" },
      { origin: `https://${HOST}` },
      { origin: `http://${HOST}`, "sec-fetch-site": "cross-site" },
      { origin: `http://${HOST}`, "sec-fetch-site": "same-site" },
    ])) {
      const response = await request.fetch("/saude", { method: "POST", headers });
      expect(response.status(), JSON.stringify(headers)).toBe(403);
    }
  });

  test("a same-origin mutation passes the guard (and meets the handler: 405)", async ({
    request,
  }) => {
    const response = await request.fetch("/saude", {
      method: "POST",
      headers: { origin: `http://${HOST}`, "sec-fetch-site": "same-origin" },
    });
    expect(response.status()).toBe(405);
  });
});

test.describe("admin area enabled: CSP with nonce end to end (JavaScript on)", () => {
  test.use({ javaScriptEnabled: true });

  test("the probe page hydrates under the CSP with zero violations, and every script has the nonce", async ({
    page,
  }) => {
    const problems: string[] = [];
    page.on("console", (message) => {
      if (/Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        (window as unknown as { __csp: string[] }).__csp = [
          ...((window as unknown as { __csp?: string[] }).__csp ?? []),
          `${event.violatedDirective} ${event.blockedURI}`,
        ];
      });
    });

    const response = await page.goto("/sonda");
    expect(response?.status()).toBe(200);
    const csp = response?.headers()["content-security-policy"] ?? "";
    const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();

    await expect(page.locator("#hydrated")).toHaveText("hidratado");
    await expect(page.locator("#nonce-present")).toHaveText("nonce presente");

    const scripts = await page.locator("script").evaluateAll((nodes) =>
      nodes.map((node) => ({
        nonce: (node as HTMLScriptElement).nonce,
        src: (node as HTMLScriptElement).src,
      })),
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(script.nonce, script.src).toBe(nonce);

    expect(
      await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []),
    ).toEqual([]);
    expect(problems).toEqual([]);
  });

  test("each page load gets a different nonce", async ({ page }) => {
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const response = await page.goto("/sonda");
      seen.add(response?.headers()["content-security-policy"]?.match(/'nonce-([^']+)'/)?.[1] ?? "");
    }
    expect(seen.size).toBe(4);
  });

  test("an inline event handler (no nonce possible) is blocked and reported", async ({ page }) => {
    await page.goto("/sonda");
    await expect(page.locator("#hydrated")).toHaveText("hidratado");
    const result = await page.evaluate(async () => {
      const violations: string[] = [];
      document.addEventListener("securitypolicyviolation", (event) =>
        violations.push(event.violatedDirective),
      );
      const button = document.createElement("button");
      button.id = "evil";
      button.setAttribute("onclick", "window.__evil = true");
      document.body.appendChild(button);
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { ran: (window as unknown as { __evil?: boolean }).__evil === true, violations };
    });
    expect(result.ran).toBe(false);
    expect(result.violations.some((directive) => directive.startsWith("script-src"))).toBe(true);
  });

  test("the page cannot reach a remote origin (connect-src self)", async ({ page }) => {
    await page.goto("/sonda");
    const remote = await page.evaluate(async () => {
      try {
        await fetch("https://example.invalid/", { mode: "no-cors" });
        return "allowed";
      } catch {
        return "blocked";
      }
    });
    expect(remote).toBe("blocked");
  });
});
