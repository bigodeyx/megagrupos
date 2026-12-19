import { sql } from "drizzle-orm";
import { bigint, check, index, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";
import { RESERVED_SLUGS, SLUG_MAX_LENGTH, SLUG_PATTERN } from "../reserved-slugs.ts";
import { categories } from "./categories.ts";
import { SLUG_ENTITY_TYPES, sqlList } from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Historical slugs. Rows are written by a trigger when a slug changes (and may be inserted
 * directly); they are append-only, so a slug that was ever used can never be reused, even
 * after its owner is archived. Conflicts with live slugs are checked under an advisory lock.
 */
export const slugRedirects = pgTable(
  "slug_redirects",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    entityType: text("entity_type").notNull(),
    communityId: bigint("community_id", { mode: "number" }).references(() => communities.id, {
      onDelete: "restrict",
    }),
    categoryId: bigint("category_id", { mode: "number" }).references(() => categories.id, {
      onDelete: "restrict",
    }),
    oldSlug: text("old_slug").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("slug_redirects_entity_type_old_slug_key").on(t.entityType, t.oldSlug),
    check(
      "slug_redirects_entity_type_valid",
      sql.raw(`entity_type IN (${sqlList(SLUG_ENTITY_TYPES)})`),
    ),
    check(
      "slug_redirects_target_matches_type",
      sql`(${t.entityType} = 'community' AND ${t.communityId} IS NOT NULL AND ${t.categoryId} IS NULL)
        OR (${t.entityType} = 'category' AND ${t.categoryId} IS NOT NULL AND ${t.communityId} IS NULL)`,
    ),
    check(
      "slug_redirects_slug_format",
      sql.raw(`old_slug ~ '${SLUG_PATTERN}' AND char_length(old_slug) <= ${SLUG_MAX_LENGTH}`),
    ),
    check(
      "slug_redirects_slug_not_reserved",
      sql.raw(`old_slug NOT IN (${sqlList(RESERVED_SLUGS)})`),
    ),
    index("slug_redirects_community_idx").on(t.communityId),
    index("slug_redirects_category_idx").on(t.categoryId),
  ],
);
