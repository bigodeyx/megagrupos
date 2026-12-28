// Turns the owner's review sheet into catalogue entries. Only a row marked "sim", with a reviewer
// and a date, is imported; that mark confirms every item of REVIEW_CHECKS for that one community.
import { REVIEW_CHECKS } from "./records.ts";

export interface DraftCommunity {
  telegramUsername: string;
  review: Record<string, unknown> & { source: string };
  [field: string]: unknown;
}

/** Semicolon or comma, as spreadsheet programs save it; quoted fields may hold the separator. */
export function parseSheet(text: string): string[][] {
  const clean = text.replace(/^\ufeff/, "");
  const separator = (clean.split("\n", 1)[0] ?? "").includes(";") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (clean[i + 1] === '"') field += clean[i++]!;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      rows.push([...row, field.replace(/\r$/, "")]);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length > 0) rows.push([...row, field]);
  return rows;
}

/** Accepts 2027-01-05 or 05/01/2027. */
function isoDate(value: string): string {
  const br = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = br ? `${br[3]}-${br[2]}-${br[1]}` : value;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(time) ? iso : "";
}

export function approvedEntries(sheet: string, draft: DraftCommunity[]) {
  const byName = new Map(draft.map((c) => [c.telegramUsername, c]));
  const entries: DraftCommunity[] = [];
  const problems: string[] = [];
  for (const [index, row] of parseSheet(sheet).slice(1).entries()) {
    // Columns: numero, categoria, tipo, nome, link, aprovada, revisor, data.
    const [, , , , link = "", mark = "", by = "", date = ""] = row.map((v) => v.trim());
    if (mark.toLowerCase() !== "sim") continue;
    const username = link.split("/").pop()?.toLowerCase() ?? "";
    const found = byName.get(username);
    if (!found) problems.push(`linha ${index + 2}: comunidade fora do rascunho`);
    else if (!by || !isoDate(date)) problems.push(`linha ${index + 2}: falta revisor ou data`);
    else {
      entries.push({
        ...found,
        review: {
          ...found.review,
          by,
          date: isoDate(date),
          ...Object.fromEntries(REVIEW_CHECKS.map((check) => [check, true])),
        },
      });
    }
  }
  return { entries, problems };
}
