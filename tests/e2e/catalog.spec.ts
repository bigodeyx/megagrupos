import { expect, test } from "@playwright/test";

// Runs with JavaScript disabled against the synthetic catalogue: the whole catalogue works from the
// HTML of the server.
test.describe("catalogue without JavaScript", () => {
  test("navigates from the home to a community and to Telegram", async ({ page }) => {
    await page.goto("/");
    await page
      .getByRole("navigation", { name: "Principal" })
      .getByRole("link", { name: "Grupos" })
      .click();
    await expect(page.locator("h1")).toHaveText("Grupos do Telegram");
    await page.getByRole("link", { name: "Próxima" }).click();
    await expect(page).toHaveURL(/\/grupos\/pagina\/2$/);
    await page.getByRole("link", { name: /Programação em Júpiter/ }).click();
    await expect(page).toHaveURL(/\/grupo\/grupo-sintetico-01$/);
    const open = page.getByRole("link", { name: "Abrir grupo no Telegram" });
    await expect(open).toHaveAttribute("href", "https://t.me/grupo_sintetico_01");
    await expect(open).toHaveAttribute("rel", /nofollow/);
  });

  test("text from the catalogue is never markup", async ({ page }) => {
    await page.goto("/grupo/grupo-sintetico-01");
    await expect(page.locator("h1")).toContainText("<script>alert(1)</script>");
    const json = await page.locator('script[type="application/ld+json"]').textContent();
    expect(json).not.toContain("<");
    expect(JSON.parse(json ?? "")["@type"]).toBe("BreadcrumbList");
  });

  test("searches with a plain form, without accents", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("searchbox").fill("programacao");
    await page.getByRole("button", { name: "Buscar" }).click();
    await expect(page.getByRole("status")).toContainText("1 resultado");
    await page.goto("/busca?q=sintetico&pagina=2");
    await expect(page.getByRole("navigation", { name: "Paginação" })).toContainText(
      "Página 2 de 2",
    );
    await page.goto("/busca?q=sintetico&pagina=999");
    await expect(page.getByRole("navigation", { name: "Paginação" })).toContainText(
      "Página 2 de 2",
    );
    await page.goto("/busca?q=%3Cimg+src%3Dx%3E&q=b");
    await expect(page.locator("main img")).toHaveCount(0);
  });

  test("answers a real 404 for what does not exist", async ({ request }) => {
    for (const path of [
      "/grupo/nao-existe",
      "/grupo/canal-sintetico-01",
      "/categoria/nao-existe",
      "/grupos/pagina/1",
      "/grupos/pagina/3",
      "/grupos/pagina/abc",
      "/canais/pagina/2",
      "/adultos",
    ]) {
      expect((await request.get(path)).status(), path).toBe(404);
    }
  });

  test("has no horizontal scroll on a small phone", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    for (const path of ["/", "/grupos", "/grupo/grupo-sintetico-01", "/politica-de-privacidade"]) {
      await page.goto(path);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, path).toBeLessThanOrEqual(0);
    }
  });
});
