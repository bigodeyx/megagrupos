import { sql } from "drizzle-orm";
import { bigint, boolean, check, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";
import { CHANGE_KINDS, sqlList } from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Transient bookkeeping, never history (history lives in `moderation_events`). A trigger writes
 * one row per real status or age-rating change of a community; exactly one moderation event
 * consumes it (`matched`) in the same transaction; a deferred constraint trigger deletes it at
 * COMMIT, or aborts the transaction if it is still unmatched. The table is empty outside a
 * transaction. See docs/STAGE-2-DELIVERY-3-PLAN.md, sections 14.3 and 14.3.1.
 */
export const communityChangePending = pgTable(
  "community_change_pending",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    communityId: bigint("community_id", { mode: "number" })
      .notNull()
      .references(() => communities.id, { onDelete: "restrict" }),
    kind: text().notNull(),
    fromValue: text("from_value").notNull(),
    toValue: text("to_value").notNull(),
    matched: boolean().notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("community_change_pending_one_per_kind").on(t.communityId, t.kind),
    check("community_change_pending_kind_valid", sql.raw(`kind IN (${sqlList(CHANGE_KINDS)})`)),
    check("community_change_pending_values_differ", sql`${t.fromValue} <> ${t.toValue}`),
  ],
);
