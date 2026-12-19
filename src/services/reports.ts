import type { Pool } from "pg";
import {
  GRAVE_REPORT_REASONS,
  REPORT_REASONS,
  type MODERATION_REASON_CODES,
} from "../db/schema/catalog-values.ts";
import { REPORT_TRANSITIONS, canTransition, type ReportStatus } from "../domain/states.ts";
import { failure, success, type Actor, type ServiceResult } from "./result.ts";
import { Abort, inTransaction, pgError } from "./transaction.ts";
import { oneOf, optionalContact, optionalText, positiveId } from "./validation.ts";

type ReasonCode = (typeof MODERATION_REASON_CODES)[number];

const REPORT_TO_MODERATION_REASON: Record<(typeof REPORT_REASONS)[number], ReasonCode> = {
  dead_link: "invalid_link",
  illegal: "illegal_content",
  minors: "illegal_content",
  non_consensual_intimate: "illegal_content",
  wrong_age_rating: "adult_content",
  fraud: "policy_violation",
  spam: "spam",
  copyright: "policy_violation",
  other: "other",
};

export interface CreateReportInput {
  communityId: number;
  reason: string;
  details?: string | null;
  reporterContact?: string | null;
}

/**
 * Stores a report. Grave reasons are born under legal hold. There is no public channel for
 * reports: grave reports need a legally approved procedure first (plan, section 14.4).
 */
export async function createReport(
  pool: Pool,
  input: CreateReportInput,
): Promise<ServiceResult<{ id: number; legalHold: boolean }>> {
  const communityId = positiveId("communityId", input.communityId);
  if (!communityId.ok) return communityId;
  const reason = oneOf("reason", input.reason, REPORT_REASONS);
  if (!reason.ok) return reason;
  const details = optionalText("details", input.details, 1000);
  if (!details.ok) return details;
  const contact = optionalContact("reporterContact", input.reporterContact);
  if (!contact.ok) return contact;
  const legalHold = (GRAVE_REPORT_REASONS as readonly string[]).includes(reason.value);

  return inTransaction(pool, async (client) => {
    try {
      const inserted = await client.query<{ id: string }>(
        // legal_hold is not sent: the database assigns it from the reason (trigger), and the public
        // role has no right to write that column. `legalHold` below mirrors that rule for the caller.
        `INSERT INTO reports (community_id, reason, details, reporter_contact)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [communityId.value, reason.value, details.value, contact.value],
      );
      return success({ id: Number((inserted.rows[0] as { id: string }).id), legalHold });
    } catch (error) {
      if (pgError(error).code === "23503") {
        throw new Abort("community_not_found", "no such community");
      }
      throw error;
    }
  });
}

export interface ResolveReportInput {
  reportId: number;
  outcome: "actioned" | "dismissed";
  resolutionNote?: string | null;
  /**
   * With `actioned`, also suspends the (published) community in the same transaction, with the
   * mandatory moderation event. Without it the report is only closed.
   */
  suspendCommunity?: boolean;
}

export interface ResolvedReport {
  id: number;
  status: "actioned" | "dismissed";
  communitySuspended: boolean;
}

/** Closes a report; an `actioned` one may suspend the community atomically. */
export async function resolveReport(
  pool: Pool,
  input: ResolveReportInput,
  _actor: Actor = null,
): Promise<ServiceResult<ResolvedReport>> {
  const reportId = positiveId("reportId", input.reportId);
  if (!reportId.ok) return reportId;
  const outcome = oneOf("outcome", input.outcome, ["actioned", "dismissed"] as const);
  if (!outcome.ok) return outcome;
  const note = optionalText("resolutionNote", input.resolutionNote, 500);
  if (!note.ok) return note;
  const suspend = input.suspendCommunity ?? false;
  if (suspend && outcome.value !== "actioned") {
    return failure(
      "validation_failed",
      "only an actioned report can suspend a community",
      "suspendCommunity",
    );
  }

  return inTransaction(pool, async (client) => {
    const found = await client.query<{ status: string; community_id: string; reason: string }>(
      "SELECT status, community_id, reason FROM reports WHERE id = $1 FOR UPDATE",
      [reportId.value],
    );
    const report = found.rows[0];
    if (!report) return failure("report_not_found", "no such report");
    if (!canTransition(REPORT_TRANSITIONS, report.status as ReportStatus, outcome.value)) {
      return failure(
        "invalid_transition",
        `a ${report.status} report cannot become ${outcome.value}`,
      );
    }

    let suspended = false;
    if (suspend) {
      const community = await client.query<{ status: string }>(
        "SELECT status FROM communities WHERE id = $1 FOR UPDATE",
        [report.community_id],
      );
      if (community.rows[0]?.status !== "published") {
        throw new Abort("community_not_published", "only a published community can be suspended");
      }
      await client.query("UPDATE communities SET status = 'suspended' WHERE id = $1", [
        report.community_id,
      ]);
      await client.query(
        `INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code)
         VALUES ($1, 'suspend', 'published', 'suspended', $2)`,
        [
          report.community_id,
          REPORT_TO_MODERATION_REASON[report.reason as keyof typeof REPORT_TO_MODERATION_REASON] ??
            "other",
        ],
      );
      suspended = true;
    }
    await client.query(
      `UPDATE reports SET status = $2, resolved_at = clock_timestamp(), resolution_note = $3 WHERE id = $1`,
      [reportId.value, outcome.value, note.value],
    );
    return success({ id: reportId.value, status: outcome.value, communitySuspended: suspended });
  });
}
