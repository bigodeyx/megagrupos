import { describe, expect, it } from "vitest";
import { adultCatalogueErrors, REVIEW_CHECKS } from "@/lib/adult/records";
import { approvedEntries, parseSheet } from "@/lib/adult/review-sheet";

const draft = ["alfa_teste", "beta_teste"].map((name) => ({
  slug: name.replace("_", "-"),
  type: "group",
  title: name,
  description: "Entrada usada só neste teste.",
  category: "geral",
  telegramUsername: name,
  review: {
    date: "",
    by: "",
    source: "teste",
    ...Object.fromEntries(REVIEW_CHECKS.map((check) => [check, false])),
  },
}));
const row = (name: string, mark: string, by: string, date: string) =>
  ["1", "geral", "grupo", '"Nome; com separador"', `https://t.me/${name}`, mark, by, date].join(
    ";",
  );
const sheet = (...rows: string[]) => ["cabecalho;;;;;;;", ...rows].join("\r\n");

describe("import of reviewed communities", () => {
  it("takes only the rows marked sim, with every confirmation", () => {
    const { entries, problems } = approvedEntries(
      sheet(row("alfa_teste", "Sim", "ana", "05/01/2027"), row("beta_teste", "", "ana", "")),
      draft,
    );
    expect(problems).toEqual([]);
    expect(entries.map((e) => e.telegramUsername)).toEqual(["alfa_teste"]);
    expect(entries[0]!.review.date).toBe("2027-01-05");
    expect(adultCatalogueErrors({ communities: entries })).toEqual([]);
  });

  it.each([
    row("alfa_teste", "sim", "", "2027-01-05"),
    row("alfa_teste", "sim", "ana", "ontem"),
    row("fora_do_rascunho", "sim", "ana", "2027-01-05"),
  ])("refuses %s", (line) => {
    const { entries, problems } = approvedEntries(sheet(line), draft);
    expect(entries).toEqual([]);
    expect(problems).toHaveLength(1);
  });

  it("imports nothing from a sheet with no mark", () => {
    expect(approvedEntries(sheet(row("alfa_teste", "nao", "ana", "")), draft).entries).toEqual([]);
  });

  it("reads comma files and doubled quotes", () => {
    expect(parseSheet('a,"b ""c"", d"\n')).toEqual([["a", 'b "c", d']]);
  });
});
