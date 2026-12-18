import { expect, test } from "@playwright/test";

const SITE = "https://megagrupos.example";

test.describe("indexing enabled (public production only)", () => {
  test("home is indexable with an absolute canonical", async ({ page }) => {
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    expect(response?.headers()["x-robots-tag"]).toBeUndefined();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "index, follow");
    const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
    expect(new URL(canonical ?? "").href).toBe(`${SITE}/`);
    await expect(page.locator("h1")).toHaveCount(1);
  });

  test("robots.txt allows crawling and links the absolute sitemap", async ({ request }) => {
    const body = await (await request.get("/robots.txt")).text();
    expect(body).toMatch(/Allow: \//);
    expect(body).toContain(`Sitemap: ${SITE}/sitemap.xml`);
  });

  test("sitemap lists only the canonical home URL", async ({ request }) => {
    const response = await request.get("/sitemap.xml");
    expect(response.status()).toBe(200);
    const body = await response.text();
    expect(body.match(/<loc>/g)).toHaveLength(1);
    expect(body).toContain(`<loc>${SITE}/</loc>`);
  });

  test("unknown routes still return a real 404", async ({ page }) => {
    const response = await page.goto("/rota-inexistente");
    expect(response?.status()).toBe(404);
  });
});
