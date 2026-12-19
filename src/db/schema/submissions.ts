import { sql } from "drizzle-orm";
import { bigint, check, index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import {
  AGE_RATINGS,
  COMMUNITY_TYPES,
  SUBMISSION_REJECTION_REASONS,
  SUBMISSION_STATUS_VALUES,
  TELEGRAM_URL_PREFIX,
  TELEGRAM_USERNAME_PATTERN,
  sqlList,
} from "./catalog-values.ts";
import { communities } from "./communities.ts";

/**
 * Public submissions waiting for a decision. Everything here is untrusted input: the raw URL is
 * evidence only and is never displayed unescaped. No IP address, user agent or device data is
 * stored (data minimisation). `reviewedBy` has no foreign key until the users table exists.
 * Transitions, terminal immutability and the contact purge are enforced by triggers (0005).
 */
export const submissions = pgTable(
  "submissions",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    type: text().notNull(),
    title: text().notNull(),
    description: text(),
    rawTelegramUrl: text("raw_telegram_url").notNull(),
    telegramUsername: text("telegram_username").notNull(),
    normalizedTelegramUrl: text("normalized_telegram_url").notNull(),
    language: text().notNull().default("pt-BR"),
    /** A proposal by the submitter; moderation decides. */
    proposedAgeRating: text("proposed_age_rating").notNull().default("general"),
    suggestedCategoryName: text("suggested_category_name"),
    contact: text(),
    contactPurgedAt: timestamp("contact_purged_at", { withTimezone: true }),
    status: text().notNull().default("received"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedBy: bigint("reviewed_by", { mode: "number" }),
    communityId: bigint("community_id", { mode: "number" }).references(() => communities.id, {
      onDelete: "restrict",
    }),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("submissions_type_valid", sql.raw(`type IN (${sqlList(COMMUNITY_TYPES)})`)),
    check("submissions_title_length", sql`char_length(btrim(${t.title})) BETWEEN 1 AND 120`),
    check(
      "submissions_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
    check("submissions_raw_url_length", sql`char_length(${t.rawTelegramUrl}) BETWEEN 1 AND 300`),
    check(
      "submissions_telegram_username_format",
      sql.raw(`telegram_username ~ '${TELEGRAM_USERNAME_PATTERN}'`),
    ),
    check(
      "submissions_normalized_url_matches_username",
      sql.raw(`normalized_telegram_url = '${TELEGRAM_URL_PREFIX}' || telegram_username`),
    ),
    check("submissions_language_format", sql`${t.language} ~ '^[a-z]{2,3}(-[A-Z]{2})?$'`),
    check(
      "submissions_proposed_age_rating_valid",
      sql.raw(`proposed_age_rating IN (${sqlList(AGE_RATINGS)})`),
    ),
    check(
      "submissions_suggested_category_length",
      sql`${t.suggestedCategoryName} IS NULL OR char_length(btrim(${t.suggestedCategoryName})) BETWEEN 1 AND 80`,
    ),
    check(
      "submissions_contact_format",
      sql`${t.contact} IS NULL OR (char_length(${t.contact}) BETWEEN 3 AND 254 AND ${t.contact} ~ '^[^@[:space:]]+@[^@[:space:]]+$')`,
    ),
    check(
      "submissions_purged_contact_is_null",
      sql`${t.contactPurgedAt} IS NULL OR ${t.contact} IS NULL`,
    ),
    check("submissions_status_valid", sql.raw(`status IN (${sqlList(SUBMISSION_STATUS_VALUES)})`)),
    check(
      "submissions_reviewed_at_matches_status",
      sql`(${t.status} = 'received') = (${t.reviewedAt} IS NULL)`,
    ),
    check(
      "submissions_community_only_when_approved",
      sql`(${t.status} = 'approved') = (${t.communityId} IS NOT NULL)`,
    ),
    check(
      "submissions_rejection_reason_valid",
      sql.raw(
        `(status = 'rejected' AND (rejection_reason IS NULL OR rejection_reason IN (${sqlList(SUBMISSION_REJECTION_REASONS)}))) OR (status <> 'rejected' AND rejection_reason IS NULL)`,
      ),
    ),
    // At most one pending submission per link.
    uniqueIndex("submissions_one_received_per_url_idx")
      .on(t.normalizedTelegramUrl)
      .where(sql`${t.status} = 'received'`),
    index("submissions_queue_idx").on(t.status, t.createdAt),
    index("submissions_age_queue_idx").on(t.proposedAgeRating, t.status, t.createdAt),
    index("submissions_community_idx")
      .on(t.communityId)
      .where(sql`${t.communityId} IS NOT NULL`),
    index("submissions_normalized_url_idx").on(t.normalizedTelegramUrl),
  ],
);
