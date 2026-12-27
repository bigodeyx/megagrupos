// Bulk import of the owner's TeleGruposBrasil export (CSV or JSON) into data/catalog.json.
// It only reads the exported file: the source project is never contacted or changed.
// Guide: docs/IMPORT-TELEGRUPOSBRASIL.md
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateSlug, slugCandidates } from "../../src/domain/slug.ts";
import { normalizeTelegramUrl } from "../../src/domain/telegram-url.ts";
import { fold } from "../../src/lib/catalog/query.ts";
import type { CatalogData, Community, CommunityType } from "../../src/lib/catalog/types.ts";
import { catalogErrors } from "../../src/lib/catalog/validate.ts";
import { isBlockedUsername } from "../../src/lib/catalog/blocked.ts";
import { parseCsv } from "../catalog-import.ts";
import { hasContactData, screen } from "./screening.ts";
import { fetchPreview, type Preview } from "./telegram-preview.ts";

export const MIN_DESCRIPTION = 120;

// Columns that must never leave the source database. Their presence refuses the whole file.
const FORBIDDEN =
  /mail|phone|telefone|celular|whats|senha|password|token|secret|api_?key|user_?id|owner|(^|_)ip($|_)|cpf|cnpj|admin|session|cookie/;
const APPROVED = new Set(["approved", "aprovado", "published", "publicado", "active", "ativo"]);
const TYPES: Record<string, CommunityType> = {
  grupo: "group",
  group: "group",
  supergroup: "group",
  canal: "channel",
  channel: "channel",
};
/** Source category (folded, words joined by "-") to MegaGrupos category. */
const CATEGORY_ALIASES: Record<string, string> = {
  cripto: "financas",
  criptomoedas: "financas",
  memes: "entretenimento",
  filmes: "entretenimento",
  receitas: "culinaria",
  saude: "saude-e-bem-estar",
  promocoes: "ofertas-e-promocoes",
  ofertas: "ofertas-e-promocoes",
  emprego: "vagas-de-emprego",
  empregos: "vagas-de-emprego",
  vagas: "vagas-de-emprego",
  futebol: "esportes",
};

export interface Curation {
  /** Original text written for MegaGrupos. Without it the page is not indexed. */
  description?: string;
  /** Publishes an entry held for review. Never overrides a blocked one. */
  approve?: boolean;
  type?: CommunityType;
  categories?: string[];
  /** Replaces the name in the source. */
  title?: string;
  /** Published, but kept out of search engines after an individual review. */
  noindex?: boolean;
}

export interface Report {
  added: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  absent: string[];
  rejected: { line: number; username: string; reason: string }[];
  review: { line: number; username: string; reason: string }[];
  needsDescription: { username: string; title: string; categories: string[]; source: string }[];
}

type Row = Record<string, string>;

export function readRows(source: string): Row[] {
  const text = source.replace(/^\uFEFF/, "").trim();
  let records: Row[];
  // The CSV header counts even when there is no row under it.
  let header: string[] = [];
  if (text.startsWith("[")) {
    records = (JSON.parse(text) as Record<string, unknown>[]).map((record) =>
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => [
          key.trim().toLowerCase(),
          value === null || value === undefined ? "" : String(value),
        ]),
      ),
    );
  } else {
    const [first = [], ...rows] = parseCsv(text);
    const names = (header = first.map((name) => name.trim().toLowerCase()));
    records = rows.map((cells) =>
      Object.fromEntries(names.map((name, index) => [name, cells[index] ?? ""])),
    );
  }
  const columns = [...new Set([...header, ...records.flatMap(Object.keys)])];
  const forbidden = columns.filter((column) => FORBIDDEN.test(column));
  if (forbidden.length > 0) {
    throw new Error(
      `Personal or administrative columns, export again without: ${forbidden.join(", ")}`,
    );
  }
  const missing = ["nome", "link", "status", "categoria"].filter((c) => !columns.includes(c));
  if (missing.length > 0) throw new Error(`Missing columns: ${missing.join(", ")}`);
  return records;
}

const clean = (value: string | undefined) =>
  (value ?? "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function categorySlug(value: string, catalog: CatalogData): string | undefined {
  const key = fold(value)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const wanted = CATEGORY_ALIASES[key] ?? key;
  return catalog.categories.find(
    (c) => c.slug === wanted || fold(c.name).replace(/[^a-z0-9]+/g, "-") === wanted,
  )?.slug;
}

/** States only what the record proves. Too short to be indexed, on purpose. */
function factualDescription(title: string, type: CommunityType, category: string, user: string) {
  const kind = type === "group" ? "Grupo público" : "Canal público";
  return `${kind} do Telegram chamado ${title}, listado na categoria ${category}. Endereço: @${user}.`;
}

export async function importExport(options: {
  catalog: CatalogData;
  rows: Row[];
  curation: Record<string, Curation>;
  /** Usernames added by earlier imports. */
  imported: string[];
  today: string;
  /** Omitted when running offline: the type must then come from the file or the curation. */
  preview?: (username: string) => Promise<Preview>;
  prune?: boolean;
  /** Usernames suspended for review: never published, and taken off if already there. */
  suspended?: string[];
}): Promise<{ catalog: CatalogData; imported: string[]; report: Report }> {
  const { catalog, rows, curation, today, preview, prune } = options;
  const report: Report = {
    added: [],
    updated: [],
    unchanged: [],
    removed: [],
    absent: [],
    rejected: [],
    review: [],
    needsDescription: [],
  };
  const local = new Set(options.suspended);
  // The committed block list holds on every machine; the private file adds to it.
  const suspended = { has: (name: string) => local.has(name) || isBlockedUsername(name) };
  const byUsername = new Map(catalog.communities.map((c) => [c.telegramUsername, c]));
  const slugs = new Set(catalog.communities.map((c) => c.slug));
  for (const username of byUsername.keys()) {
    if (suspended.has(username)) byUsername.delete(username);
  }
  const imported = new Set(options.imported);
  const seen = new Set<string>();
  const present = new Set<string>();
  const descriptions = new Set<string>();

  for (const [index, row] of rows.entries()) {
    const line = index + 2;
    const link = normalizeTelegramUrl(clean(row.link));
    const username = link.ok ? link.username : clean(row.link);
    const reject = (reason: string) => report.rejected.push({ line, username, reason });
    const hold = (reason: string) => report.review.push({ line, username, reason });
    if (!link.ok) {
      reject(link.error.message);
      continue;
    }
    if (seen.has(username)) {
      reject("duplicado no arquivo");
      continue;
    }
    seen.add(username);
    if (suspended.has(username)) {
      reject("suspensa para revisão");
      continue;
    }
    const curated = curation[username] ?? {};
    const title = clean(curated.title ?? row.nome);
    const source = clean(row.descricao);
    const sourceCategories = [row.categoria, row.categoria2].map(clean).filter(Boolean);
    // A withdrawn, unapproved or blocked entry is not "present": --prune takes it off the site.
    if (!APPROVED.has(clean(row.status).toLowerCase())) {
      reject("não aprovado na origem");
      continue;
    }
    if (/^(true|t|1|sim|yes)$/i.test(clean(row.adulto))) {
      reject("bloqueado: adulto");
      continue;
    }
    const first = screen(username, title, source, ...sourceCategories);
    if (first.blocked.length > 0) {
      reject(`bloqueado: ${first.blocked.join(", ")}`);
      continue;
    }

    const live = preview ? await preview(username) : undefined;
    if (live?.status === "missing") {
      reject("o link não existe mais");
      continue;
    }
    if (live?.status === "not_community") {
      reject("o link não é de um grupo nem de um canal");
      continue;
    }
    present.add(username);
    if (live?.status === "unreachable") {
      hold("não foi possível conferir o link; rode de novo");
      continue;
    }
    // What Telegram shows today is screened too: usernames change hands.
    const second = live ? screen(username, live.title, live.description) : first;
    if (second.blocked.length > 0) {
      present.delete(username);
      reject(`bloqueado: ${second.blocked.join(", ")}`);
      continue;
    }
    const reasons = [...new Set([...first.review, ...second.review])];
    if (reasons.length > 0 && !curated.approve) {
      hold(reasons.join(", "));
      continue;
    }

    const existing = byUsername.get(username);
    const type =
      curated.type ?? live?.type ?? TYPES[clean(row.tipo).toLowerCase()] ?? existing?.type;
    if (!type) {
      hold("não se sabe se é grupo ou canal");
      continue;
    }
    if (!title || title.length > 120 || hasContactData(title) || /https?:|t\.me\//i.test(title)) {
      hold("nome vazio, longo demais, com endereço ou dados de contato");
      continue;
    }
    const categories =
      curated.categories ??
      ([
        ...new Set(sourceCategories.map((value) => categorySlug(value, catalog)).filter(Boolean)),
      ] as string[]);
    const category = catalog.categories.find((c) => c.slug === categories[0]);
    if (!category) {
      hold(`categoria sem correspondência: ${sourceCategories.join(", ") || "(vazia)"}`);
      continue;
    }

    // Only text written for MegaGrupos is published, never the source's or Telegram's.
    const written = clean(curated.description);
    const original =
      written.length >= MIN_DESCRIPTION &&
      !hasContactData(written) &&
      !descriptions.has(fold(written)) &&
      fold(written) !== fold(source);
    if (original) descriptions.add(fold(written));
    else {
      report.needsDescription.push({
        username,
        title,
        categories,
        source: source || (live?.status === "community" ? live.description : ""),
      });
    }

    const created = clean(row.criado_em).slice(0, 10);
    const publishedAt =
      existing?.publishedAt ??
      (/^\d{4}-\d{2}-\d{2}$/.test(created) && created <= today ? created : today);
    let slug = existing?.slug;
    if (!slug) {
      const slugOptions = { type, username };
      slug =
        slugCandidates(title, slugOptions, 100).find((candidate) => !slugs.has(candidate)) ??
        generateSlug(username, slugOptions);
      slugs.add(slug);
    }
    const next: Community = {
      slug,
      type,
      title,
      description: original ? written : factualDescription(title, type, category.name, username),
      telegramUsername: username,
      categories: categories.slice(0, 3),
      publishedAt,
      updatedAt: existing?.updatedAt ?? today,
      ...(original && !curated.noindex ? {} : { indexPolicy: "noindex" as const }),
    };
    if (!existing) report.added.push(username);
    else if (JSON.stringify(next) === JSON.stringify(existing)) report.unchanged.push(username);
    else {
      next.updatedAt = today;
      report.updated.push(username);
    }
    byUsername.set(username, next);
    imported.add(username);
  }

  for (const username of imported) {
    if (present.has(username) || !byUsername.has(username)) continue;
    if (prune) {
      byUsername.delete(username);
      imported.delete(username);
      report.removed.push(username);
    } else report.absent.push(username);
  }

  for (const username of imported) if (suspended.has(username)) imported.delete(username);

  const next = { categories: catalog.categories, communities: [...byUsername.values()] };
  const errors = catalogErrors(next);
  if (errors.length > 0) throw new Error(`Invalid result:\n${errors.slice(0, 20).join("\n")}`);
  return { catalog: next, imported: [...imported].sort(), report };
}

const root = new URL("../../", import.meta.url);
const readJson = <T>(path: string, fallback: T): T =>
  existsSync(new URL(path, root))
    ? (JSON.parse(readFileSync(new URL(path, root), "utf8")) as T)
    : fallback;
const writeJson = (path: string, data: unknown) =>
  writeFileSync(new URL(path, root), `${JSON.stringify(data, null, 2)}\n`);

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) {
    console.error(
      "Usage: pnpm catalog:import:tgb <file.csv|json> [--dry-run] [--offline] [--prune]",
    );
    process.exit(1);
  }
  // Answers are cached for a day in the ignored folder, so a second run does not ask again.
  mkdirSync(new URL("imports/", root), { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const cache = readJson<Record<string, { day: string; preview: Preview }>>(
    "imports/link-cache.json",
    {},
  );
  const preview = async (username: string) => {
    const cached = cache[username];
    if (cached?.day === today) return cached.preview;
    await new Promise((done) => setTimeout(done, 700));
    const answer = await fetchPreview(username);
    if (answer.status !== "unreachable") {
      cache[username] = { day: today, preview: answer };
      writeJson("imports/link-cache.json", cache);
    }
    return answer;
  };
  const result = await importExport({
    catalog: readJson<CatalogData>("data/catalog.json", { categories: [], communities: [] }),
    rows: readRows(readFileSync(file, "utf8")),
    curation: readJson("data/import-curation.json", {}),
    imported: readJson<string[]>("data/import-state.json", []),
    today,
    ...(args.includes("--offline") ? {} : { preview }),
    prune: args.includes("--prune"),
    // Private list, one username per line: the reasons stay out of the repository.
    suspended: existsSync(new URL("imports/suspended.txt", root))
      ? readFileSync(new URL("imports/suspended.txt", root), "utf8").split(/\s+/).filter(Boolean)
      : [],
  });
  writeJson("imports/report.json", result.report);
  if (!args.includes("--dry-run")) {
    writeJson("data/catalog.json", result.catalog);
    writeJson("data/import-state.json", result.imported);
  }
  const counts = Object.entries(result.report).map(([name, list]) => `${name}: ${list.length}`);
  console.log(`${counts.join("\n")}\nDetails in imports/report.json`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
