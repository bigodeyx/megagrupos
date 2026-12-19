import { COMMUNITY_STATUSES, type AGE_RATINGS } from "../db/schema/catalog-values.ts";

/**
 * State machines as data. The tables are the single source of truth in code; the database
 * triggers (PR 3b) must accept exactly the same pairs, and an integration test will compare them.
 */

export type CommunityStatus = (typeof COMMUNITY_STATUSES)[number];
export type AgeRating = (typeof AGE_RATINGS)[number];

export const SUBMISSION_STATUSES = [
  "received",
  "approved",
  "rejected",
  "duplicate",
  "spam",
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export const REPORT_STATUSES = ["open", "reviewing", "actioned", "dismissed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export type TransitionTable<S extends string> = Readonly<Record<S, readonly S[]>>;

export const COMMUNITY_TRANSITIONS: TransitionTable<CommunityStatus> = {
  pending: ["published", "rejected"],
  published: ["suspended", "archived"],
  suspended: ["published", "archived"],
  rejected: ["pending"],
  archived: ["pending"],
};

export const SUBMISSION_TRANSITIONS: TransitionTable<SubmissionStatus> = {
  received: ["approved", "rejected", "duplicate", "spam"],
  approved: [],
  rejected: [],
  duplicate: [],
  spam: [],
};

export const REPORT_TRANSITIONS: TransitionTable<ReportStatus> = {
  open: ["reviewing", "actioned", "dismissed"],
  reviewing: ["actioned", "dismissed"],
  actioned: [],
  dismissed: [],
};

export function canTransition<S extends string>(
  table: TransitionTable<S>,
  from: S,
  to: S,
): boolean {
  return table[from].includes(to);
}

export function isTerminal<S extends string>(table: TransitionTable<S>, status: S): boolean {
  return table[status].length === 0;
}

/** Every ordered pair of distinct states with whether the table allows it (used by the DB cross-check). */
export function allTransitionPairs<S extends string>(
  table: TransitionTable<S>,
): { from: S; to: S; allowed: boolean }[] {
  const states = Object.keys(table) as S[];
  return states.flatMap((from) =>
    states
      .filter((to) => to !== from)
      .map((to) => ({ from, to, allowed: canTransition(table, from, to) })),
  );
}

export type ModerationAction =
  "approve" | "reject" | "suspend" | "archive" | "restore" | "reclassify_age";

/**
 * The moderation event a community status change requires (plan, section 14.3).
 * `undefined` means the transition is not allowed.
 */
export function moderationActionForStatusChange(
  from: CommunityStatus,
  to: CommunityStatus,
): ModerationAction | undefined {
  if (!canTransition(COMMUNITY_TRANSITIONS, from, to)) return undefined;
  if (from === "pending" && to === "published") return "approve";
  if (from === "pending" && to === "rejected") return "reject";
  if (from === "published" && to === "suspended") return "suspend";
  if (to === "archived") return "archive";
  return "restore";
}

/** Any age-rating change is a `reclassify_age` event; no change needs none. */
export function moderationActionForAgeChange(
  from: AgeRating,
  to: AgeRating,
): ModerationAction | undefined {
  return from === to ? undefined : "reclassify_age";
}
