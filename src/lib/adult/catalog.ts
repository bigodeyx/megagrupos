// The only reader of adult records. General pages never import it (tests/unit/adult.test.ts).
import { fold } from "../catalog/query.ts";
import type { CommunityType } from "../catalog/types.ts";
import { ADULT_CATEGORIES, ADULT_DEMO } from "./demo.ts";
import { isSuspended } from "./reports.ts";

export const adultCategory = (slug: string) => ADULT_CATEGORIES.find((c) => c.slug === slug);

export const adultRecordExists = (slug: string) => ADULT_DEMO.some((c) => c.slug === slug);

/** Visible records: never those of a closed category, never those suspended by a report. */
export function adultList(filter: { type?: CommunityType; category?: string; q?: string } = {}) {
  const q = fold(filter.q?.trim() ?? "");
  return ADULT_DEMO.filter(
    (c) =>
      !adultCategory(c.category)?.closed &&
      !isSuspended(c.slug) &&
      (!filter.type || c.type === filter.type) &&
      (!filter.category || c.category === filter.category) &&
      (!q || fold(`${c.title} ${c.description}`).includes(q)),
  );
}
