// The adult listing: data/adult-catalog.json, where every entry carries its individual review.
// While that file is empty the fictitious records are shown, for development.
import data from "../../../data/adult-catalog.json" with { type: "json" };
import { isBlockedUsername } from "../catalog/blocked.ts";
import { ADULT_CATEGORIES, ADULT_DEMO, type AdultCommunity } from "./demo.ts";

/** Every item must be confirmed, by a person, before an entry can exist. */
export const REVIEW_CHECKS = [
  "adultsOnly", // no sign of anyone under 18
  "consent", // no leaked or third-party intimate material
  "noSaleOfUnverified", // does not sell material of unknown origin
  "linkAndPostsSeen", // the reviewer opened the community and read what it posts
  "lawful", // nothing offered there is illegal
  "adultRating", // the age rating of the community was assessed as 18
] as const;

const KEYS = ["slug", "type", "title", "description", "category", "telegramUsername", "review"];

/** Every problem found; a file with any of them fails the build. */
export function adultCatalogueErrors(value: unknown): string[] {
  const list = (value as { communities?: unknown } | null)?.communities;
  if (!Array.isArray(list)) return ["the adult catalogue needs the list 'communities'"];
  const errors: string[] = [];
  const seen = new Set<string>();
  const open = new Set(ADULT_CATEGORIES.filter((c) => !c.closed).map((c) => c.slug));
  for (const [index, raw] of list.entries()) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const where = `adult entry ${String(entry.slug ?? index)}`;
    const bad = (message: string) => errors.push(`${where}: ${message}`);
    const text = (key: string, pattern: RegExp) =>
      typeof entry[key] === "string" && pattern.test(entry[key]) ? entry[key] : "";
    for (const key of Object.keys(entry)) if (!KEYS.includes(key)) bad(`unknown field ${key}`);
    const slug = text("slug", /^[a-z0-9]+(-[a-z0-9]+)*$/);
    const username = text("telegramUsername", /^[a-z0-9_]{5,32}$/);
    if (!slug || seen.has(slug)) bad("invalid or repeated slug");
    if (!username || seen.has(`@${username}`)) bad("invalid or repeated telegramUsername");
    if (username && isBlockedUsername(username)) bad("blocked telegramUsername");
    if (entry.type !== "group" && entry.type !== "channel") bad("invalid type");
    if (!text("title", /^\S.{0,119}$/)) bad("invalid title");
    if (!text("description", /^\S[\s\S]{0,1999}$/)) bad("invalid description");
    if (!open.has(String(entry.category))) bad("unknown or closed category");
    const review = (entry.review ?? {}) as Record<string, unknown>;
    if (typeof review.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(review.date)) {
      bad("review without a date");
    }
    if (typeof review.by !== "string" || !review.by.trim()) bad("review without a reviewer");
    // Where the link came from, in words.
    if (typeof review.source !== "string" || !review.source.trim()) bad("review without a source");
    for (const check of REVIEW_CHECKS) {
      if (review[check] !== true) bad(`review did not confirm ${check}`);
    }
    seen.add(slug);
    seen.add(`@${username}`);
  }
  return errors;
}

export function toRecords(value: unknown): AdultCommunity[] {
  const errors = adultCatalogueErrors(value);
  if (errors.length > 0) {
    throw new Error(`Invalid adult catalogue:\n${errors.slice(0, 20).join("\n")}`);
  }
  const { communities } = value as { communities: AdultCommunity[] };
  return communities.map(({ slug, type, title, description, category, telegramUsername }) => ({
    slug,
    type,
    title,
    description,
    category,
    ...(telegramUsername ? { telegramUsername } : {}),
    rating: "adult" as const,
    demo: false,
  }));
}

const real = toRecords(data);
export const ADULT_RECORDS: AdultCommunity[] = real.length > 0 ? real : ADULT_DEMO;
export const SHOWING_DEMO = real.length === 0;
export const adultRecordExists = (slug: string) => ADULT_RECORDS.some((c) => c.slug === slug);
