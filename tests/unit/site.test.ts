import { describe, expect, it } from "vitest";
import { absoluteUrl, getSiteUrl, isIndexingEnabled } from "@/lib/site";

describe("isIndexingEnabled", () => {
  it("is disabled by default", () => {
    expect(isIndexingEnabled({})).toBe(false);
  });

  it("is enabled only by the exact value 'true'", () => {
    expect(isIndexingEnabled({ SITE_INDEXING_ENABLED: "true" })).toBe(true);
    for (const value of ["false", "TRUE", "1", "yes", ""]) {
      expect(isIndexingEnabled({ SITE_INDEXING_ENABLED: value })).toBe(false);
    }
  });

  it("does not depend on NODE_ENV", () => {
    expect(isIndexingEnabled({ NODE_ENV: "production" })).toBe(false);
  });
});

describe("getSiteUrl", () => {
  it("defaults to localhost", () => {
    expect(getSiteUrl({})).toBe("http://localhost:3000");
  });

  it("normalizes to an origin without trailing slash", () => {
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://megagrupos.example/" })).toBe(
      "https://megagrupos.example",
    );
  });

  it("rejects invalid URLs and unsupported protocols", () => {
    expect(() => getSiteUrl({ NEXT_PUBLIC_SITE_URL: "not a url" })).toThrow();
    expect(() => getSiteUrl({ NEXT_PUBLIC_SITE_URL: "ftp://megagrupos.example" })).toThrow();
  });

  it("requires https when indexing is enabled", () => {
    expect(() =>
      getSiteUrl({
        SITE_INDEXING_ENABLED: "true",
        NEXT_PUBLIC_SITE_URL: "http://megagrupos.example",
      }),
    ).toThrow(/https/);
  });
});

describe("absoluteUrl", () => {
  const env = { NEXT_PUBLIC_SITE_URL: "https://megagrupos.example" };

  it("builds absolute URLs", () => {
    expect(absoluteUrl("/", env)).toBe("https://megagrupos.example/");
    expect(absoluteUrl("/grupos", env)).toBe("https://megagrupos.example/grupos");
  });

  it("rejects paths without a leading slash", () => {
    expect(() => absoluteUrl("grupos", env)).toThrow();
  });
});
