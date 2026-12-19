import { sql } from "drizzle-orm";
import { bigint, check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { VERIFICATION_METHODS, VERIFICATION_OUTCOMES, sqlList } from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Append-only record of link verifications. The evidence summary is short and must not hold
 * personal data. `actorId` has no foreign key until the users table exists. No network checks
 * exist: `automated_http` is deliberately not an accepted method.
 */
export const verificationLogs = pgTable(
  "verification_logs",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    communityId: bigint("community_id", { mode: "number" })
      .notNull()
      .references(() => communities.id, { onDelete: "restrict" }),
    outcome: text().notNull(),
    method: text().notNull(),
    evidenceSummary: text("evidence_summary"),
    actorId: bigint("actor_id", { mode: "number" }),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "verification_logs_outcome_valid",
      sql.raw(`outcome IN (${sqlList(VERIFICATION_OUTCOMES)})`),
    ),
    check(
      "verification_logs_method_valid",
      sql.raw(`method IN (${sqlList(VERIFICATION_METHODS)})`),
    ),
    check(
      "verification_logs_evidence_length",
      sql`${t.evidenceSummary} IS NULL OR char_length(${t.evidenceSummary}) <= 280`,
    ),
    index("verification_logs_community_idx").on(t.communityId, t.checkedAt.desc()),
  ],
);
