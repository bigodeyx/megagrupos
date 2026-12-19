import { RESERVED_SLUGS, SLUG_MAX_LENGTH, SLUG_PATTERN } from "../db/reserved-slugs.ts";

/**
 * Slug generation. Only *proposes* candidates: uniqueness is guaranteed by the database (unique
 * index plus the historical-slug guard), never by a lookup done beforehand. The service inserts
 * the first candidate and moves to the next one on a unique violation.
 */

export const SLUG_MIN_LENGTH = 3;
const SLUG_REGEX = new RegExp(SLUG_PATTERN);
const RESERVED = new Set<string>(RESERVED_SLUGS);

export type SlugCommunityType = "group" | "channel";

export interface SlugOptions {
  type: SlugCommunityType;
  /** Telegram username (any case), used by the fallback when the title has nothing usable. */
  username?: string;
}

/** Latin letters that do not decompose with NFD. */
const LATIN_MAP: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  ł: "l",
  đ: "d",
  ð: "d",
  þ: "th",
  ı: "i",
};

export function isValidSlug(value: string): boolean {
  return value.length <= SLUG_MAX_LENGTH && SLUG_REGEX.test(value);
}

export function isReservedSlug(value: string): boolean {
  return RESERVED.has(value);
}

function typePrefix(type: SlugCommunityType): string {
  return type === "channel" ? "canal" : "grupo";
}

function slugify(text: string): string {
  const mapped = text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (letter) => LATIN_MAP[letter] ?? "");
  return mapped.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Cuts to `max` characters, preferring a hyphen boundary, without leaving a trailing hyphen. */
function truncate(slug: string, max: number): string {
  if (slug.length <= max) return slug;
  let cut = slug.slice(0, max);
  if (slug.charAt(max) !== "-") {
    const lastHyphen = cut.lastIndexOf("-");
    if (lastHyphen > 0) cut = cut.slice(0, lastHyphen);
  }
  return cut.replace(/-+$/g, "");
}

/** Slug derived from the title alone (may be empty, short or reserved). */
export function slugifyTitle(title: string): string {
  return truncate(slugify(title), SLUG_MAX_LENGTH);
}

/** The first candidate: always a valid, non-reserved slug of at least three characters. */
export function generateSlug(title: string, options: SlugOptions): string {
  const prefix = typePrefix(options.type);
  const base = slugifyTitle(title);

  if (base === "") {
    const fromUsername = slugify(options.username ?? "");
    const fallback = fromUsername === "" ? `${prefix}-sem-titulo` : `${prefix}-${fromUsername}`;
    return truncate(fallback, SLUG_MAX_LENGTH);
  }
  if (base.length < SLUG_MIN_LENGTH || RESERVED.has(base)) {
    return truncate(`${prefix}-${base}`, SLUG_MAX_LENGTH);
  }
  return base;
}

/**
 * Candidates in order: the base slug, then `base-2`, `base-3`, ... up to `count` entries.
 * Every candidate is a valid slug of at most 80 characters.
 */
export function slugCandidates(title: string, options: SlugOptions, count: number): string[] {
  const base = generateSlug(title, options);
  const candidates: string[] = [];
  for (let attempt = 1; attempt <= count; attempt++) {
    if (attempt === 1) {
      candidates.push(base);
      continue;
    }
    const suffix = `-${attempt}`;
    candidates.push(`${truncate(base, SLUG_MAX_LENGTH - suffix.length)}${suffix}`);
  }
  return candidates;
}
