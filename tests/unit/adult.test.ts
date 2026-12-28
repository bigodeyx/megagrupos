import { isAdultOpen, launchBlockers } from "@/lib/adult/launch";
import * as blocked from "@/lib/catalog/blocked";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import catalog from "../../data/catalog.json";
import {
  acceptableForProduction,
  ageProvider,
  isAgeTokenValid,
  issueAgeToken,
} from "@/lib/adult/age";
import { clientAddress, trustedSource } from "@/lib/adult/client-address";
import { adultHref, adultList, adultQuery } from "@/lib/adult/catalog";
import { isAdultSectionEnabled, isProductionRequest } from "@/lib/adult/config";
import { ADULT_CATEGORIES, ADULT_DEMO } from "@/lib/adult/demo";
import { MAX_DETAILS, MAX_OTHER_REPORTS, MAX_SUSPENSIONS } from "@/lib/adult/reports";
import { createMemoryStore } from "@/lib/adult/store-memory";
import { adultCatalogueErrors, REVIEW_CHECKS, toRecords } from "@/lib/adult/records";
import { assertSafeDatabaseUrl } from "@/lib/adult/store-pg";
import adultCatalogue from "../../data/adult-catalog.json";
import { extractSpecifiers, listSourceFiles } from "../support/import-graph.ts";

const local = { ADULT_SECTION_ENABLED: "true", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" };

describe("activation switches", () => {
  it("is off unless exactly true", () => {
    for (const value of [undefined, "", "1", "TRUE", "yes"]) {
      expect(isAdultSectionEnabled({ ...local, ADULT_SECTION_ENABLED: value })).toBe(false);
    }
    expect(isAdultSectionEnabled(local)).toBe(true);
  });

  it("fails the build for adult indexing", () => {
    expect(() => isAdultSectionEnabled({ ...local, ADULT_INDEXING_ENABLED: "true" })).toThrow();
  });

  it("recognizes the public domain", () => {
    for (const host of ["megagrupos.com", "WWW.MEGAGRUPOS.COM:443", "megagrupos.com."]) {
      expect(isProductionRequest(host)).toBe(true);
    }
    expect(isProductionRequest("localhost:3130")).toBe(false);
  });
});

describe("age assurance", () => {
  const provider = ageProvider("declaration");

  it("has no method that could open the section to the public", () => {
    expect(acceptableForProduction(provider)).toBe(false);
    expect(() => ageProvider("outro")).toThrow();
    expect(() => ageProvider("constructor")).toThrow();
  });

  it("accepts only its own signed and unexpired token", async () => {
    expect(await provider.verify!({ declared: "18" })).toBe(true);
    expect(await provider.verify!({})).toBe(false);
    const token = issueAgeToken(provider, 0);
    expect(isAgeTokenValid(token, provider, 1000)).toBe(true);
    expect(isAgeTokenValid(token, provider, (provider.ttlSeconds + 1) * 1000)).toBe(false);
    expect(isAgeTokenValid(token.replace(/\.\d+\./, ".9999999999."), provider, 1000)).toBe(false);
    expect(isAgeTokenValid(token, { ...provider, id: "outro" }, 1000)).toBe(false);
    for (const forged of [undefined, "", "self-declared", "a.b", `${token}.x`]) {
      expect(isAgeTokenValid(forged, provider, 1000)).toBe(false);
    }
  });
});

describe("visitor address", () => {
  const headers = (value: string | null) => (name: string) =>
    name === "x-forwarded-for" ? value : null;
  const source = { header: "x-forwarded-for", proxies: 1 };

  it("reads nothing until a source is configured", () => {
    expect(trustedSource("")).toBeNull();
    expect(clientAddress(headers("203.0.113.7"), null)).toBeNull();
    expect(() => trustedSource("x-forwarded-for")).toThrow();
    expect(() => trustedSource("x-forwarded-for:0")).toThrow();
  });

  it("ignores what the visitor wrote to the left of the trusted proxies", () => {
    expect(clientAddress(headers("1.2.3.4, 203.0.113.7"), source)).toBe("203.0.113.7");
    const two = { ...source, proxies: 2 };
    expect(clientAddress(headers("9.9.9.9, 203.0.113.7, 10.0.0.1"), two)).toBe("203.0.113.7");
  });

  it.each([null, "", "unknown", "203.0.113.7, lixo"])("refuses %o", (value) => {
    expect(clientAddress(headers(value), source)).toBeNull();
  });

  it("counts an IPv6 /64 as one address", () => {
    const one = clientAddress(headers("2001:db8:1:2::1"), source);
    expect(one).toBe("2001:db8:1:2::/64");
    expect(clientAddress(headers("2001:0DB8:0001:0002:ffff::9"), source)).toBe(one);
    expect(clientAddress(headers("::ffff:203.0.113.7"), source)).toBe("203.0.113.7");
  });
});

describe("demo data", () => {
  it("is declared fictitious, with no Telegram address", () => {
    for (const record of ADULT_DEMO) {
      expect(record.demo).toBe(true);
      expect(record.title).toMatch(/^Exemplo fictício/);
      expect(JSON.stringify(record)).not.toMatch(/t\.me|telegramUsername|https?:/);
    }
    expect(new Set(ADULT_DEMO.map((c) => c.slug)).size).toBe(ADULT_DEMO.length);
  });

  it("puts nothing in a closed category", () => {
    const closed = ADULT_CATEGORIES.filter((c) => c.closed).map((c) => c.slug);
    expect(closed).toEqual(["amadoras", "vendas"]);
    expect(ADULT_DEMO.filter((c) => closed.includes(c.category))).toEqual([]);
  });
});

describe("filters and pages", () => {
  it("ignores unknown values in the address", () => {
    expect(adultQuery({ tipo: "x", categoria: "vendas", pagina: "0", q: ["a", "b"] })).toEqual({
      q: "",
      page: 1,
    });
    expect(adultQuery({ tipo: "canal", categoria: "lgbt", pagina: "2", q: " a " })).toEqual({
      type: "channel",
      category: "lgbt",
      q: "a",
      page: 2,
    });
  });

  it("writes only what differs from the plain list", () => {
    expect(adultHref("/adultos", { q: "", page: 1 })).toBe("/adultos");
    expect(adultHref("/adultos", { type: "group", q: "a b", page: 3 })).toBe(
      "/adultos?q=a+b&tipo=grupo&pagina=3",
    );
  });

  it("combines type, category and text", async () => {
    const result = await adultList({ type: "channel", category: "casais", q: "FICTICIO" });
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((c) => c.type === "channel" && c.category === "casais")).toBe(true);
    expect(await adultList({ category: "vendas" })).toEqual([]);
  });
});

describe("reports", () => {
  const known = (slug: string) => ADULT_DEMO.some((c) => c.slug === slug);
  const report = { slug: "exemplo-01", reason: "other", details: "", contact: "", reporter: "a" };
  const code = (n: number) => `exemplo-${String(n).padStart(2, "0")}`;

  async function file(store: ReturnType<typeof createMemoryStore>, change = {}) {
    const result = await store.file({ ...report, ...change });
    if (!result.ok) throw new Error(result.error);
    return result.report;
  }

  it("suspends at once for the potentially illegal reasons only", async () => {
    const store = createMemoryStore(known);
    for (const reason of ["other", "copyright", "rating"]) await file(store, { reason });
    expect(await store.hidden()).toEqual(new Set());
    for (const [n, reason] of ["minor", "intimate", "exploitation", "illegal"].entries()) {
      await file(store, { slug: code(n + 2), reason, reporter: reason });
    }
    expect([...(await store.hidden())].sort()).toEqual([2, 3, 4, 5].map(code));
  });

  it("orders the queue by gravity, then age", async () => {
    let clock = 0;
    const store = createMemoryStore(known, () => ++clock);
    for (const [n, reason] of ["other", "illegal", "minor", "intimate"].entries()) {
      await file(store, { slug: code(n + 1), reason });
    }
    expect((await store.queue()).map((r) => r.reason)).toEqual([
      "minor",
      "intimate",
      "illegal",
      "other",
    ]);
  });

  it.each([
    { slug: "nada" },
    { reason: "constructor" },
    { details: "x".repeat(MAX_DETAILS + 1) },
    { contact: "sem-arroba" },
  ])("refuses %o", async (bad) => {
    expect((await createMemoryStore(known).file({ ...report, ...bad })).ok).toBe(false);
  });

  it("answers a repeated report with the first one", async () => {
    const store = createMemoryStore(known);
    const first = await file(store);
    expect((await file(store)).protocol).toBe(first.protocol);
    expect(await store.queue()).toHaveLength(1);
  });

  it("limits and merges nothing without a trusted address", async () => {
    const store = createMemoryStore(known);
    for (let n = 1; n <= MAX_SUSPENSIONS + 1; n++) {
      expect(await file(store, { slug: code(n), reason: "illegal", reporter: null })).toMatchObject(
        {
          suspends: true,
        },
      );
    }
    const again = await file(store, { slug: code(1), reason: "illegal", reporter: null });
    expect(await store.queue()).toContainEqual(again);
    expect(await store.queue()).toHaveLength(MAX_SUSPENSIONS + 2);
  });

  it("limits how much one address can take down, except for reports of a minor", async () => {
    const store = createMemoryStore(known);
    for (let n = 1; n <= MAX_SUSPENSIONS; n++) {
      await file(store, { slug: code(n), reason: "illegal" });
    }
    const over = await file(store, { slug: code(20), reason: "intimate" });
    expect(over).toMatchObject({ suspends: false, flag: "limit", priority: 2 });
    expect(await store.queue()).toContainEqual(over);
    expect(await file(store, { slug: code(21), reason: "minor" })).toMatchObject({
      suspends: true,
    });
  });

  it("limits the other reasons per day, not the severe ones", async () => {
    let clock = 0;
    const store = createMemoryStore(known, () => clock);
    for (let n = 1; n <= MAX_OTHER_REPORTS; n++) await file(store, { slug: code(n) });
    expect((await store.file({ ...report, slug: code(20) })).ok).toBe(false);
    expect((await store.file({ ...report, slug: code(20), reason: "illegal" })).ok).toBe(true);
    clock = 25 * 60 * 60 * 1000;
    expect((await store.file({ ...report, slug: code(21) })).ok).toBe(true);
  });

  it("restores a severe record only with two different moderators", async () => {
    const store = createMemoryStore(known);
    const { protocol } = await file(store, { reason: "minor" });
    expect(await store.decide(protocol, "restore", "ana")).toMatchObject({ awaitingSecond: true });
    expect((await store.decide(protocol, "restore", "ANA")).ok).toBe(false);
    expect((await store.hidden()).has("exemplo-01")).toBe(true);
    expect(await store.decide(protocol, "restore", "bia")).toMatchObject({ status: "dismissed" });
    expect((await store.hidden()).size).toBe(0);
    expect((await store.decide(protocol, "uphold", "bia")).ok).toBe(false);
    expect((await store.history(protocol)).map((h) => h.action)).toEqual([
      "propose_restore",
      "restore",
    ]);
  });

  it("keeps an upheld report hidden", async () => {
    const store = createMemoryStore(known);
    const { protocol } = await file(store, { reason: "other" });
    await store.decide(protocol, "uphold", "ana");
    expect((await store.hidden()).has("exemplo-01")).toBe(true);
  });

  it("reaches a remote database only over a verified connection", () => {
    expect(() => assertSafeDatabaseUrl("postgres://u:p@localhost:5432/x")).not.toThrow();
    expect(() =>
      assertSafeDatabaseUrl("postgres://u:p@db.example.com/x?sslmode=require"),
    ).not.toThrow();
    for (const url of [
      "postgres://u:p@db.example.com/x",
      "postgres://u:p@db.example.com/x?sslmode=disable",
      "postgres://u:p@db.example.com/x?sslmode=no-verify",
    ]) {
      expect(() => assertSafeDatabaseUrl(url)).toThrow();
    }
  });
});

describe("real adult entries", () => {
  const review = {
    date: "2027-01-05",
    by: "ana",
    source: "envio do responsável",
    ...Object.fromEntries(REVIEW_CHECKS.map((check) => [check, true])),
  };
  const entry = {
    slug: "comunidade-teste",
    type: "group",
    title: "Comunidade de teste",
    description: "Entrada usada só neste teste.",
    category: "geral",
    telegramUsername: "comunidade_teste",
    review,
  };
  const errors = (change: object) =>
    adultCatalogueErrors({ communities: [{ ...entry, ...change }] });

  it("accepts an entry with its complete review, and keeps the review out of the page data", () => {
    expect(errors({})).toEqual([]);
    const [record] = toRecords({ communities: [entry] });
    expect(record).toMatchObject({ demo: false, telegramUsername: "comunidade_teste" });
    expect(record).not.toHaveProperty("review");
  });

  it.each([...REVIEW_CHECKS])("refuses an entry whose review did not confirm %s", (check) => {
    expect(errors({ review: { ...review, [check]: false } })).not.toEqual([]);
  });

  it.each([
    { review: undefined },
    { review: { ...review, source: " " } },
    { category: "vendas" },
    { category: "amadoras" },
    { telegramUsername: "x" },
    { extra: 1 },
  ])("refuses %o", (change) => {
    expect(errors(change)).not.toEqual([]);
  });

  it("publishes nothing yet, and shares no address with the general catalogue", () => {
    expect(adultCatalogueErrors(adultCatalogue)).toEqual([]);
    expect(adultCatalogue.communities).toEqual([]);
    const general = new Set(catalog.communities.map((c) => c.telegramUsername));
    const adult = adultCatalogue.communities as { telegramUsername: string }[];
    expect(adult.filter((c) => general.has(c.telegramUsername))).toEqual([]);
  });
});

describe("separation from the general catalogue", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const sources = listSourceFiles(root)
    .map((file) => [relative(root, file).replaceAll("\\", "/"), file] as const)
    .filter(([name]) => name.startsWith("src/"));
  const isAdultFile = (name: string) => /(^|\/)(adult|adultos)\//.test(name);

  it("shares no record with it", () => {
    const general = new Set(catalog.communities.map((c) => c.slug));
    expect(ADULT_DEMO.filter((c) => general.has(c.slug))).toEqual([]);
    expect(catalog.categories.map((c) => c.slug)).not.toContain("adultos");
    expect(catalog.communities.filter((c) => /^ficticio_adulto/.test(c.telegramUsername))).toEqual(
      [],
    );
  });

  it("general code imports only the activation switch", () => {
    const offenders = sources
      .filter(([name]) => !isAdultFile(name))
      .flatMap(([name, file]) =>
        extractSpecifiers(readFileSync(file, "utf8"))
          .filter((s) => /adult/.test(s) && !/adult\/config(\.ts)?$/.test(s))
          .map((s) => `${name} -> ${s}`),
      );
    expect(offenders).toEqual([]);
  });

  it("adult code never reads the general catalogue", () => {
    const offenders = sources
      .filter(([name]) => isAdultFile(name))
      .flatMap(([name, file]) =>
        extractSpecifiers(readFileSync(file, "utf8"))
          .filter(
            (s) =>
              /(data\/catalog\.json|lib\/catalog(?!\/(types|blocked))|src\/db\/|services\/)/.test(
                s,
              ) && !/adult/.test(s),
          )
          .map((s) => `${name} -> ${s}`),
      );
    expect(offenders).toEqual([]);
  });
});

describe("blocked addresses", () => {
  it("applies the general block list to adult entries", () => {
    const spy = vi.spyOn(blocked.BLOCKED_HASHES as Set<string>, "has").mockReturnValue(true);
    const list = { communities: [{ telegramUsername: "qualquer_um" }] };
    expect(adultCatalogueErrors(list).join()).toContain("blocked telegramUsername");
    spy.mockRestore();
  });
});

describe("conditions to open to the public", () => {
  const ready = {
    ADULT_SECTION_ENABLED: "true",
    NEXT_PUBLIC_SITE_URL: "https://megagrupos.com",
    ADULT_AGE_PROVIDER: "didit",
    ADULT_DIDIT_API_KEY: "sk_live_x",
    ADULT_DIDIT_WORKFLOW_ID: "fluxo",
    ADULT_GATE_SECRET: "s".repeat(32),
    ADULT_DATABASE_URL: "postgres://u:p@db.example.com/x?sslmode=verify-full",
    ADULT_ALERT_BOT_TOKEN: "t",
    ADULT_ALERT_CHAT_ID: "1",
  };
  const open = (env: Record<string, string | undefined>, demo = false) => {
    // The provider reads the key from the process, as it does in the server.
    vi.stubEnv("ADULT_DIDIT_API_KEY", env.ADULT_DIDIT_API_KEY ?? "");
    const result = isAdultOpen("megagrupos.com", env, demo);
    vi.unstubAllEnvs();
    return result;
  };

  it("opens only with all of them", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(open(ready)).toBe(true);
  });

  it.each([
    { ADULT_SECTION_ENABLED: undefined },
    { ADULT_AGE_PROVIDER: undefined },
    { ADULT_AGE_PROVIDER: "declaration" },
    { ADULT_AGE_PROVIDER: "outro" },
    { ADULT_DIDIT_API_KEY: "sk_test_x" },
    { ADULT_DIDIT_WORKFLOW_ID: undefined },
    { ADULT_GATE_SECRET: "curto" },
    { ADULT_DATABASE_URL: undefined },
    { ADULT_DATABASE_URL: "postgres://u:p@db.example.com/x" },
    { ADULT_ALERT_BOT_TOKEN: undefined },
    { ADULT_ALERT_CHAT_ID: undefined },
  ])("stays closed with %o", (change) => {
    expect(open({ ...ready, ...change })).toBe(false);
  });

  it("never shows fictitious records to the public", () => {
    expect(open(ready, true)).toBe(false);
    expect(launchBlockers({}, true)).toContain("at least one individually reviewed community");
  });

  it("judges a request for the public domain as public, whatever the variables say", () => {
    const local = { ADULT_SECTION_ENABLED: "true", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" };
    expect(isAdultOpen("localhost:3000", local, true)).toBe(true);
    expect(isAdultOpen("megagrupos.com", local, true)).toBe(false);
  });
});
