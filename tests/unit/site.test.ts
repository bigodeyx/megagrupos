import { excerpt } from "@/lib/seo";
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

describe("indexing guard for non-public hosts", () => {
  const enable = (url: string) => ({ SITE_INDEXING_ENABLED: "true", NEXT_PUBLIC_SITE_URL: url });

  it.each([
    "https://localhost",
    "https://app.localhost",
    "https://127.0.0.1",
    "https://[::1]",
    "https://intranet",
    "https://staging.megagrupos.example",
    "https://dev.megagrupos.example",
    "https://megagrupos-staging.example",
    "https://pr-12.preview.megagrupos.example",
    "https://qa.megagrupos.example",
  ])("refuses to enable indexing on %s", (url) => {
    expect(() => getSiteUrl(enable(url))).toThrow(/non-public host/);
  });

  it.each(["https://megagrupos.example", "https://www.megagrupos.example"])(
    "allows indexing on the public host %s",
    (url) => {
      expect(getSiteUrl(enable(url))).toBe(url);
    },
  );

  it("does not restrict hosts while indexing is disabled", () => {
    expect(getSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://staging.megagrupos.example" })).toBe(
      "https://staging.megagrupos.example",
    );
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

describe("excerpt", () => {
  it("cuts at the end of a sentence, or else of a word", () => {
    expect(excerpt("Curto.")).toBe("Curto.");
    const sentences = `${"a ".repeat(50)}fim. ${"b ".repeat(60)}`;
    expect(excerpt(sentences).endsWith("fim.")).toBe(true);
    const words = excerpt("palavra ".repeat(40));
    expect(words.length).toBeLessThanOrEqual(160);
    expect(words.endsWith("palavra...")).toBe(true);
  });
});
