import type { Pool } from "pg";
import { failure, success, type ServiceResult } from "./result.ts";
import { pgError } from "./transaction.ts";
import { oneOf, positiveId } from "./validation.ts";
import type { ModerationSession } from "./moderation.ts";
import type { ReportDetail, ReportQueueItem, UntrustedText } from "./catalog-moderation.ts";

/**
 * Two-person decisions and serious reports (S4, phase 0012). Like moderation.ts and
 * catalog-moderation.ts, every function here calls ONE database function with the HASH of a session
 * token and translates its typed errors. The approval request, its single use, the authorization of
 * the second person, the real change, the event and the hash chain all happen inside the database;
 * this module can neither widen nor skip any of it. There is no actor, role, permission, scope or
 * second-person parameter anywhere. Internal: no route imports it, and nothing here is enabled for
 * real use before the activation conditions of S2 to S4 and of this phase are met (two real
 * trust_safety people, a legal custodian, a written procedure).
 *
 * The legal review of a release is an OPAQUE reference registered by operators (legal-operator.ts):
 * no document, name, case number or free text passes through here.
 */

const RELEASE_REASONS = [
  "legal_review_completed",
  "order_expired",
  "misclassified",
  "retention_period_ended",
] as const;
const DISMISS_REASONS = ["no_violation", "duplicate", "unverifiable", "already_resolved"] as const;
const ACTION_REASONS = ["confirmed", "referred", "removed"] as const;
const REF_PATTERN = /^LR-[0-9A-F]{20}$/;
export const MAX_NOTE = 500;

export type ApprovalPermission = "age.confirm" | "legal_hold.release" | "report.dismiss.grave";

function sessionCheck(session: ModerationSession): ServiceResult<Buffer> {
  if (!Buffer.isBuffer(session.tokenHash) || session.tokenHash.length !== 32) {
    return failure("forbidden", "authorization denied");
  }
  return success(session.tokenHash);
}

function translate<T>(error: unknown): ServiceResult<T> {
  const { code } = pgError(error);
  switch (code) {
    case "42501":
      return failure("forbidden", "authorization denied");
    case "MG001":
      return failure("report_not_found", "no such resource");
    case "MG002":
      return failure("already_decided", "the report is already decided");
    case "MG018":
      return failure("isolation_required", "approvals need READ COMMITTED");
    case "MG019":
      return failure("approval_not_found", "no such approval request");
    case "MG020":
      return failure("approval_not_open", "the approval request is not open");
    case "MG021":
      return failure("same_person", "the second approval must come from another person");
    case "MG022":
      return failure("first_approver_not_enabled", "the first approver is no longer enabled");
    case "MG023":
      return failure("state_changed", "the state of the target changed; open a new request");
    case "MG024":
      return failure("already_confirmed", "the age rating is already confirmed");
    case "MG025":
      return failure("report_not_eligible", "the target is not in the conditions of this decision");
    case "MG026":
      return failure("approval_already_open", "an approval request is already open for the target");
    case "MG027":
      return failure(
        "second_approval_required",
        "this dismissal needs the second approval of report.dismiss.grave",
      );
    case "MG028":
      return failure("legal_review_insufficient", "the legal review is missing or insufficient");
    case "MG029":
      return failure("preservation_in_force", "a preservation obligation is in force");
    case "55P03":
      return failure("busy", "the record is busy; repeat the operation");
    default:
      throw error;
  }
}

async function one<T>(pool: Pool, sql: string, params: unknown[]): Promise<ServiceResult<T>> {
  try {
    const result = await pool.query(sql, params);
    return success(result.rows[0] as T);
  } catch (error) {
    return translate<T>(error);
  }
}

export interface ApprovalOpened {
  requestId: number;
  expiresAt: Date;
}

export type ApprovalInput =
  | { permission: "age.confirm"; communityId: number }
  | {
      permission: "legal_hold.release";
      reportId: number;
      reason: (typeof RELEASE_REASONS)[number];
      legalReviewRef: string;
    }
  | {
      permission: "report.dismiss.grave";
      reportId: number;
      reason: (typeof DISMISS_REASONS)[number];
    };

/** The first person (A) asks for a decision of two people. It decides nothing yet. */
export async function openApprovalAs(
  pool: Pool,
  input: ApprovalInput,
  session: ModerationSession,
): Promise<ServiceResult<ApprovalOpened>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  let targetId: number;
  let reason: string | null = null;
  let ref: string | null = null;
  if (input.permission === "age.confirm") {
    const id = positiveId("communityId", input.communityId);
    if (!id.ok) return id;
    targetId = id.value;
  } else {
    const id = positiveId("reportId", input.reportId);
    if (!id.ok) return id;
    targetId = id.value;
    const r = oneOf(
      "reason",
      input.reason,
      input.permission === "legal_hold.release" ? RELEASE_REASONS : DISMISS_REASONS,
    );
    if (!r.ok) return r;
    reason = r.value;
    if (input.permission === "legal_hold.release") {
      if (typeof input.legalReviewRef !== "string" || !REF_PATTERN.test(input.legalReviewRef)) {
        return failure("validation_failed", "legalReviewRef is an opaque LR- reference", "ref");
      }
      ref = input.legalReviewRef;
    }
  }
  const row = await one<{ out_request_id: string; out_expires_at: Date }>(
    pool,
    "SELECT * FROM moderation_open_approval($1, $2, $3, $4, $5)",
    [hash.value, input.permission, targetId, reason, ref],
  );
  return row.ok
    ? success({ requestId: Number(row.value.out_request_id), expiresAt: row.value.out_expires_at })
    : row;
}

/** Only the person who opened the request can cancel it. */
export async function cancelApprovalAs(
  pool: Pool,
  requestId: number,
  session: ModerationSession,
): Promise<ServiceResult<{ status: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("requestId", requestId);
  if (!id.ok) return id;
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_cancel_approval($1, $2)",
    [hash.value, id.value],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** What is asked, about what, by whom (a pseudonym) and until when. Never free text or a contact. */
export interface ApprovalView {
  id: number;
  permission: string;
  targetKind: string;
  targetId: number;
  action: string;
  reasonCode: string | null;
  openedBy: number;
  openedAt: Date;
  expiresAt: Date;
  state: string;
  mine: boolean;
}

interface ApprovalRow {
  out_id: string;
  out_permission: string;
  out_target_kind: string;
  out_target_id: string;
  out_action: string;
  out_reason_code: string | null;
  out_opened_by: string;
  out_opened_at: Date;
  out_expires_at: Date;
  out_state: string;
  out_mine: boolean;
}

const toApproval = (row: ApprovalRow): ApprovalView => ({
  id: Number(row.out_id),
  permission: row.out_permission,
  targetKind: row.out_target_kind,
  targetId: Number(row.out_target_id),
  action: row.out_action,
  reasonCode: row.out_reason_code,
  openedBy: Number(row.out_opened_by),
  openedAt: row.out_opened_at,
  expiresAt: row.out_expires_at,
  state: row.out_state,
  mine: row.out_mine,
});

export async function getApprovalAs(
  pool: Pool,
  requestId: number,
  session: ModerationSession,
): Promise<ServiceResult<ApprovalView>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("requestId", requestId);
  if (!id.ok) return id;
  const row = await one<ApprovalRow>(pool, "SELECT * FROM moderation_get_approval($1, $2)", [
    hash.value,
    id.value,
  ]);
  return row.ok ? success(toApproval(row.value)) : row;
}

export async function listApprovalsAs(
  pool: Pool,
  session: ModerationSession,
  options: { after?: number; limit?: number } = {},
): Promise<ServiceResult<ApprovalView[]>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  try {
    const result = await pool.query<ApprovalRow>(
      "SELECT * FROM moderation_list_approvals($1, $2, $3)",
      [hash.value, options.after ?? 0, options.limit ?? 50],
    );
    return success(result.rows.map(toApproval));
  } catch (error) {
    return translate(error);
  }
}

async function complete(
  pool: Pool,
  fn:
    | "moderation_confirm_age_rating"
    | "moderation_release_legal_hold"
    | "moderation_dismiss_grave_report",
  requestId: number,
  session: ModerationSession,
): Promise<ServiceResult<{ status: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("requestId", requestId);
  if (!id.ok) return id;
  const row = await one<{ out_status: string }>(pool, `SELECT * FROM ${fn}($1, $2)`, [
    hash.value,
    id.value,
  ]);
  return row.ok ? success({ status: row.value.out_status }) : row;
}

/** B completes an age.confirm request: sets the confirmation mark once; publishing stays separate. */
export const confirmAgeRatingAs = (pool: Pool, requestId: number, session: ModerationSession) =>
  complete(pool, "moderation_confirm_age_rating", requestId, session);

/** B completes a legal_hold.release request. */
export const releaseLegalHoldAs = (pool: Pool, requestId: number, session: ModerationSession) =>
  complete(pool, "moderation_release_legal_hold", requestId, session);

/** B completes a report.dismiss.grave request (minors / non_consensual_intimate). */
export const dismissGraveReportAs = (pool: Pool, requestId: number, session: ModerationSession) =>
  complete(pool, "moderation_dismiss_grave_report", requestId, session);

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

/** The queue of serious reports (permission report.resolve.grave): never free text nor contact. */
export async function listGraveReportsForReview(
  pool: Pool,
  session: ModerationSession,
  options: { after?: number; limit?: number } = {},
): Promise<ServiceResult<ReportQueueItem[]>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  try {
    const result = await pool.query<QueueRow>(
      "SELECT * FROM moderation_list_grave_reports($1, $2, $3)",
      [hash.value, options.after ?? 0, options.limit ?? 50],
    );
    return success(result.rows.map(toQueueItem));
  } catch (error) {
    return translate(error);
  }
}

export async function getGraveReportForReview(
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
    >("SELECT * FROM moderation_get_grave_report($1, $2)", [hash.value, id.value]);
    const row = result.rows[0];
    if (!row) return failure("report_not_found", "no such report");
    const details: UntrustedText = {
      untrusted: true,
      text: row.out_details,
      truncated: row.out_details_truncated,
    };
    return success({ ...toQueueItem(row), details });
  } catch (error) {
    return translate(error);
  }
}

/**
 * One person resolves a serious report: actioned (any serious reason) or dismissed (illegal only).
 * Dismissing minors / non_consensual_intimate returns "second_approval_required": its only path is
 * openApprovalAs with report.dismiss.grave. Resolving NEVER releases the legal hold.
 */
export async function resolveGraveReportAs(
  pool: Pool,
  input: {
    reportId: number;
    outcome: "actioned" | "dismissed";
    reason: (typeof ACTION_REASONS)[number] | (typeof DISMISS_REASONS)[number];
    note?: string | null;
  },
  session: ModerationSession,
): Promise<ServiceResult<{ status: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("reportId", input.reportId);
  if (!id.ok) return id;
  const outcome = oneOf("outcome", input.outcome, ["actioned", "dismissed"] as const);
  if (!outcome.ok) return outcome;
  const reason = oneOf("reason", input.reason, [...ACTION_REASONS, ...DISMISS_REASONS] as const);
  if (!reason.ok) return reason;
  const note = input.note ?? null;
  if (note !== null && (typeof note !== "string" || note.length > MAX_NOTE)) {
    return failure("validation_failed", `note is at most ${MAX_NOTE} characters`, "note");
  }
  const row = await one<{ out_status: string }>(
    pool,
    "SELECT * FROM moderation_resolve_grave_report($1, $2, $3, $4, $5)",
    [hash.value, id.value, outcome.value, reason.value, note],
  );
  return row.ok ? success({ status: row.value.out_status }) : row;
}
