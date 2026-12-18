import { expect, test } from "@playwright/test";

// JavaScript is disabled for the whole suite: everything asserted here must be in the initial HTML.
const TITLE = "Grupos Telegram | Encontre Grupos e Canais — MegaGrupos";

test.describe("indexing disabled (default for non-public environments)", () => {
  test("home renders its main content in the initial HTML", async ({ page }) => {
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR");
    await expect(page).toHaveTitle(TITLE);
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("h1")).toHaveText("Grupos e canais do Telegram");
  });

  test("home is noindex and has an absolute self-referencing canonical", async ({
    page,
    baseURL,
  }) => {
    const response = await page.goto("/");
    expect(response?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
    expect(new URL(canonical ?? "").href).toBe(`${baseURL}/`);
  });

  test("title does not claim freshness", async ({ page }) => {
    await page.goto("/");
    expect(await page.title()).not.toMatch(/atualizados/i);
  });

  test("robots.txt blocks crawling and sitemap has no URLs", async ({ request }) => {
    const robots = await request.get("/robots.txt");
    expect(robots.status()).toBe(200);
    const body = await robots.text();
    expect(body).toMatch(/Disallow: \//);
    expect(body).not.toMatch(/Sitemap:/i);

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.status()).toBe(200);
    expect(await sitemap.text()).not.toContain("<loc>");
  });

  test("unknown routes return a real 404", async ({ page }) => {
    const response = await page.goto("/rota-inexistente");
    expect(response?.status()).toBe(404);
  });

  test("sends basic security headers and hides the framework header", async ({ request }) => {
    const headers = (await request.get("/")).headers();
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"]).toBeDefined();
    expect(headers["x-powered-by"]).toBeUndefined();
  });
});
