import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";

afterEach(() => vi.unstubAllEnvs());

describe("indexing disabled (default)", () => {
  it("robots.txt disallows everything and exposes no sitemap", () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "false");
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });

  it("sitemap is empty", () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "false");
    expect(sitemap()).toEqual([]);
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

  it("sitemap lists only the home page with an absolute URL", () => {
    vi.stubEnv("SITE_INDEXING_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://megagrupos.example");
    expect(sitemap()).toEqual([{ url: "https://megagrupos.example/" }]);
  });
});
