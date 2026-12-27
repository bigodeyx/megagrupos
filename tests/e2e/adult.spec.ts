import { expect, test } from "@playwright/test";

// Section switched on, on localhost, with fictitious data. No JavaScript, like the other suites.
test.describe.configure({ mode: "serial" });

test("shows no record before access is granted, and is never indexable", async ({ page }) => {
  for (const path of ["/adultos", "/adultos/grupos", "/adultos/grupo/exemplo-01"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["x-robots-tag"]).toContain("noindex");
    expect(await response?.text()).not.toContain("Exemplo fictício");
    await expect(page.getByRole("button", { name: "Tenho 18 anos ou mais" })).toBeVisible();
    await expect(page.locator('meta[name="rating"]')).toHaveAttribute("content", "adult");
  }
});

test("opens after the declaration, and closes on leaving", async ({ page }) => {
  await page.goto("/adultos/grupos");
  await page.getByRole("button", { name: "Tenho 18 anos ou mais" }).click();
  await expect(page).toHaveURL(/\/adultos\/grupos$/);
  await expect(page.getByRole("link", { name: /Exemplo fictício 01/ })).toBeVisible();
  await page.goto("/adultos/categoria/amadoras");
  await expect(page.getByText("Categoria fechada")).toBeVisible();
  await page.getByRole("button", { name: "Sair da área +18" }).click();
  await page.goto("/adultos/grupos");
  await expect(page.getByRole("button", { name: "Tenho 18 anos ou mais" })).toBeVisible();
});

test("general pages and the sitemap carry nothing from the section", async ({ request }) => {
  for (const path of ["/", "/grupos", "/canais", "/busca?q=exemplo", "/sitemap.xml"]) {
    expect(await (await request.get(path)).text()).not.toContain("Exemplo fictício");
  }
  expect(await (await request.get("/sitemap.xml")).text()).not.toContain("/adultos");
});

test("a severe report is accepted without entering and suspends the record", async ({ page }) => {
  await page.goto("/adultos/denunciar?ficha=exemplo-08");
  await page.getByLabel("Motivo").selectOption("minor");
  await page.getByRole("button", { name: "Enviar denúncia" }).click();
  await expect(page.getByRole("status")).toContainText("suspensa");
  const response = await page.goto("/adultos/canal/exemplo-08");
  expect(response?.status()).toBe(404);
});

test("filters and pages work without JavaScript", async ({ page }) => {
  await page.goto("/adultos");
  await page.getByRole("button", { name: "Tenho 18 anos ou mais" }).click();
  await page.getByRole("link", { name: "Página 2" }).click();
  await expect(page).toHaveURL(/\/adultos\?pagina=2$/);
  await page.getByRole("navigation", { name: "Categorias" }).getByText("Casais").click();
  await expect(page).toHaveURL(/\/adultos\?categoria=casais$/);
  await page.getByRole("link", { name: "Só canais" }).click();
  await expect(page).toHaveURL(/\/adultos\?tipo=canal&categoria=casais$/);
  await expect(page.getByText("3 registros", { exact: true })).toBeVisible();
  expect((await page.goto("/adultos?pagina=99"))?.status()).toBe(404);
});

test("a repeated report gets the same protocol", async ({ page }) => {
  const send = async () => {
    await page.goto("/adultos/denunciar?ficha=exemplo-03");
    await page.getByLabel("Motivo").selectOption("copyright");
    await page.getByRole("button", { name: "Enviar denúncia" }).click();
    return page.getByRole("status").innerText();
  };
  const first = await send();
  expect(first).not.toContain("suspensa");
  expect(await send()).toBe(first);
});
