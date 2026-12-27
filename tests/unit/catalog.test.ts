import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importRows, parseCsv } from "../../scripts/catalog-import.ts";
import { isReservedSlug } from "../../src/domain/slug.ts";
import { TELEGRAM_USERNAME_PATTERN } from "../../src/db/schema/catalog-values.ts";
import { SLUG_PATTERN } from "../../src/db/reserved-slugs.ts";
import { createStaticRepository, loadCatalog, PAGE_SIZE, paginate } from "@/lib/catalog";
import { catalogErrors, SLUG_REGEX, USERNAME_REGEX } from "@/lib/catalog/validate";
import { BLOCKED_HASHES, isBlockedUsername, usernameHash } from "@/lib/catalog/blocked";
import type { CatalogData } from "@/lib/catalog/types";
import { serializeJsonLd } from "@/lib/seo";
import published from "../../data/catalog.json";
import fixture from "../fixtures/catalog.synthetic.json";

const synthetic = fixture as CatalogData;
const clone = () => structuredClone(synthetic);

describe("the published catalogue", () => {
  const data = published as unknown as CatalogData;

  it("is valid and holds no test entry or reserved slug", () => {
    expect(catalogErrors(data)).toEqual([]);
    expect(data.communities.filter((c) => c.synthetic)).toEqual([]);
    for (const item of [...data.categories, ...data.communities]) {
      expect(isReservedSlug(item.slug), item.slug).toBe(false);
    }
  });
});

describe("validation", () => {
  it("uses the formats of the database", () => {
    expect(SLUG_REGEX.source).toBe(SLUG_PATTERN);
    expect(USERNAME_REGEX.source).toBe(TELEGRAM_USERNAME_PATTERN);
  });

  it.each([
    [
      "a repeated username",
      (d: CatalogData) => d.communities.push({ ...d.communities[0]!, slug: "outro" }),
    ],
    [
      "a repeated slug",
      (d: CatalogData) =>
        d.communities.push({ ...d.communities[0]!, telegramUsername: "outro_nome" }),
    ],
    ["an unknown category", (d: CatalogData) => (d.communities[0]!.categories = ["nao-existe"])],
    [
      "an unknown field",
      (d: CatalogData) => Object.assign(d.communities[0]!, { ageRating: "adult" }),
    ],
    [
      "a link instead of a username",
      (d: CatalogData) => (d.communities[0]!.telegramUsername = "https://t.me/x"),
    ],
    ["an empty description", (d: CatalogData) => (d.communities[0]!.description = "")],
  ])("refuses %s", (_label, damage) => {
    const data = clone();
    damage(data);
    expect(catalogErrors(data)).not.toEqual([]);
  });

  it("never lets test data reach the production domain", () => {
    const env = {
      CATALOG_FILE: "tests/fixtures/catalog.synthetic.json",
      NEXT_PUBLIC_SITE_URL: "https://megagrupos.com",
    };
    expect(() => loadCatalog(env)).toThrow(/production/);
    expect(loadCatalog({ ...env, NEXT_PUBLIC_SITE_URL: "http://localhost:3000" })).toBeTruthy();
  });
});

describe("queries", () => {
  const catalog = createStaticRepository(synthetic);

  it("paginates without repeating or losing an entry", async () => {
    const all = await catalog.list({ type: "group" });
    const pages = [1, 2].map((page) => paginate(all, page));
    expect(pages[0]!.items).toHaveLength(PAGE_SIZE);
    expect(pages[1]!.totalPages).toBe(2);
    expect(new Set(pages.flatMap((p) => p.items.map((c) => c.slug))).size).toBe(all.length);
  });

  it("searches without accents or case, with every term", async () => {
    expect((await catalog.search("PROGRAMACAO jupiter")).map((c) => c.slug)).toEqual([
      "grupo-sintetico-01",
    ]);
    expect(await catalog.search("programacao marte")).toEqual([]);
    expect(await catalog.search("   ")).toEqual([]);
  });

  it("stays fast with ten thousand entries", async () => {
    const many = Array.from({ length: 10_000 }, (_, i) => ({
      ...synthetic.communities[1]!,
      slug: `item-${i}`,
      telegramUsername: `item_${i}`,
    }));
    const data = { categories: synthetic.categories, communities: many };
    expect(catalogErrors(data)).toEqual([]);
    const big = createStaticRepository(data);
    const startedAt = performance.now();
    expect(await big.search("item_9999")).toHaveLength(1);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});

describe("production build", () => {
  // The host cannot run Turbopack or load an extensionless import of the config (see ci.yml).
  it("uses webpack, and everything next.config.ts loads has an explicit extension", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.scripts.build).toBe("next build --webpack");
    for (const file of ["next.config.ts", "src/lib/site.ts", "src/lib/security-headers.ts"]) {
      for (const [, specifier] of readFileSync(file, "utf8").matchAll(/from "(\.[^"]+)"/g)) {
        expect(specifier, file).toMatch(/\.ts$/);
      }
    }
  });
});

describe("JSON-LD", () => {
  it("cannot close its script element", () => {
    expect(serializeJsonLd({ name: "</script><script>" })).not.toContain("<");
  });
});

describe("spreadsheet import", () => {
  const base: CatalogData = { categories: synthetic.categories, communities: [] };
  const header = "link;tipo;titulo;categorias;descricao\n";

  it("reads quoted fields", () => {
    expect(parseCsv('a;b\n"x;y";"diz ""oi"""\r\n')).toEqual([
      ["a", "b"],
      ["x;y", 'diz "oi"'],
    ]);
  });

  it("builds slug, username and categories", () => {
    const result = importRows(
      base,
      `${header}https://t.me/Exemplo_Um;grupo;Título Legal;Notícias|tecnologia;Descrição.\n@exemplo_dois;canal;Título Legal;tecnologia;Outra.\n`,
      "2026-12-25",
    );
    expect(result.errors).toEqual([]);
    expect(
      result.catalog.communities.map((c) => [c.slug, c.telegramUsername, c.categories]),
    ).toEqual([
      ["titulo-legal", "exemplo_um", ["noticias", "tecnologia"]],
      ["titulo-legal-2", "exemplo_dois", ["tecnologia"]],
    ]);
  });

  it("imports nothing when a row is wrong", () => {
    const result = importRows(
      base,
      `${header}t.me/exemplo_um;grupo;Um;tecnologia;Ok.\nt.me/+convite;grupo;Dois;tecnologia;Privado.\n`,
      "2026-12-25",
    );
    expect(result.added).toBe(0);
    expect(result.catalog.communities).toEqual([]);
    expect(result.errors.join()).toMatch(/line 3/);
  });

  it("the example file has the expected columns", () => {
    const example = readFileSync("data/catalog.exemplo.csv", "utf8");
    expect(importRows(base, example, "2026-12-25").errors).toEqual([]);
  });
});

describe("blocked addresses", () => {
  const entry = published.communities[0]!;

  it("refuses a catalogue that lists one, without naming it in the repository", () => {
    const blocked = new Set([usernameHash(entry.telegramUsername.toUpperCase())]);
    expect(catalogErrors(published, blocked)).toEqual([`community ${entry.slug}: blocked address`]);
  });

  it("holds three hashes, and none is in the published catalogue", () => {
    expect(BLOCKED_HASHES.size).toBe(3);
    for (const hash of BLOCKED_HASHES) expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(published.communities.filter((c) => isBlockedUsername(c.telegramUsername))).toEqual([]);
  });
});
