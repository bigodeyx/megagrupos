import type { Pool, PoolClient } from "pg";
import { AGE_RATINGS, SUBMISSION_REJECTION_REASONS } from "../../src/db/schema/catalog-values.ts";
import { slugCandidates } from "../../src/domain/slug.ts";
import {
  SUBMISSION_TRANSITIONS,
  canTransition,
  type SubmissionStatus,
} from "../../src/domain/states.ts";
import { failure, success, type ServiceResult } from "../../src/services/result.ts";
import { Abort, inTransaction, withSavepoint } from "../../src/services/transaction.ts";
import { oneOf, positiveId } from "../../src/services/validation.ts";

/**
 * STRUCTURAL submission decisions: TEST FIXTURES ONLY. They write the tables directly with no
 * authorization and no human author (the "structural" actor of tests and synthetic data). They live
 * under tests/, are not exported by src/services, and refuse to run on any database whose name is not
 * a disposable test database (megagrupos_test_ + 16 hex digits). A human decision goes through
 * src/services/moderation.ts (database functions that authorize, bind and chain the decision).
 */
const MAX_CATEGORIES = 3;
const SLUG_ATTEMPTS = 50;
const SYNTHETIC_DATABASE = /^megagrupos_test_[a-f0-9]{16}$/;

export async function assertSyntheticDatabase(pool: Pool): Promise<void> {
  const result = await pool.query<{ name: string }>("SELECT current_database() AS name");
  if (!SYNTHETIC_DATABASE.test(result.rows[0]?.name ?? "")) {
    throw new Error("structural submission helpers only run on disposable test databases");
  }
}

export interface ApproveSubmissionInput {
  submissionId: number;
  /** Decided by the moderator. The submitter's proposal is never copied. */
  ageRating: string;
  categoryIds: number[];
  primaryCategoryId: number;
  /**
   * Test fixtures only. A synthetic community can be adult but is never published. Real adult
   * communities are impossible until the public activation of the adult section.
   */
  synthetic?: boolean;
}

export interface ApprovedSubmission {
  communityId: number;
  slug: string;
}

interface SubmissionRow {
  id: string;
  type: string;
  title: string;
  description: string | null;
  telegram_username: string;
  normalized_telegram_url: string;
  language: string;
  status: string;
}

async function lockSubmission(client: PoolClient, id: number): Promise<SubmissionRow | undefined> {
  const found = await client.query<SubmissionRow>(
    "SELECT * FROM submissions WHERE id = $1 FOR UPDATE",
    [id],
  );
  return found.rows[0];
}

type InsertProblem = "listed" | "taken" | "adult";

/**
 * Approves a submission atomically: locks it, creates the community as `pending` with a unique
 * slug, links the categories, records the event and marks the submission approved. Any failure
 * undoes everything. Publishing is a separate step that this service never takes.
 * If the link already has a community, the submission is marked `duplicate` instead.
 */
export async function approveSubmission(
  pool: Pool,
  input: ApproveSubmissionInput,
): Promise<ServiceResult<ApprovedSubmission>> {
  await assertSyntheticDatabase(pool);
  const id = positiveId("submissionId", input.submissionId);
  if (!id.ok) return id;
  const rating = oneOf("ageRating", input.ageRating, AGE_RATINGS);
  if (!rating.ok) return rating;
  const primary = positiveId("primaryCategoryId", input.primaryCategoryId);
  if (!primary.ok) return primary;
  const categoryIds = [...new Set(input.categoryIds)];
  for (const category of categoryIds) {
    const checked = positiveId("categoryIds", category);
    if (!checked.ok) return checked;
  }
  if (categoryIds.length === 0 || !categoryIds.includes(primary.value)) {
    return failure(
      "primary_category_required",
      "the primary category must be one of the categories",
    );
  }
  if (categoryIds.length > MAX_CATEGORIES) {
    return failure("too_many_categories", `at most ${MAX_CATEGORIES} categories`);
  }
  const synthetic = input.synthetic ?? false;
  if (rating.value === "adult" && !synthetic) {
    return failure("adult_not_allowed", "a real adult community cannot exist yet");
  }

  return inTransaction(pool, async (client) => {
    const submission = await lockSubmission(client, id.value);
    if (!submission) return failure("submission_not_found", "no such submission");
    if (!canTransition(SUBMISSION_TRANSITIONS, submission.status as SubmissionStatus, "approved")) {
      return failure("already_decided", `the submission is already ${submission.status}`);
    }

    const categories = await client.query<{ id: string; slug: string; age_scope: string }>(
      "SELECT id, slug, age_scope FROM categories WHERE id = ANY($1::bigint[])",
      [categoryIds],
    );
    if (categories.rows.length !== categoryIds.length) {
      return failure("category_not_found", "a category does not exist");
    }
    if (categories.rows.some((row) => row.age_scope !== rating.value)) {
      return failure(
        "category_scope_mismatch",
        "every category must be in the community's age scope",
      );
    }
    const primarySlug = categories.rows.find((row) => Number(row.id) === primary.value)?.slug ?? "";

    let communityId: number | undefined;
    let slug = "";
    const candidates = slugCandidates(
      submission.title,
      {
        type: submission.type === "channel" ? "channel" : "group",
        username: submission.telegram_username,
      },
      SLUG_ATTEMPTS,
    );
    for (const candidate of candidates) {
      const attempt = await withSavepoint<{ rows: { id: string }[] }, InsertProblem>(
        client,
        () =>
          client.query<{ id: string }>(
            `INSERT INTO communities (type, slug, title, description, telegram_username, normalized_telegram_url,
               language, status, age_rating, is_synthetic)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9) RETURNING id`,
            [
              submission.type,
              candidate,
              submission.title,
              submission.description,
              submission.telegram_username,
              submission.normalized_telegram_url,
              submission.language,
              rating.value,
              synthetic,
            ],
          ),
        (error) => {
          if (
            error.code === "23505" &&
            error.constraint === "communities_normalized_telegram_url_key"
          ) {
            return "listed";
          }
          if (
            error.code === "23505" &&
            (error.constraint === "communities_slug_key" ||
              error.constraint === "communities_slug_was_used")
          ) {
            return "taken";
          }
          if (error.code === "23514" && error.constraint === "communities_adult_only_synthetic") {
            return "adult";
          }
          return undefined;
        },
      );
      if (attempt.done) {
        communityId = Number((attempt.value.rows[0] as { id: string }).id);
        slug = candidate;
        break;
      }
      if (attempt.value === "adult") {
        throw new Abort("adult_not_allowed", "a real adult community cannot exist yet");
      }
      if (attempt.value === "listed") {
        // Somebody already created a community for this link: the submission is a duplicate.
        await client.query(
          "UPDATE submissions SET status = 'duplicate', reviewed_at = clock_timestamp() WHERE id = $1",
          [submission.id],
        );
        return failure("already_listed", "this link is already in the catalogue");
      }
    }
    if (communityId === undefined) {
      throw new Abort("slug_exhausted", `no free slug in ${SLUG_ATTEMPTS} attempts`);
    }

    for (const category of categoryIds) {
      await client.query(
        `INSERT INTO community_categories (community_id, category_id, age_rating, is_primary)
         VALUES ($1, $2, $3, $4)`,
        [communityId, category, rating.value, category === primary.value],
      );
    }
    await client.query(
      "INSERT INTO moderation_events (community_id, action, to_value) VALUES ($1, 'move_category', $2)",
      [communityId, primarySlug.slice(0, 120)],
    );
    await client.query(
      `UPDATE submissions SET status = 'approved', reviewed_at = clock_timestamp(), community_id = $2 WHERE id = $1`,
      [submission.id, communityId],
    );
    return success({ communityId, slug });
  });
}

async function decide(
  pool: Pool,
  submissionId: unknown,
  status: "rejected" | "duplicate" | "spam",
  reason: string | null,
): Promise<ServiceResult<{ id: number }>> {
  await assertSyntheticDatabase(pool);
  const id = positiveId("submissionId", submissionId);
  if (!id.ok) return id;
  return inTransaction(pool, async (client) => {
    const submission = await lockSubmission(client, id.value);
    if (!submission) return failure("submission_not_found", "no such submission");
    if (!canTransition(SUBMISSION_TRANSITIONS, submission.status as SubmissionStatus, status)) {
      return failure("already_decided", `the submission is already ${submission.status}`);
    }
    await client.query(
      `UPDATE submissions SET status = $2, reviewed_at = clock_timestamp(), rejection_reason = $3 WHERE id = $1`,
      [id.value, status, reason],
    );
    return success({ id: id.value });
  });
}

export async function rejectSubmission(
  pool: Pool,
  input: { submissionId: number; reason?: string | null },
): Promise<ServiceResult<{ id: number }>> {
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    const checked = oneOf("reason", input.reason, SUBMISSION_REJECTION_REASONS);
    if (!checked.ok) return checked;
    reason = checked.value;
  }
  return decide(pool, input.submissionId, "rejected", reason);
}

export function markDuplicate(
  pool: Pool,
  input: { submissionId: number },
): Promise<ServiceResult<{ id: number }>> {
  return decide(pool, input.submissionId, "duplicate", null);
}

export function markSpam(
  pool: Pool,
  input: { submissionId: number },
): Promise<ServiceResult<{ id: number }>> {
  return decide(pool, input.submissionId, "spam", null);
}
