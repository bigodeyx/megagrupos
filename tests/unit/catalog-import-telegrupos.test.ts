import { describe, expect, it } from "vitest";
import { importExport, readRows, type Curation } from "../../scripts/import/telegrupos.ts";
import { screen } from "../../scripts/import/screening.ts";
import { parsePreview, type Preview } from "../../scripts/import/telegram-preview.ts";
import type { CatalogData } from "@/lib/catalog/types";
import published from "../../data/catalog.json";

// Every community here is invented for the test and never published.
const empty = (): CatalogData => ({
  categories: structuredClone(published.categories),
  communities: [],
});
const HEADER = "nome;link;status;categoria;tipo;descricao;adulto";
const row = (name: string, user: string, extra: Partial<Record<string, string>> = {}) =>
  [
    name,
    `https://t.me/${user}`,
    extra.status ?? "approved",
    extra.categoria ?? "tecnologia",
    extra.tipo ?? "canal",
    extra.descricao ?? "Texto da origem.",
    extra.adulto ?? "false",
  ].join(";");
const written =
  "Canal de teste sobre tecnologia, com um texto próprio longo o bastante para que a página desta comunidade possa ser indexada.";

function run(
  lines: string[],
  options: {
    catalog?: CatalogData;
    imported?: string[];
    curation?: Record<string, Curation>;
    prune?: boolean;
    suspended?: string[];
    preview?: (username: string) => Promise<Preview>;
    today?: string;
  } = {},
) {
  return importExport({
    catalog: empty(),
    imported: [],
    curation: {},
    today: "2026-12-25",
    ...options,
    rows: readRows([HEADER, ...lines].join("\n")),
  });
}

describe("bulk import", () => {
  it("is idempotent and keeps address and date of what already exists", async () => {
    const first = await run([row("Canal Alfa", "canal_alfa")]);
    const second = await run([row("Canal Alfa", "canal_alfa")], { ...first, today: "2027-01-10" });
    expect(second.report.unchanged).toEqual(["canal_alfa"]);
    expect(second.catalog).toEqual(first.catalog);
    const renamed = await run([row("Canal Beta", "canal_alfa")], {
      ...first,
      today: "2027-01-10",
    });
    expect(renamed.catalog.communities).toHaveLength(1);
    expect(renamed.catalog.communities[0]).toMatchObject({
      slug: first.catalog.communities[0]!.slug,
      title: "Canal Beta",
      publishedAt: "2026-12-25",
      updatedAt: "2027-01-10",
    });
  });

  it("refuses duplicates, unapproved, private, adult and illegal entries", async () => {
    const { report, catalog } = await run([
      row("Canal Alfa", "canal_alfa"),
      row("Repetido", "CANAL_ALFA"),
      row("Pendente", "canal_pendente", { status: "pending" }),
      "Convite;https://t.me/+AbCdEf12345;approved;jogos;grupo;x;false",
      row("Marcado", "canal_marcado", { adulto: "true" }),
      row("Grupo +18", "canal_dezoito"),
      row("Da categoria", "canal_categoria", { categoria: "adulto-casais" }),
      row("Conteúdo vazado", "canal_vazou"),
      row("Lista IPTV", "canal_lista"),
    ]);
    expect(catalog.communities.map((c) => c.telegramUsername)).toEqual(["canal_alfa"]);
    expect(report.rejected).toHaveLength(8);
  });

  it("holds doubtful entries until the owner approves them", async () => {
    const lines = [row("Palpites de apostas", "canal_palpites", { categoria: "esportes" })];
    expect((await run(lines)).report.review).toHaveLength(1);
    const approved = await run(lines, { curation: { canal_palpites: { approve: true } } });
    expect(approved.report.added).toEqual(["canal_palpites"]);
    const blocked = await run([row("Porno", "canal_bloqueado")], {
      curation: { canal_bloqueado: { approve: true } },
    });
    expect(blocked.catalog.communities).toEqual([]);
  });

  it("indexes only pages with their own text, and never copies the source text", async () => {
    const lines = [
      row("Canal Alfa", "canal_alfa", { descricao: "Fale com alguem@exemplo.com agora." }),
      row("Canal Gama", "canal_gama", { descricao: written }),
    ];
    const plain = await run(lines, { curation: { canal_gama: { description: written } } });
    for (const community of plain.catalog.communities) {
      expect(community.indexPolicy).toBe("noindex");
      expect(community.description).not.toContain("@exemplo.com");
    }
    expect(plain.report.needsDescription).toHaveLength(2);
    const curated = await run(lines, { curation: { canal_alfa: { description: written } } });
    const alfa = curated.catalog.communities.find((c) => c.telegramUsername === "canal_alfa");
    expect(alfa).toMatchObject({ description: written });
    expect(alfa).not.toHaveProperty("indexPolicy");
  });

  it("uses the live page to drop dead links and to know groups from channels", async () => {
    const answers: Record<string, Preview> = {
      canal_vivo: { status: "community", type: "group", title: "Vivo", description: "" },
      canal_morto: { status: "missing" },
      canal_trocado: { status: "community", type: "channel", title: "XXX", description: "" },
    };
    const { catalog, report } = await run(
      [row("Vivo", "canal_vivo"), row("Morto", "canal_morto"), row("Antigo", "canal_trocado")],
      { preview: async (username) => answers[username]! },
    );
    expect(catalog.communities.map((c) => c.type)).toEqual(["group"]);
    expect(report.rejected).toHaveLength(2);
  });

  it("removes imported entries that left the export only when asked to", async () => {
    const first = await run([row("Canal Alfa", "canal_alfa"), row("Canal Gama", "canal_gama")]);
    const lines = [row("Canal Alfa", "canal_alfa")];
    expect((await run(lines, first)).report.absent).toEqual(["canal_gama"]);
    const pruned = await run(lines, { ...first, prune: true });
    expect(pruned.report.removed).toEqual(["canal_gama"]);
    expect(pruned.imported).toEqual(["canal_alfa"]);
  });

  it("refuses files with personal data and accepts JSON", () => {
    expect(() => readRows("nome;link;status;categoria;email\n")).toThrow(/email/);
    expect(() =>
      readRows('[{"nome":"a","link":"b","status":"c","categoria":"d","user_id":1}]'),
    ).toThrow(/user_id/);
    expect(readRows('[{"nome":"a","link":"b","status":"c","categoria":null}]')).toHaveLength(1);
  });

  it("does not take innocent words for adult ones", () => {
    for (const title of ["Sextou com ofertas", "Hotel barato", "Privacidade digital", "Turma 18"]) {
      expect(screen("canal_teste", title).blocked).toEqual([]);
    }
  });

  it("blocks the sale of personal data and holds doubtful software", () => {
    for (const title of ["Puxadas grátis", "Consulta de placas", "Consulta CPF", "Proibidinhos"]) {
      expect(screen("canal_teste", title).blocked, title).not.toEqual([]);
    }
    expect(screen("canal_teste", "Os melhores APK").review).not.toEqual([]);
  });

  it("blocks card fraud, lookup bots and counterfeits, and holds gambling and returns", () => {
    for (const title of ["Cards, bins e logins", "Bot de consulta", "Camisas Tailandesas 1:1"]) {
      expect(screen("canal_teste", title).blocked, title).not.toEqual([]);
    }
    for (const title of ["Melhores slots", "Sorteios e premiações", "Operação no forex"]) {
      expect(screen("canal_teste", title).review, title).not.toEqual([]);
    }
  });

  it("reads the public preview of Telegram", () => {
    const page = (extra: string) =>
      `<div class="tgme_page_title" dir="auto">\n <span dir="auto">A &amp; B</span>\n</div><div class="tgme_page_extra">${extra}</div>`;
    expect(parsePreview(page("8 898 subscribers"))).toMatchObject({
      type: "channel",
      title: "A & B",
    });
    expect(parsePreview(page("10 members, 2 online"))).toMatchObject({ type: "group" });
    expect(parsePreview(page("@alguem"))).toEqual({ status: "not_community" });
    expect(parsePreview("<html></html>")).toEqual({ status: "missing" });
  });

  it("never brings back a suspended entry and keeps the reviewed name and noindex", async () => {
    const lines = [row("Canal Alfa", "canal_alfa"), row("Canal Beta", "canal_beta")];
    const first = await run(lines);
    const second = await run(lines, {
      ...first,
      suspended: ["canal_alfa"],
      curation: { canal_beta: { description: written, title: "Nome revisto", noindex: true } },
    });
    expect(second.catalog.communities.map((c) => c.telegramUsername)).toEqual(["canal_beta"]);
    expect(second.catalog.communities[0]).toMatchObject({
      title: "Nome revisto",
      indexPolicy: "noindex",
    });
    expect(second.imported).toEqual(["canal_beta"]);
    expect(second.report.rejected).toEqual([
      expect.objectContaining({ username: "canal_alfa", reason: "suspensa para revisão" }),
    ]);
  });
});
