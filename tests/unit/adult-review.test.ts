import { describe, expect, it } from "vitest";
import { approvedEntries, situation, type BaseRecord } from "@/lib/adult/decisions";
import { adultCatalogueErrors, REVIEW_CHECKS, toRecords } from "@/lib/adult/records";
import { handleReview, type ReviewState } from "@/lib/adult/review-app";
import { parseSheet } from "@/lib/adult/review-sheet";
import { parseAddress, signals, spreadSecurity } from "@/lib/adult/triage";

const record = (id: string, change: Partial<BaseRecord> = {}): BaseRecord => ({
  id,
  original: {},
  slug: `entrada-${id}`,
  type: "group",
  title: `Teste ${id}`,
  description: "Entrada usada só neste teste.",
  category: "geral",
  telegramUsername: `teste_${id}`,
  link: "active",
  technical: [],
  security: [],
  alerts: [],
  ...change,
});

function setup() {
  const saved: string[] = [];
  const state: ReviewState = {
    base: [
      record("alfa", { title: "<b>Ágata</b>", alerts: ["confira a origem"] }),
      record("beta", { telegramUsername: undefined, inviteCode: "AbCdEf123456" }),
      record("gama", { security: ["anuncia material sem consentimento"] }),
      record("delta", { link: "inactive", category: "casais" }),
    ],
    decisions: {},
    token: "segredo",
    port: 3140,
    today: () => "2027-01-05",
    save: (d) => saved.push(JSON.stringify(d)),
  };
  const get = (url = "/", host = "127.0.0.1:3140") =>
    handleReview(state, { method: "GET", url, host, body: "" });
  const post = (fields: Record<string, string>, checks: readonly string[] = REVIEW_CHECKS) => {
    const body = new URLSearchParams({
      token: "segredo",
      id: "alfa",
      status: "approved",
      by: "ana",
      category: "geral",
      description: "Texto revisado.",
      ...fields,
    });
    for (const check of checks) body.append("check", check);
    return handleReview(state, {
      method: "POST",
      url: "/item",
      host: "127.0.0.1:3140",
      body: body.toString(),
    });
  };
  return { state, saved, get, post };
}

describe("local review screen", () => {
  it("lists what is pending, escaped, and searches and filters", () => {
    const { get } = setup();
    expect(get().body).toContain("0 revisadas · 2 pendentes");
    expect(get().body).not.toContain("<b>Ágata");
    expect(get("/?q=agata").body).toContain("1 encontradas");
    expect(get("/?sit=inactive").body).toContain("Teste delta");
    expect(get("/?sit=all&cat=casais").body).toContain("1 encontradas");
    expect(get("/?sit=quarantine").body).toContain("Teste gama");
  });

  it("shows one record with nothing ticked, and no way to approve a quarantined one", () => {
    const { get } = setup();
    expect(get("/item?id=alfa").body).not.toContain("checked");
    const held = get("/item?id=gama").body;
    expect(held).not.toContain('value="approved"');
    expect(held).not.toContain("https://t.me/");
  });

  it("answers only local names, and records only with its own token", () => {
    const { get, post, saved } = setup();
    expect(get("/", "evil.example:3140").status).toBe(403);
    expect(post({ token: "outro" }).status).toBe(403);
    expect(saved).toEqual([]);
  });

  it("refuses an incomplete or forbidden approval, even if the request is forged", () => {
    const { post, saved } = setup();
    expect(post({}, REVIEW_CHECKS.slice(1)).status).toBe(400);
    expect(post({ by: " " }).status).toBe(400);
    expect(post({ category: "vendas" }).status).toBe(400);
    expect(post({ id: "gama" }).status).toBe(400);
    expect(post({ id: "delta" }).status).toBe(400);
    expect(saved).toEqual([]);
  });

  it("saves each decision, moves on, and imports only the approvals", () => {
    const { state, saved, get, post } = setup();
    expect(post({}).headers.location).toContain("id=beta");
    expect(post({ id: "beta" }).status).toBe(303);
    expect(post({ id: "gama", status: "rejected" }, []).status).toBe(303);
    expect(saved).toHaveLength(3);
    expect(get().body).toContain("3 revisadas · 0 pendentes");
    const entries = approvedEntries(state.base, state.decisions);
    expect(adultCatalogueErrors({ communities: entries })).toEqual([]);
    expect(entries[0]).not.toHaveProperty("alerts");
    expect(entries[0]!.slug).toBe("comunidade-alfa");
    expect(toRecords({ communities: entries })[1]).toMatchObject({ inviteCode: "AbCdEf123456" });
    // A record that later enters quarantine leaves the import, whatever was decided before.
    state.base[0]!.security.push("x");
    expect(approvedEntries(state.base, state.decisions)).toHaveLength(1);
  });
});

describe("triage", () => {
  it("quarantines concrete indications and only flags lone words", () => {
    expect(signals("Novinhas do bairro").security).toHaveLength(1);
    expect(signals("Vídeos VAZADOS").security).toHaveLength(1);
    for (const text of ["Amadores VIP", "Menor preço, pague no pix", "Casais amadores"]) {
      expect(signals(text).security, text).toEqual([]);
      expect(signals(text).alerts.length, text).toBeGreaterThan(0);
    }
  });

  it.each([
    ["https://t.me/Nome_Teste", { telegramUsername: "nome_teste" }],
    ["t.me/nome_teste/12?x=1", { telegramUsername: "nome_teste" }],
    ["@nome_teste", { telegramUsername: "nome_teste" }],
    ["https://t.me/+AbCdEf123456", { inviteCode: "AbCdEf123456" }],
    ["https://telegram.me/joinchat/AbCdEf123456", { inviteCode: "AbCdEf123456" }],
    ["https://exemplo.com/nome", {}],
  ])("reads the address %s", (link, expected) => {
    expect(parseAddress(link)).toEqual(expected);
  });

  it("classes a record by the most serious thing about it", () => {
    expect(situation(record("a", { link: "unchecked" }))).toBe("technical");
    expect(situation(record("a", { duplicateOf: "b" }))).toBe("duplicate");
    expect(situation(record("a", { duplicateOf: "b", security: ["x"] }))).toBe("quarantine");
  });

  it("reads the exported file with quoted separators", () => {
    expect(parseSheet('a,"b ""c"", d"\n')).toEqual([["a", 'b "c", d']]);
  });
});

describe("one address under two names", () => {
  it("is held in both, in either order", () => {
    const records = [
      record("a", { telegramUsername: "mesmo_grupo" }),
      record("b", { telegramUsername: "mesmo_grupo", security: ["x"] }),
      record("c"),
    ];
    spreadSecurity(records);
    expect(records.map(situation)).toEqual(["quarantine", "quarantine", "eligible"]);
  });
});
