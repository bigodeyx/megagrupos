/** Closed value sets shared by the schema, the CHECK constraints and the tests. */
export const COMMUNITY_TYPES = ["group", "channel"] as const;
export const COMMUNITY_STATUSES = [
  "pending",
  "published",
  "rejected",
  "archived",
  "suspended",
] as const;
export const AGE_RATINGS = ["general", "adult"] as const;
export const INDEX_POLICIES = ["default", "noindex"] as const;
export const VERIFICATION_STATUSES = ["unknown", "active", "invalid"] as const;
export const CATEGORY_STATUSES = ["draft", "published", "hidden"] as const;

/** Regular (non-collectible) Telegram username, stored lowercase. See docs section 13.6. */
export const TELEGRAM_USERNAME_PATTERN = "^[a-z0-9_]{5,32}$";
export const TELEGRAM_URL_PREFIX = "https://t.me/";

export function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

export const MODERATION_ACTIONS = [
  "approve",
  "reject",
  "suspend",
  "restore",
  "archive",
  "confirm_age_rating",
  "reclassify_age",
  "move_category",
  "change_slug",
  // Decisions about a submission (S4, 0010). Never a community transition: see docs/STAGE-5-S4-0010-PROPOSAL.md.
  "submission_approve",
  "submission_reject",
  // Decisions about a report (S4, 0011). Never a community transition.
  "report_action",
  "report_dismiss",
  // Two-person and serious-report decisions (S4, 0012).
  "legal_hold_release",
  "report_grave_action",
  "report_grave_dismiss",
  "report_grave_dismiss_2p",
] as const;

export const MODERATION_REASON_CODES = [
  "policy_violation",
  "adult_content",
  "illegal_content",
  "spam",
  "duplicate",
  "invalid_link",
  "inactive",
  "owner_request",
  "other",
  // Serious report resolutions and legal hold releases (S4, 0012).
  "confirmed",
  "referred",
  "removed",
  "no_violation",
  "unverifiable",
  "already_resolved",
  "legal_review_completed",
  "order_expired",
  "misclassified",
  "retention_period_ended",
] as const;

export const SLUG_ENTITY_TYPES = ["community", "category"] as const;

export const SUBMISSION_STATUS_VALUES = [
  "received",
  "approved",
  "rejected",
  "duplicate",
  "spam",
] as const;
export const SUBMISSION_REJECTION_REASONS = [
  "policy",
  "invalid_link",
  "not_public",
  "wrong_type",
  "low_quality",
  "other",
] as const;
export const REPORT_STATUS_VALUES = ["open", "reviewing", "actioned", "dismissed"] as const;
export const REPORT_REASONS = [
  "dead_link",
  "illegal",
  "minors",
  "non_consensual_intimate",
  "wrong_age_rating",
  "fraud",
  "spam",
  "copyright",
  "other",
] as const;
/** Report reasons that always carry a legal hold (docs section 5.6). */
export const GRAVE_REPORT_REASONS = ["illegal", "minors", "non_consensual_intimate"] as const;
export const VERIFICATION_OUTCOMES = ["active", "invalid", "unknown", "error"] as const;
export const VERIFICATION_METHODS = ["manual", "format_check"] as const;
export const CHANGE_KINDS = ["status", "age_rating"] as const;
export const MAX_SUBMISSION_CATEGORIES = 3;
