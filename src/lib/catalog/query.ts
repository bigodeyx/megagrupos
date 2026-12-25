import type { CatalogData, Category, Community, CommunityType } from "./types.ts";

export const PAGE_SIZE = 24;

export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  total: number;
}

export function paginate<T>(items: T[], page: number): Page<T> {
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  return {
    items: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    page,
    totalPages,
    total: items.length,
  };
}

/** Lowercase without accents, for searching. */
export function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

/**
 * The only way pages read the catalogue. It is asynchronous so that a PostgreSQL implementation
 * can replace the file without changing any page.
 */
export interface CatalogRepository {
  categories(): Promise<(Category & { total: number })[]>;
  category(slug: string): Promise<Category | undefined>;
  list(filter?: { type?: CommunityType; category?: string }): Promise<Community[]>;
  community(type: CommunityType, slug: string): Promise<Community | undefined>;
  search(query: string): Promise<Community[]>;
}

export function createStaticRepository(data: CatalogData): CatalogRepository {
  // Newest first; the slug breaks ties so that pagination is stable.
  const sorted = [...data.communities].sort(
    (a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.slug.localeCompare(b.slug),
  );
  const names = new Map(data.categories.map((c) => [c.slug, c.name]));
  const index = sorted.map((community) => ({
    community,
    title: fold(community.title),
    all: fold(
      [
        community.title,
        community.description,
        community.telegramUsername,
        ...community.categories.map((slug) => names.get(slug) ?? ""),
      ].join(" "),
    ),
  }));
  return {
    async categories() {
      return data.categories.map((category) => ({
        ...category,
        total: sorted.filter((c) => c.categories.includes(category.slug)).length,
      }));
    },
    async category(slug) {
      return data.categories.find((c) => c.slug === slug);
    },
    async list(filter = {}) {
      return sorted.filter(
        (c) =>
          (!filter.type || c.type === filter.type) &&
          (!filter.category || c.categories.includes(filter.category)),
      );
    },
    async community(type, slug) {
      return sorted.find((c) => c.type === type && c.slug === slug);
    },
    async search(query) {
      const terms = fold(query).split(/\s+/).filter(Boolean).slice(0, 8);
      if (terms.length === 0) return [];
      const found = index.filter((entry) => terms.every((term) => entry.all.includes(term)));
      // Matches in the title come first.
      const inTitle = (title: string) => terms.every((term) => title.includes(term));
      return [
        ...found.filter((entry) => inTitle(entry.title)),
        ...found.filter((entry) => !inTitle(entry.title)),
      ].map((entry) => entry.community);
    },
  };
}
