import { bigint, index, pgTable, primaryKey, timestamp } from "drizzle-orm/pg-core";
import { categories } from "./categories.ts";
import { submissions } from "./submissions.ts";

/**
 * Categories proposed by the submitter (at most three, by trigger). There is deliberately no
 * age-scope key: the final classification belongs to moderation, and `community_categories`
 * enforces the scope when the submission is approved.
 */
export const submissionCategories = pgTable(
  "submission_categories",
  {
    submissionId: bigint("submission_id", { mode: "number" })
      .notNull()
      .references(() => submissions.id, { onDelete: "cascade" }),
    categoryId: bigint("category_id", { mode: "number" })
      .notNull()
      .references(() => categories.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "submission_categories_pkey", columns: [t.submissionId, t.categoryId] }),
    index("submission_categories_category_idx").on(t.categoryId),
  ],
);
