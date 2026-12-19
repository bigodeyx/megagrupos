import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  pgTable,
  text,
  timestamp,
  boolean,
  unique,
} from "drizzle-orm/pg-core";
import { RESERVED_SLUGS, SLUG_MAX_LENGTH, SLUG_PATTERN } from "../reserved-slugs.ts";
import {
  AGE_RATINGS,
  COMMUNITY_STATUSES,
  COMMUNITY_TYPES,
  INDEX_POLICIES,
  TELEGRAM_URL_PREFIX,
  TELEGRAM_USERNAME_PATTERN,
  VERIFICATION_STATUSES,
  sqlList,
} from "./catalog-values.ts";

export const communities = pgTable(
  "communities",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    type: text().notNull(),
    slug: text().notNull(),
    title: text().notNull(),
    description: text(),
    telegramUsername: text("telegram_username").notNull(),
    normalizedTelegramUrl: text("normalized_telegram_url").notNull(),
    language: text().notNull().default("pt-BR"),
    status: text().notNull().default("pending"),
    ageRating: text("age_rating").notNull().default("general"),
    /** Null until a moderator confirms the age rating. Required to publish. */
    ageRatingReviewedAt: timestamp("age_rating_reviewed_at", { withTimezone: true }),
    indexPolicy: text("index_policy").notNull().default("default"),
    verificationStatus: text("verification_status").notNull().default("unknown"),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    membersCount: bigint("members_count", { mode: "number" }),
    membersCountSource: text("members_count_source"),
    membersCountAt: timestamp("members_count_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** Test fixtures only. Synthetic rows can never be published (see CHECK). */
    isSynthetic: boolean("is_synthetic").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Application-level only in 2a; a database trigger arrives with PR 2b.
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique("communities_slug_key").on(t.slug),
    unique("communities_normalized_telegram_url_key").on(t.normalizedTelegramUrl),
    unique("communities_id_age_rating_key").on(t.id, t.ageRating),
    check("communities_type_valid", sql.raw(`type IN (${sqlList(COMMUNITY_TYPES)})`)),
    check("communities_status_valid", sql.raw(`status IN (${sqlList(COMMUNITY_STATUSES)})`)),
    check("communities_age_rating_valid", sql.raw(`age_rating IN (${sqlList(AGE_RATINGS)})`)),
    check(
      "communities_index_policy_valid",
      sql.raw(`index_policy IN (${sqlList(INDEX_POLICIES)})`),
    ),
    check(
      "communities_verification_status_valid",
      sql.raw(`verification_status IN (${sqlList(VERIFICATION_STATUSES)})`),
    ),
    check(
      "communities_slug_format",
      sql.raw(`slug ~ '${SLUG_PATTERN}' AND char_length(slug) <= ${SLUG_MAX_LENGTH}`),
    ),
    check("communities_slug_not_reserved", sql.raw(`slug NOT IN (${sqlList(RESERVED_SLUGS)})`)),
    check("communities_title_length", sql`char_length(btrim(${t.title})) BETWEEN 1 AND 120`),
    check(
      "communities_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
    check(
      "communities_telegram_username_format",
      sql.raw(`telegram_username ~ '${TELEGRAM_USERNAME_PATTERN}'`),
    ),
    check(
      "communities_normalized_url_matches_username",
      sql.raw(`normalized_telegram_url = '${TELEGRAM_URL_PREFIX}' || telegram_username`),
    ),
    check("communities_language_format", sql`${t.language} ~ '^[a-z]{2,3}(-[A-Z]{2})?$'`),
    check(
      "communities_members_count_consistent",
      sql`(${t.membersCount} IS NULL AND ${t.membersCountSource} IS NULL AND ${t.membersCountAt} IS NULL)
        OR (${t.membersCount} IS NOT NULL AND ${t.membersCount} >= 0 AND ${t.membersCountSource} IS NOT NULL
            AND char_length(btrim(${t.membersCountSource})) BETWEEN 1 AND 40
            AND ${t.membersCountAt} IS NOT NULL)`,
    ),
    check(
      "communities_published_has_published_at",
      sql`${t.status} <> 'published' OR ${t.publishedAt} IS NOT NULL`,
    ),
    check(
      "communities_published_has_reviewed_age_rating",
      sql`${t.status} <> 'published' OR ${t.ageRatingReviewedAt} IS NOT NULL`,
    ),
    // Real adult communities cannot exist until public activation removes this lock.
    check("communities_adult_only_synthetic", sql`${t.ageRating} <> 'adult' OR ${t.isSynthetic}`),
    // Synthetic fixtures are never published, adult or general.
    check(
      "communities_synthetic_never_published",
      sql`NOT (${t.isSynthetic} AND ${t.status} = 'published')`,
    ),
    index("communities_general_listing_idx")
      .on(t.type, t.publishedAt.desc(), t.id.desc())
      .where(sql`${t.status} = 'published' AND ${t.ageRating} = 'general'`),
    index("communities_adult_listing_idx")
      .on(t.type, t.publishedAt.desc(), t.id.desc())
      .where(sql`${t.status} = 'published' AND ${t.ageRating} = 'adult'`),
    index("communities_moderation_queue_idx").on(t.ageRating, t.status, t.updatedAt),
  ],
);
