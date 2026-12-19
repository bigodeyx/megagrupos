import { sql } from "drizzle-orm";
import { bigint, check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { categories } from "./categories.ts";
import { MODERATION_ACTIONS, MODERATION_REASON_CODES, sqlList } from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Append-only history of moderation decisions (UPDATE, DELETE and TRUNCATE are blocked by
 * triggers). `actorId` has no foreign key yet: the users table arrives with the admin stage.
 */
export const moderationEvents = pgTable(
  "moderation_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    communityId: bigint("community_id", { mode: "number" }).references(() => communities.id, {
      onDelete: "restrict",
    }),
    categoryId: bigint("category_id", { mode: "number" }).references(() => categories.id, {
      onDelete: "restrict",
    }),
    action: text().notNull(),
    fromValue: text("from_value"),
    toValue: text("to_value"),
    reasonCode: text("reason_code"),
    actorId: bigint("actor_id", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "moderation_events_exactly_one_target",
      sql`num_nonnulls(${t.communityId}, ${t.categoryId}) = 1`,
    ),
    check("moderation_events_action_valid", sql.raw(`action IN (${sqlList(MODERATION_ACTIONS)})`)),
    check(
      "moderation_events_reason_valid",
      sql.raw(`reason_code IS NULL OR reason_code IN (${sqlList(MODERATION_REASON_CODES)})`),
    ),
    check(
      "moderation_events_values_length",
      sql`(${t.fromValue} IS NULL OR char_length(${t.fromValue}) <= 120)
        AND (${t.toValue} IS NULL OR char_length(${t.toValue}) <= 120)`,
    ),
    index("moderation_events_community_idx").on(t.communityId, t.createdAt.desc()),
    index("moderation_events_category_idx").on(t.categoryId, t.createdAt.desc()),
  ],
);
