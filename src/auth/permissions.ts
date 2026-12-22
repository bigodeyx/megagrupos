/**
 * The permission names catalogued by migrations 0008, 0011 and 0012 (community.publish is new in 0011, report.dismiss.grave in 0012; 'reserved' means authorized for nobody).
 * A test compares this list with the database catalog, so they cannot drift apart.
 */
export const PERMISSIONS = [
  "submission.review",
  "submission.approve",
  "community.publish",
  "community.suspend",
  "community.restore",
  "community.archive",
  "report.resolve",
  "report.resolve.grave",
  "report.dismiss.grave",
  "age.confirm",
  "age.reclassify",
  "legal_hold.release",
  "verification.record",
  "audit.read",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const isPermission = (value: unknown): value is Permission =>
  typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);

/** Scope of a resource or of a grant. `adult` is listed only so it can be refused everywhere. */
export type Scope = "general" | "adult" | "global";
