// Adds communities from a spreadsheet (CSV) to data/catalog.json. Nothing is written if any row is
// wrong. Usage: pnpm catalog:import <file.csv>
// Columns: link;tipo;titulo;categorias;descricao  (tipo: grupo|canal; categorias: "a|b").
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateSlug, slugCandidates } from "../src/domain/slug.ts";
import { normalizeTelegramUrl } from "../src/domain/telegram-url.ts";
import type { CatalogData, Community } from "../src/lib/catalog/types.ts";
import { catalogErrors } from "../src/lib/catalog/validate.ts";

const COLUMNS = ["link", "tipo", "titulo", "categorias", "descricao"] as const;

export function parseCsv(source: string): string[][] {
  const text = source.replace(/^\uFEFF/, "");
  // Spreadsheets in Portuguese usually export ";".
  const header = text.split(/\r?\n/, 1)[0] ?? "";
  const separator = header.includes(";") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') field += text[++i];
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === separator) {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field.replace(/\r$/, "")]);
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

export function importRows(
  catalog: CatalogData,
  csv: string,
  today: string,
): { catalog: CatalogData; added: number; errors: string[] } {
  const [header, ...rows] = parseCsv(csv);
  const names = (header ?? []).map((cell) => cell.trim().toLowerCase());
  const missing = COLUMNS.filter((column) => !names.includes(column));
  if (missing.length > 0) {
    return { catalog, added: 0, errors: [`missing columns: ${missing.join(", ")}`] };
  }
  const errors: string[] = [];
  const communities: Community[] = [...catalog.communities];
  for (const [index, cells] of rows.entries()) {
    const cell = (column: (typeof COLUMNS)[number]) => (cells[names.indexOf(column)] ?? "").trim();
    const line = `line ${index + 2}`;
    const link = normalizeTelegramUrl(cell("link"));
    const type = ({ grupo: "group", canal: "channel" } as const)[
      cell("tipo").toLowerCase() as "grupo" | "canal"
    ];
    if (!link.ok) errors.push(`${line}: ${link.error.message}`);
    if (!type) errors.push(`${line}: tipo must be "grupo" or "canal"`);
    if (!link.ok || !type) continue;
    if (communities.some((c) => c.telegramUsername === link.username)) {
      errors.push(`${line}: @${link.username} is already in the catalogue`);
      continue;
    }
    const title = cell("titulo");
    const options = { type, username: link.username };
    const taken = new Set(communities.map((c) => c.slug));
    const slug =
      slugCandidates(title, options, 100).find((candidate) => !taken.has(candidate)) ??
      generateSlug(title, options);
    communities.push({
      slug,
      type,
      title,
      description: cell("descricao"),
      telegramUsername: link.username,
      categories: cell("categorias")
        .split("|")
        .map((value) => {
          const wanted = value.trim().toLowerCase();
          return catalog.categories.find((c) => c.name.toLowerCase() === wanted)?.slug ?? wanted;
        })
        .filter(Boolean),
      publishedAt: today,
      updatedAt: today,
    });
  }
  const next = { categories: catalog.categories, communities };
  errors.push(...catalogErrors(next));
  return errors.length > 0
    ? { catalog, added: 0, errors }
    : { catalog: next, added: communities.length - catalog.communities.length, errors };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: pnpm catalog:import <file.csv>");
    process.exit(1);
  }
  const target = new URL("../data/catalog.json", import.meta.url);
  const result = importRows(
    JSON.parse(readFileSync(target, "utf8")) as CatalogData,
    readFileSync(file, "utf8"),
    new Date().toISOString().slice(0, 10),
  );
  if (result.errors.length > 0) {
    console.error(`Nothing was imported:\n${result.errors.join("\n")}`);
    process.exit(1);
  }
  writeFileSync(target, `${JSON.stringify(result.catalog, null, 2)}\n`);
  console.log(`Imported ${result.added} communities.`);
}
