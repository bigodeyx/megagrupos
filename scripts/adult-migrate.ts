// Builds the private base of every adult record of the export, in imports/. Reads only the text of
// each public preview, never images, and does not visit records in quarantine.
//   pnpm adult:migrate
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { BaseRecord, LinkStatus } from "../src/lib/adult/decisions.ts";
import { parseSheet } from "../src/lib/adult/review-sheet.ts";
import {
  CATEGORY_FROM_SOURCE,
  parseAddress,
  signals,
  spreadSecurity,
} from "../src/lib/adult/triage.ts";

const CACHE = "imports/adult-links.json";
type Checked = { link: "active" | "inactive"; text: string };
const cache: Record<string, Checked> = {};
if (existsSync(CACHE)) {
  for (const [key, value] of Object.entries(JSON.parse(readFileSync(CACHE, "utf8")))) {
    if (typeof value === "object") cache[key] = value as Checked;
  }
}

async function check(address: string): Promise<Checked | undefined> {
  if (cache[address]) return cache[address];
  try {
    const response = await fetch(`https://t.me/${address}`, {
      headers: { "user-agent": "link-check" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return undefined;
    const html = await response.text();
    const meta = (name: string) =>
      html.match(new RegExp(`<meta property="og:${name}" content="([^"]*)"`))?.[1] ?? "";
    const active = html.includes('class="tgme_page_title"');
    cache[address] = {
      link: active ? "active" : "inactive",
      text: active ? `${meta("title")} ${meta("description")}` : "",
    };
    writeFileSync(CACHE, JSON.stringify(cache, null, 1));
    await new Promise((resolve) => setTimeout(resolve, 600));
    return cache[address];
  } catch {
    return undefined;
  }
}

const [head = [], ...rows] = parseSheet(readFileSync("imports/telegrupos.csv", "utf8"));
const exported = rows
  .map((row) => Object.fromEntries(head.map((name, i) => [name, row[i] ?? ""])))
  .filter((row) => row.adulto === "true");

const base: BaseRecord[] = [];
const seen = new Map<string, string>();
const ids = new Set<string>();
for (const original of exported) {
  const { nome = "", link = "", descricao = "", categoria = "" } = original;
  let id = createHash("sha256").update(`${link}|${nome}`).digest("hex").slice(0, 12);
  while (ids.has(id)) id = `${id}x`;
  ids.add(id);
  const type = original.tipo === "channel" ? "channel" : "group";
  const address = parseAddress(link);
  const key = address.telegramUsername ?? (address.inviteCode ? `+${address.inviteCode}` : "");
  const category = CATEGORY_FROM_SOURCE[categoria] ?? "geral";
  const found = signals(`${nome} ${descricao} ${link}`);
  if (categoria === "adulto-amadoras") found.alerts.push("categoria de origem: amadoras");
  if (categoria === "adulto-vendas") found.alerts.push("categoria de origem: vendas");
  const technical: string[] = [];
  if (!key) technical.push("endereço do Telegram ausente ou não reconhecido");
  if (!CATEGORY_FROM_SOURCE[categoria]) technical.push(`categoria a escolher (era ${categoria})`);
  if (!descricao.trim()) technical.push("sem descrição");
  const duplicateOf = key ? seen.get(key) : undefined;
  if (key && !duplicateOf) seen.set(key, id);

  let status: LinkStatus = key ? "unchecked" : "none";
  if (key && !duplicateOf && found.security.length === 0) {
    const result = await check(key);
    if (result) {
      status = result.link;
      const now = signals(result.text);
      found.security.push(...now.security.map((name) => `${name} (página atual)`));
      found.alerts.push(...now.alerts.filter((name) => !found.alerts.includes(name)));
    } else technical.push("não foi possível conferir o link");
  }
  const slug = nome
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  base.push({
    id,
    original,
    slug: `${slug || "comunidade"}-${id.slice(0, 6)}`,
    type,
    title: nome.trim().slice(0, 120) || "Sem nome",
    description:
      descricao.trim().slice(0, 2000) ||
      `${type === "channel" ? "Canal" : "Grupo"} adulto (18+) do Telegram, na categoria ${category}.`,
    category,
    ...address,
    link: status,
    technical,
    security: found.security,
    alerts: found.alerts,
    ...(duplicateOf ? { duplicateOf } : {}),
  });
  if (base.length % 50 === 0) console.log(`${base.length}/${exported.length}`);
}
spreadSecurity(base);
writeFileSync("imports/adult-base.json", JSON.stringify(base, null, 1));
console.log(`${base.length} registros gravados em imports/adult-base.json`);
