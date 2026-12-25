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

  test("sitemap lists exactly the canonical, indexable pages", async ({ request }) => {
    const response = await request.get("/sitemap.xml");
    expect(response.status()).toBe(200);
    const paths = [...(await response.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) =>
      m[1]!.replace(SITE, ""),
    );
    expect(paths).toContain("/");
    expect(paths).toContain("/grupos/pagina/2");
    expect(paths).toContain("/grupo/grupo-sintetico-01");
    expect(paths).toContain("/categoria/tecnologia/pagina/2");
    // Empty category, noindex entry and internal search stay out.
    expect(paths).not.toContain("/categoria/viagens");
    expect(paths).not.toContain("/canal/canal-sintetico-03");
    expect(paths.filter((path) => path.startsWith("/busca"))).toEqual([]);
    for (const path of paths) {
      expect((await request.get(path)).status(), path).toBe(200);
    }
  });

  test("every kind of page has its own title, description and canonical", async ({ page }) => {
    const titles = new Set<string>();
    const paths = [
      "/",
      "/grupos",
      "/grupos/pagina/2",
      "/canais",
      "/categorias",
      "/categoria/tecnologia",
      "/grupo/grupo-sintetico-01",
      "/canal/canal-sintetico-01",
      "/sobre",
      "/contato",
      "/adicionar",
      "/termos",
      "/politica-de-privacidade",
    ];
    for (const path of paths) {
      await page.goto(path);
      titles.add(await page.title());
      await expect(page.locator("h1"), path).toHaveCount(1);
      await expect(page.locator('meta[name="robots"]'), path).toHaveAttribute(
        "content",
        "index, follow",
      );
      await expect(page.locator('meta[name="description"]'), path).toHaveAttribute(
        "content",
        /.{20,}/,
      );
      await expect(page.locator('meta[property="og:image"]'), path).toHaveAttribute(
        "content",
        `${SITE}/og.png`,
      );
      const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
      expect(new URL(canonical ?? "").href, path).toBe(new URL(path, SITE).href);
    }
    expect(titles.size).toBe(paths.length);
  });

  test("search, empty lists and noindex entries are kept out of the index", async ({ page }) => {
    for (const path of [
      "/busca",
      "/busca?q=grupo",
      "/categoria/viagens",
      "/canal/canal-sintetico-03",
    ]) {
      await page.goto(path);
      await expect(page.locator('meta[name="robots"]'), path).toHaveAttribute(
        "content",
        "noindex, follow",
      );
    }
  });

  test("sends HSTS and a content security policy", async ({ request }) => {
    const headers = (await request.get("/")).headers();
    expect(headers["strict-transport-security"]).toBe("max-age=31536000");
    expect(headers["content-security-policy"]).toContain("default-src 'self'");
    expect(headers["content-security-policy"]).not.toContain("unsafe-eval");
  });

  test("unknown routes still return a real 404", async ({ page }) => {
    const response = await page.goto("/rota-inexistente");
    expect(response?.status()).toBe(404);
  });
});
