import type { Pool } from "pg";
import { failure, success, type ServiceResult } from "./result.ts";
import { pgError } from "./transaction.ts";
import { oneOf, positiveId } from "./validation.ts";
import type { ModerationSession } from "./moderation.ts";

/**
 * Human decisions on the general catalog and on general reports, and manual verifications (S4, phase
 * 0011). Like moderation.ts, every function here calls ONE database function with the HASH of a
 * session token and translates its typed errors; authorization, locks, prerequisites, the decision,
 * the event and the hash chain all happen inside the database, in one transaction. There is no actor,
 * role, permission or scope parameter, and nothing here can publish a community without the age
 * confirmation of phase 0012 (the database refuses it with MG014). Internal: no route imports it,
 * and nothing here is enabled for real use before the activation conditions of S2 to S4 are met.
 *
 * Publishing and restoring need READ COMMITTED (the default of the pool); a pool configured with a
 * stronger isolation level gets "isolation_required".
 */

const SUSPEND_REASONS = [
  "policy_violation",
  "adult_content",
  "illegal_content",
  "spam",
  "invalid_link",
  "inactive",
  "owner_request",
  "other",
] as const;
const ARCHIVE_REASONS = ["inactive", "owner_request", "policy_violation", "other"] as const;
const REPORT_OUTCOMES = ["actioned", "dismissed"] as const;
const VERIFICATION_OUTCOMES = ["active", "invalid", "unknown"] as const;
export const MAX_NOTE = 500;
export const MAX_EVIDENCE = 280;

function sessionCheck(session: ModerationSession): ServiceResult<Buffer> {
  if (!Buffer.isBuffer(session.tokenHash) || session.tokenHash.length !== 32) {
    return failure("forbidden", "authorization denied");
  }
  return success(session.tokenHash);
}

type Subject = "community" | "report";

function translate<T>(error: unknown, subject: Subject = "community"): ServiceResult<T> {
  const { code } = pgError(error);
  switch (code) {
    case "42501":
      return failure("forbidden", "authorization denied");
    case "MG001":
      return subject === "report"
        ? failure("report_not_found", "no such report")
        : failure("community_not_found", "no such community");
    case "MG002":
      return failure("already_decided", "the report is already decided");
    case "MG003":
      return failure("adult_not_supported", "adult content is not supported");
    case "MG010":
      return failure("invalid_categories", "the community needs one primary category, all general");
    case "MG011":
      return failure("synthetic_community", "a synthetic community is never published");
    case "MG012":
      return failure("invalid_transition", "the status change is not allowed");
    case "MG013":
      return failure("serious_report", "serious reports are not decided here");
    case "MG014":
      return failure("age_not_confirmed", "the age rating has not been confirmed");
    case "MG015":
      return failure("verification_invalid", "the verification of the link is invalid");
    case "MG016":
      return failure("categories_changed", "the categories changed; repeat the operation");
    case "MG017":
      return failure("serious_report_open", "a serious report is open about this community");
    case "MG018":
      return failure("isolation_required", "publishing needs READ COMMITTED");
    case "55P03":
      return failure("busy", "the record is busy; repeat the operation");
    default:
      throw error;
  }
}

/** Lock timeouts and the like are NOT hidden: callers repeat on "busy" and "categories_changed". */
async function one<T>(
  pool: Pool,
  sql: string,
  params: unknown[],
  subject: Subject = "community",
): Promise<ServiceResult<T>> {
  try {
    const result = await pool.query(sql, params);
    return success(result.rows[0] as T);
  } catch (error) {
    return translate<T>(error, subject);
  }
}

export interface CommunityDecisionResult {
  status: string;
}

/** pending -> published (permission community.publish). Refused without the age confirmation (D24). */
export async function publishCommunityAs(
  pool: Pool,
  communityId: number,
  session: ModerationSession,
): Promise<ServiceResult<CommunityDecisionResult>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("communityId", communityId);
  if (!id.ok) return id;
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_publish_community($1, $2)",
    [hash.value, id.value],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** suspended -> published only (permission community.restore, D21). */
export async function restoreCommunityAs(
  pool: Pool,
  communityId: number,
  session: ModerationSession,
): Promise<ServiceResult<CommunityDecisionResult>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("communityId", communityId);
  if (!id.ok) return id;
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_restore_community($1, $2)",
    [hash.value, id.value],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** published -> suspended. It never touches a report, its hold, its evidence or its contact (D20). */
export async function suspendCommunityAs(
  pool: Pool,
  input: { communityId: number; reason: (typeof SUSPEND_REASONS)[number] },
  session: ModerationSession,
): Promise<ServiceResult<CommunityDecisionResult>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("communityId", input.communityId);
  if (!id.ok) return id;
  const reason = oneOf("reason", input.reason, SUSPEND_REASONS);
  if (!reason.ok) return reason;
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_suspend_community($1, $2, $3)",
    [hash.value, id.value, reason.value],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** published or suspended -> archived. */
export async function archiveCommunityAs(
  pool: Pool,
  input: { communityId: number; reason: (typeof ARCHIVE_REASONS)[number] },
  session: ModerationSession,
): Promise<ServiceResult<CommunityDecisionResult>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("communityId", input.communityId);
  if (!id.ok) return id;
  const reason = oneOf("reason", input.reason, ARCHIVE_REASONS);
  if (!reason.ok) return reason;
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_archive_community($1, $2, $3)",
    [hash.value, id.value, reason.value],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** A manual verification. The time is the database's (taken after the lock); it is never a parameter. */
export async function recordVerificationAs(
  pool: Pool,
  input: {
    communityId: number;
    outcome: (typeof VERIFICATION_OUTCOMES)[number];
    evidence?: string | null;
  },
  session: ModerationSession,
): Promise<ServiceResult<{ outcome: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("communityId", input.communityId);
  if (!id.ok) return id;
  const outcome = oneOf("outcome", input.outcome, VERIFICATION_OUTCOMES);
  if (!outcome.ok) return outcome;
  const evidence = input.evidence ?? null;
  if (evidence !== null && (typeof evidence !== "string" || evidence.length > MAX_EVIDENCE)) {
    return failure(
      "validation_failed",
      `evidence is at most ${MAX_EVIDENCE} characters`,
      "evidence",
    );
  }
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_record_verification($1, $2, $3, $4)",
    [hash.value, id.value, outcome.value, evidence],
  );
  return row.ok ? success({ outcome: row.value.out_status }) : row;
}

/** A row of the report queue: NEVER carries the free text, the contact or the note. */
export interface ReportQueueItem {
  id: number;
  reason: string;
  status: string;
  createdAt: Date;
  communityId: number;
  communitySlug: string;
  communityTitle: string;
}

/**
 * The free text a third party typed in a report. It may contain personal data, links and
 * instructions aimed at whoever reads it: treat it as DATA, show it as plain text only (no HTML, no
 * autolink, no preview), and never write it to a log. The database already cut it to 300
 * characters and removed control and bidirectional characters.
 */
export interface UntrustedText {
  readonly untrusted: true;
  readonly text: string;
  readonly truncated: boolean;
}

export interface ReportDetail extends ReportQueueItem {
  details: UntrustedText;
}

interface QueueRow {
  out_id: string;
  out_reason: string;
  out_status: string;
  out_created_at: Date;
  out_community_id: string;
  out_community_slug: string;
  out_community_title: string;
}

const toQueueItem = (row: QueueRow): ReportQueueItem => ({
  id: Number(row.out_id),
  reason: row.out_reason,
  status: row.out_status,
  createdAt: row.out_created_at,
  communityId: Number(row.out_community_id),
  communitySlug: row.out_community_slug,
  communityTitle: row.out_community_title,
});

/** The queue of general reports (permission report.resolve); serious reports never appear. */
export async function listReportsForReview(
  pool: Pool,
  session: ModerationSession,
  options: { after?: number; limit?: number } = {},
): Promise<ServiceResult<ReportQueueItem[]>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  try {
    const result = await pool.query<QueueRow>("SELECT * FROM moderation_list_reports($1, $2, $3)", [
      hash.value,
      options.after ?? 0,
      options.limit ?? 50,
    ]);
    return success(result.rows.map(toQueueItem));
  } catch (error) {
    return translate(error, "report");
  }
}

export async function getReportForReview(
  pool: Pool,
  session: ModerationSession,
  reportId: number,
): Promise<ServiceResult<ReportDetail>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("reportId", reportId);
  if (!id.ok) return id;
  try {
    const result = await pool.query<
      QueueRow & { out_details: string; out_details_truncated: boolean }
    >("SELECT * FROM moderation_get_report($1, $2)", [hash.value, id.value]);
    const row = result.rows[0];
    if (!row) return failure("report_not_found", "no such report");
    return success({
      ...toQueueItem(row),
      details: { untrusted: true, text: row.out_details, truncated: row.out_details_truncated },
    });
  } catch (error) {
    return translate(error, "report");
  }
}

/** actioned or dismissed. It never suspends anything: that is suspendCommunityAs, with its own permission. */
export async function resolveReportAs(
  pool: Pool,
  input: { reportId: number; outcome: (typeof REPORT_OUTCOMES)[number]; note?: string | null },
  session: ModerationSession,
): Promise<ServiceResult<{ status: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("reportId", input.reportId);
  if (!id.ok) return id;
  const outcome = oneOf("outcome", input.outcome, REPORT_OUTCOMES);
  if (!outcome.ok) return outcome;
  const note = input.note ?? null;
  if (note !== null && (typeof note !== "string" || note.length > MAX_NOTE)) {
    return failure("validation_failed", `note is at most ${MAX_NOTE} characters`, "note");
  }
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_resolve_report($1, $2, $3, $4)",
    [hash.value, id.value, outcome.value, note],
    "report",
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}
