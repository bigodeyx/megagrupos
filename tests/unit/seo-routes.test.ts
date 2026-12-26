import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";

afterEach(() => vi.unstubAllEnvs());

describe("indexing disabled (default)", () => {
  it("robots.txt disallows everything and exposes no sitemap", () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "false");
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });

  it("sitemap is empty", async () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "false");
    expect(await sitemap()).toEqual([]);
  });
});

describe("indexing enabled", () => {
  it("robots.txt allows crawling and points to the absolute sitemap", () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://megagrupos.example");
    expect(robots()).toEqual({
      rules: { userAgent: "*", allow: "/" },
      sitemap: "https://megagrupos.example/sitemap.xml",
    });
  });

  it("sitemap of an empty catalogue lists only pages with content, absolute", async () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://megagrupos.example");
    vi.stubEnv("CATALOG_FILE", "tests/fixtures/catalog.empty.json");
    const paths = (await sitemap()).map((entry) =>
      entry.url.replace("https://megagrupos.example", ""),
    );
    expect(paths).toEqual([
      "/",
      "/categorias",
      "/sobre",
      "/contato",
      "/adicionar",
      "/termos",
      "/politica-de-privacidade",
    ]);
  });
});
