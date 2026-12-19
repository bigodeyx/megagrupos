import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { RESERVED_SLUGS, SLUG_MAX_LENGTH, SLUG_PATTERN } from "../reserved-slugs.ts";
import { AGE_RATINGS, CATEGORY_STATUSES, INDEX_POLICIES, sqlList } from "./catalog-values.ts";

export const categories = pgTable(
  "categories",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    slug: text().notNull(),
    name: text().notNull(),
    description: text(),
    parentId: bigint("parent_id", { mode: "number" }),
    /** Which side of the general/adult separation this category belongs to. */
    ageScope: text("age_scope").notNull(),
    status: text().notNull().default("draft"),
    position: integer().notNull().default(0),
    indexPolicy: text("index_policy").notNull().default("default"),
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    h1: text(),
    introText: text("intro_text"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Application-level only in 2a; a database trigger arrives with PR 2b.
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique("categories_slug_key").on(t.slug),
    unique("categories_id_age_scope_key").on(t.id, t.ageScope),
    // A subcategory inherits the age scope of its parent, enforced by the database.
    foreignKey({
      name: "categories_parent_scope_fk",
      columns: [t.parentId, t.ageScope],
      foreignColumns: [t.id, t.ageScope],
    }).onDelete("restrict"),
    check("categories_not_own_parent", sql`${t.parentId} IS NULL OR ${t.parentId} <> ${t.id}`),
    check(
      "categories_slug_format",
      sql.raw(`slug ~ '${SLUG_PATTERN}' AND char_length(slug) <= ${SLUG_MAX_LENGTH}`),
    ),
    check("categories_slug_not_reserved", sql.raw(`slug NOT IN (${sqlList(RESERVED_SLUGS)})`)),
    check("categories_name_length", sql`char_length(btrim(${t.name})) BETWEEN 1 AND 80`),
    check(
      "categories_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 1000`,
    ),
    check("categories_age_scope_valid", sql.raw(`age_scope IN (${sqlList(AGE_RATINGS)})`)),
    check("categories_status_valid", sql.raw(`status IN (${sqlList(CATEGORY_STATUSES)})`)),
    check("categories_index_policy_valid", sql.raw(`index_policy IN (${sqlList(INDEX_POLICIES)})`)),
    check(
      "categories_meta_lengths",
      sql`(${t.metaTitle} IS NULL OR char_length(${t.metaTitle}) <= 120)
        AND (${t.metaDescription} IS NULL OR char_length(${t.metaDescription}) <= 320)
        AND (${t.h1} IS NULL OR char_length(${t.h1}) <= 120)
        AND (${t.introText} IS NULL OR char_length(${t.introText}) <= 2000)`,
    ),
    index("categories_parent_position_idx").on(t.parentId, t.position),
    index("categories_scope_status_idx").on(t.ageScope, t.status),
  ],
);
