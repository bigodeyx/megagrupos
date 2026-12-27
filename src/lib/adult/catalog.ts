// The only reader of adult records. General pages never import it (tests/unit/adult.test.ts).
import { fold } from "../catalog/query.ts";
import type { CommunityType } from "../catalog/types.ts";
import { ADULT_CATEGORIES } from "./demo.ts";
import { ADULT_RECORDS, adultRecordExists } from "./records.ts";
import { reportStore } from "./store.ts";

export const adultCategory = (slug: string) => ADULT_CATEGORIES.find((c) => c.slug === slug);

export { adultRecordExists };

export const ADULT_PAGE_SIZE = 9;

export interface AdultQuery {
  type?: CommunityType;
  category?: string;
  q: string;
  page: number;
}

/** Reads the address, ignoring anything that is not a known value. */
export function adultQuery(params: Record<string, string | string[] | undefined>): AdultQuery {
  const one = (name: string) => (typeof params[name] === "string" ? (params[name] as string) : "");
  const type = one("tipo") === "grupo" ? "group" : one("tipo") === "canal" ? "channel" : undefined;
  const chosen = adultCategory(one("categoria"));
  // A closed category is not a filter.
  const category = chosen?.closed ? undefined : chosen?.slug;
  const page = /^[1-9]\d{0,3}$/.test(one("pagina")) ? Number(one("pagina")) : 1;
  return {
    ...(type ? { type } : {}),
    ...(category ? { category } : {}),
    q: one("q").trim().slice(0, 80),
    page,
  };
}

/** The address of a list, with the filters that are not already part of the path. */
export function adultHref(path: string, query: Partial<AdultQuery>): string {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.type) params.set("tipo", query.type === "group" ? "grupo" : "canal");
  if (query.category) params.set("categoria", query.category);
  if (query.page && query.page > 1) params.set("pagina", String(query.page));
  return params.size ? `${path}?${params}` : path;
}

/** Visible records: never those of a closed category, never those suspended by a report. */
export async function adultList(
  filter: { type?: CommunityType; category?: string; q?: string } = {},
) {
  const q = fold(filter.q?.trim() ?? "");
  const hidden = await reportStore().hidden();
  return ADULT_RECORDS.filter(
    (c) =>
      !adultCategory(c.category)?.closed &&
      !hidden.has(c.slug) &&
      (!filter.type || c.type === filter.type) &&
      (!filter.category || c.category === filter.category) &&
      (!q || fold(`${c.title} ${c.description}`).includes(q)),
  );
}
