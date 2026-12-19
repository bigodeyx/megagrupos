import { sql } from "drizzle-orm";
import { bigint, boolean, check, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";
import { CHANGE_KINDS, sqlList } from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Per-transaction bookkeeping, never history (history lives in `moderation_events`). A trigger
 * writes one row per real status or age-rating change of a community, stamped with the
 * transaction id; exactly one moderation event consumes it (`matched`) in the same transaction;
 * a deferred constraint trigger aborts the transaction if the row is still unmatched. Nothing in
 * the transaction ever deletes the row, so `SET CONSTRAINTS ... IMMEDIATE` cannot exhaust the
 * once-per-transaction guard. A row of an earlier transaction is inert and is replaced by the
 * next change of the same community and kind. See docs/STAGE-2-DELIVERY-3-PLAN.md, 14.3.2.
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
    /** Transaction that created the row; set by the trigger, never by the client. */
    txid: bigint({ mode: "number" })
      .notNull()
      .default(sql`txid_current()`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("community_change_pending_one_per_kind").on(t.communityId, t.kind),
    check("community_change_pending_kind_valid", sql.raw(`kind IN (${sqlList(CHANGE_KINDS)})`)),
    check("community_change_pending_values_differ", sql`${t.fromValue} <> ${t.toValue}`),
  ],
);
