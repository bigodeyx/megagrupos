import { BLOCKED_HASHES, isBlockedUsername } from "./blocked.ts";
import type { CatalogData } from "./types.ts";

// The same formats the database enforces (src/db); a unit test keeps the two in step.
export const SLUG_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const USERNAME_REGEX = /^[a-z0-9_]{5,32}$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const COMMUNITY_KEYS = new Set([
  "slug",
  "type",
  "title",
  "description",
  "telegramUsername",
  "categories",
  "publishedAt",
  "updatedAt",
  "indexPolicy",
  "synthetic",
]);

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max;
const slug = (value: unknown): value is string => text(value, 80) && SLUG_REGEX.test(value);
const date = (value: unknown): boolean =>
  typeof value === "string" && DATE_REGEX.test(value) && !Number.isNaN(Date.parse(value));

/** Returns every problem found. An invalid catalogue fails the build instead of being published. */
export function catalogErrors(data: unknown, blocked = BLOCKED_HASHES): string[] {
  const errors: string[] = [];
  const catalog = data as Partial<CatalogData> | null;
  if (!catalog || !Array.isArray(catalog.categories) || !Array.isArray(catalog.communities)) {
    return ["the catalogue needs the lists 'categories' and 'communities'"];
  }
  const categories = new Set<string>();
  for (const [index, category] of catalog.categories.entries()) {
    const where = `category ${category?.slug ?? index}`;
    if (!slug(category?.slug)) errors.push(`${where}: invalid slug`);
    if (categories.has(category?.slug)) errors.push(`${where}: repeated slug`);
    if (!text(category?.name, 80)) errors.push(`${where}: invalid name`);
    if (!text(category?.description, 320)) errors.push(`${where}: invalid description`);
    categories.add(category?.slug);
  }
  const slugs = new Set<string>();
  const usernames = new Set<string>();
  for (const [index, entry] of catalog.communities.entries()) {
    const where = `community ${entry?.slug ?? index}`;
    // Unknown keys are refused: nothing such as an adult rating can slip in unnoticed.
    for (const key of Object.keys(entry ?? {})) {
      if (!COMMUNITY_KEYS.has(key)) errors.push(`${where}: unknown field ${key}`);
    }
    if (!slug(entry?.slug)) errors.push(`${where}: invalid slug`);
    if (slugs.has(entry?.slug)) errors.push(`${where}: repeated slug`);
    if (entry?.type !== "group" && entry?.type !== "channel") errors.push(`${where}: invalid type`);
    if (!text(entry?.title, 120)) errors.push(`${where}: invalid title`);
    if (!text(entry?.description, 2000)) errors.push(`${where}: invalid description`);
    if (!USERNAME_REGEX.test(entry?.telegramUsername ?? "")) {
      errors.push(`${where}: invalid telegramUsername`);
    }
    if (isBlockedUsername(String(entry?.telegramUsername ?? ""), blocked)) {
      errors.push(`${where}: blocked address`);
    }
    if (usernames.has(entry?.telegramUsername)) errors.push(`${where}: repeated telegramUsername`);
    const list = entry?.categories;
    if (!Array.isArray(list) || list.length < 1 || list.length > 3) {
      errors.push(`${where}: needs one to three categories`);
    } else if (list.some((item) => !categories.has(item)) || new Set(list).size !== list.length) {
      errors.push(`${where}: unknown or repeated category`);
    }
    if (!date(entry?.publishedAt) || !date(entry?.updatedAt)) errors.push(`${where}: invalid date`);
    if (entry?.indexPolicy && !["default", "noindex"].includes(entry.indexPolicy)) {
      errors.push(`${where}: invalid indexPolicy`);
    }
    slugs.add(entry?.slug);
    usernames.add(entry?.telegramUsername);
  }
  return errors;
}
