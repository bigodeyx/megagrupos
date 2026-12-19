import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import {
  GRAVE_REPORT_REASONS,
  REPORT_REASONS,
  REPORT_STATUS_VALUES,
  sqlList,
} from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Reports about a community. Structure only: no public reporting channel exists, and grave
 * reasons need a legally approved procedure first (docs section 14.4). `details` is free text,
 * never shown publicly. Grave reasons are born under `legal_hold`; no purge function touches them.
 */
export const reports = pgTable(
  "reports",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    communityId: bigint("community_id", { mode: "number" })
      .notNull()
      .references(() => communities.id, { onDelete: "restrict" }),
    reason: text().notNull(),
    details: text(),
    reporterContact: text("reporter_contact"),
    reporterContactPurgedAt: timestamp("reporter_contact_purged_at", { withTimezone: true }),
    status: text().notNull().default("open"),
    resolutionNote: text("resolution_note"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    legalHold: boolean("legal_hold").notNull().default(false),
    reviewedBy: bigint("reviewed_by", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("reports_reason_valid", sql.raw(`reason IN (${sqlList(REPORT_REASONS)})`)),
    check("reports_details_length", sql`${t.details} IS NULL OR char_length(${t.details}) <= 1000`),
    check(
      "reports_contact_format",
      sql`${t.reporterContact} IS NULL OR (char_length(${t.reporterContact}) BETWEEN 3 AND 254 AND ${t.reporterContact} ~ '^[^@[:space:]]+@[^@[:space:]]+$')`,
    ),
    check(
      "reports_purged_contact_is_null",
      sql`${t.reporterContactPurgedAt} IS NULL OR ${t.reporterContact} IS NULL`,
    ),
    check("reports_status_valid", sql.raw(`status IN (${sqlList(REPORT_STATUS_VALUES)})`)),
    check(
      "reports_resolution_note_length",
      sql`${t.resolutionNote} IS NULL OR char_length(${t.resolutionNote}) <= 500`,
    ),
    check(
      "reports_resolved_at_matches_status",
      sql`(${t.status} IN ('actioned', 'dismissed')) = (${t.resolvedAt} IS NOT NULL)`,
    ),
    check(
      "reports_grave_reason_has_legal_hold",
      sql.raw(`reason NOT IN (${sqlList(GRAVE_REPORT_REASONS)}) OR legal_hold`),
    ),
    index("reports_queue_idx").on(t.status, t.createdAt),
    index("reports_community_idx").on(t.communityId, t.status),
    index("reports_grave_open_idx")
      .on(t.createdAt)
      .where(
        sql.raw(`reason IN (${sqlList(GRAVE_REPORT_REASONS)}) AND status IN ('open', 'reviewing')`),
      ),
  ],
);
