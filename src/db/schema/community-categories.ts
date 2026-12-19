import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { categories } from "./categories.ts";
import { communities } from "./communities.ts";

/**
 * Links a community to its categories. `ageRating` is a copy of the community's rating used only
 * so that composite foreign keys keep both sides in the same general/adult scope.
 * Not yet guaranteed here (PR 2b): exactly one primary category for published communities,
 * deferrable constraints and reclassification in a single transaction.
 */
export const communityCategories = pgTable(
  "community_categories",
  {
    communityId: bigint("community_id", { mode: "number" }).notNull(),
    categoryId: bigint("category_id", { mode: "number" }).notNull(),
    ageRating: text("age_rating").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "community_categories_pkey", columns: [t.communityId, t.categoryId] }),
    foreignKey({
      name: "community_categories_community_fk",
      columns: [t.communityId, t.ageRating],
      foreignColumns: [communities.id, communities.ageRating],
    })
      .onUpdate("cascade")
      .onDelete("cascade"),
    foreignKey({
      name: "community_categories_category_fk",
      columns: [t.categoryId, t.ageRating],
      foreignColumns: [categories.id, categories.ageScope],
    }).onDelete("restrict"),
    uniqueIndex("community_categories_one_primary_idx")
      .on(t.communityId)
      .where(sql`${t.isPrimary}`),
    index("community_categories_category_idx").on(t.categoryId, t.communityId),
  ],
);
