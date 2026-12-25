/** The fields mirror the public_* views of the database, so a PostgreSQL source can replace the file. */
export type CommunityType = "group" | "channel";

export interface Category {
  slug: string;
  name: string;
  description: string;
}

export interface Community {
  slug: string;
  type: CommunityType;
  title: string;
  description: string;
  /** Public Telegram username, lowercase, without "@". */
  telegramUsername: string;
  /** Category slugs; the first one is the primary. */
  categories: string[];
  /** YYYY-MM-DD */
  publishedAt: string;
  updatedAt: string;
  indexPolicy?: "default" | "noindex";
  /** Test fixtures only. Refused on the production domain. */
  synthetic?: boolean;
}

export interface CatalogData {
  categories: Category[];
  communities: Community[];
}
