import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import catalog from "../../data/catalog.json";
import { adultList } from "@/lib/adult/catalog";
import { isAdultSectionEnabled, isProductionRequest } from "@/lib/adult/config";
import { ADULT_CATEGORIES, ADULT_DEMO } from "@/lib/adult/demo";
import { verifier } from "@/lib/adult/gate";
import { clearReports, fileReport, isSuspended, MAX_DETAILS } from "@/lib/adult/reports";
import { extractSpecifiers, listSourceFiles } from "../support/import-graph.ts";

const local = { ADULT_SECTION_ENABLED: "true", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" };

describe("activation switches", () => {
  it("is off unless exactly true", () => {
    for (const value of [undefined, "", "1", "TRUE", "yes"]) {
      expect(isAdultSectionEnabled({ ...local, ADULT_SECTION_ENABLED: value })).toBe(false);
    }
    expect(isAdultSectionEnabled(local)).toBe(true);
  });

  it.each([
    ["the public site", { NEXT_PUBLIC_SITE_URL: "https://megagrupos.com" }],
    ["any public host", { NEXT_PUBLIC_SITE_URL: "https://outro.example.com" }],
    ["an indexed site", { SITE_INDEXING_ENABLED: "true" }],
    ["adult indexing", { ADULT_INDEXING_ENABLED: "true" }],
  ])("fails the build for %s", (_label, extra) => {
    expect(() => isAdultSectionEnabled({ ...local, ...extra })).toThrow();
  });

  it("answers nothing on the public domain", () => {
    for (const host of ["megagrupos.com", "WWW.MEGAGRUPOS.COM:443", "megagrupos.com."]) {
      expect(isProductionRequest(host)).toBe(true);
    }
    expect(isProductionRequest("localhost:3130")).toBe(false);
  });

  it("has no age check that could open it to the public", () => {
    expect(verifier.acceptableForProduction).toBe(false);
    expect(verifier.isVerified(undefined)).toBe(false);
  });
});

describe("demo data", () => {
  it("is declared fictitious, with no Telegram address", () => {
    for (const record of ADULT_DEMO) {
      expect(record.demo).toBe(true);
      expect(record.title).toMatch(/^Exemplo fictício/);
      expect(JSON.stringify(record)).not.toMatch(/t\.me|telegramUsername|https?:/);
    }
  });

  it("puts nothing in a closed category", () => {
    const closed = ADULT_CATEGORIES.filter((c) => c.closed).map((c) => c.slug);
    expect(closed).toEqual(["amadoras", "vendas"]);
    expect(ADULT_DEMO.filter((c) => closed.includes(c.category))).toEqual([]);
  });
});

describe("reports", () => {
  afterEach(clearReports);
  const known = (slug: string) => slug === "exemplo-01";
  const report = { slug: "exemplo-01", reason: "other", details: "", contact: "" };

  it("suspends at once for the severe reasons only", () => {
    expect(fileReport(report, known)).toMatchObject({ ok: true, report: { suspends: false } });
    expect(isSuspended("exemplo-01")).toBe(false);
    fileReport({ ...report, reason: "minor" }, known);
    expect(isSuspended("exemplo-01")).toBe(true);
    expect(adultList().map((c) => c.slug)).not.toContain("exemplo-01");
  });

  it.each([
    { slug: "nada" },
    { reason: "constructor" },
    { details: "x".repeat(MAX_DETAILS + 1) },
    { contact: "sem-arroba" },
  ])("refuses %o", (bad) => {
    expect(fileReport({ ...report, ...bad }, known).ok).toBe(false);
  });

  it("never refuses a severe report because the queue is full", () => {
    for (let i = 0; i < 200; i++) fileReport(report, known);
    expect(fileReport(report, known).ok).toBe(false);
    expect(fileReport({ ...report, reason: "intimate" }, known).ok).toBe(true);
  });
});

describe("separation from the general catalogue", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));

  it("shares no record with it", () => {
    const general = new Set(catalog.communities.map((c) => c.slug));
    expect(ADULT_DEMO.filter((c) => general.has(c.slug))).toEqual([]);
    expect(catalog.categories.map((c) => c.slug)).not.toContain("adultos");
  });

  it("general code imports only the activation switch", () => {
    const offenders = listSourceFiles(root)
      .map((file) => [relative(root, file).replaceAll("\\", "/"), file] as const)
      .filter(([name]) => name.startsWith("src/") && !/(^|\/)(adult|adultos)\//.test(name))
      .flatMap(([name, file]) =>
        extractSpecifiers(readFileSync(file, "utf8"))
          .filter((s) => /adult/.test(s) && !/adult\/config(\.ts)?$/.test(s))
          .map((s) => `${name} -> ${s}`),
      );
    expect(offenders).toEqual([]);
  });
});
