/**
 * Internal domain services. NOT exposed: no route, page, server action, middleware or
 * instrumentation may import this module, directly or transitively (architecture tests). They
 * will be reachable only through authenticated, authorised entry points once those exist
 * (pending items P2 and P3).
 */
export { findBySlug, type CatalogCommunity, type FindBySlugResult } from "./catalog.ts";
export { createReport, resolveReport } from "./reports.ts";
export type { CreateReportInput, ResolveReportInput, ResolvedReport } from "./reports.ts";
export type { Actor, ServiceError, ServiceErrorCode, ServiceResult } from "./result.ts";
export {
  approveSubmission,
  createSubmission,
  markDuplicate,
  markSpam,
  rejectSubmission,
} from "./submissions.ts";
export type {
  ApproveSubmissionInput,
  ApprovedSubmission,
  CreateSubmissionInput,
  SubmissionCreated,
} from "./submissions.ts";
export {
  approveSubmissionAs,
  getSubmissionForReview,
  listSubmissionsForReview,
  readAuditEvents,
  rejectSubmissionAs,
} from "./moderation.ts";
export type {
  ApprovalOutcome,
  AuditEvent,
  ModerateApproveInput,
  ModerationSession,
  ReviewItem,
} from "./moderation.ts";
export { recordVerification } from "./verification.ts";
export type { RecordVerificationInput, RecordedVerification } from "./verification.ts";
