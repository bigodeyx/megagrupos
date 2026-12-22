import type { Pool } from "pg";
import { AGE_RATINGS, COMMUNITY_TYPES } from "../db/schema/catalog-values.ts";
import { normalizeTelegramUrl } from "../domain/telegram-url.ts";
import { failure, success, type ServiceResult } from "./result.ts";
import { Abort, inTransaction, pgError } from "./transaction.ts";
import {
  language as checkLanguage,
  oneOf,
  optionalContact,
  optionalText,
  positiveId,
  requiredText,
} from "./validation.ts";

const MAX_CATEGORIES = 3;

export interface CreateSubmissionInput {
  type: string;
  title: string;
  description?: string | null;
  /** Exactly what the submitter typed. Untrusted: stored as evidence, never displayed unescaped. */
  rawTelegramUrl: string;
  language?: string;
  /** A proposal only; moderation decides. */
  proposedAgeRating?: string;
  suggestedCategoryName?: string | null;
  contact?: string | null;
  categoryIds?: number[];
}

export interface SubmissionCreated {
  id: number;
  username: string;
  normalizedUrl: string;
}

/** Validates, normalises the link and stores a submission as `received`. */
export async function createSubmission(
  pool: Pool,
  input: CreateSubmissionInput,
): Promise<ServiceResult<SubmissionCreated>> {
  const type = oneOf("type", input.type, COMMUNITY_TYPES);
  if (!type.ok) return type;
  const title = requiredText("title", input.title, 120);
  if (!title.ok) return title;
  const description = optionalText("description", input.description, 2000);
  if (!description.ok) return description;
  const lang = checkLanguage(input.language);
  if (!lang.ok) return lang;
  const proposed = oneOf("proposedAgeRating", input.proposedAgeRating ?? "general", AGE_RATINGS);
  if (!proposed.ok) return proposed;
  const suggested = optionalText("suggestedCategoryName", input.suggestedCategoryName, 80);
  if (!suggested.ok) return suggested;
  const contact = optionalContact("contact", input.contact);
  if (!contact.ok) return contact;

  const categoryIds = [...new Set(input.categoryIds ?? [])];
  for (const id of categoryIds) {
    const checked = positiveId("categoryIds", id);
    if (!checked.ok) return checked;
  }
  if (categoryIds.length > MAX_CATEGORIES) {
    return failure("too_many_categories", `at most ${MAX_CATEGORIES} categories`);
  }

  const link = normalizeTelegramUrl(input.rawTelegramUrl);
  if (!link.ok) return failure("invalid_url", link.error.message, link.error.code);
  const raw = input.rawTelegramUrl.trim();

  return inTransaction(pool, async (client) => {
    const listed = await client.query(
      "SELECT 1 FROM communities WHERE normalized_telegram_url = $1",
      [link.url],
    );
    if ((listed.rowCount ?? 0) > 0) {
      return failure("already_listed", "this link is already in the catalogue");
    }
    try {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO submissions (type, title, description, raw_telegram_url, telegram_username,
           normalized_telegram_url, language, proposed_age_rating, suggested_category_name, contact)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          type.value,
          title.value,
          description.value,
          raw,
          link.username,
          link.url,
          lang.value,
          proposed.value,
          suggested.value,
          contact.value,
        ],
      );
      const id = Number((inserted.rows[0] as { id: string }).id);
      for (const categoryId of categoryIds) {
        await client.query(
          "INSERT INTO submission_categories (submission_id, category_id) VALUES ($1, $2)",
          [id, categoryId],
        );
      }
      return success({ id, username: link.username, normalizedUrl: link.url });
    } catch (error) {
      const { code, constraint } = pgError(error);
      if (code === "23505" && constraint === "submissions_one_received_per_url_idx") {
        throw new Abort("duplicate_pending", "a submission for this link is already waiting");
      }
      if (code === "23503") {
        throw new Abort("category_not_found", "a proposed category does not exist");
      }
      if (code === "23514" && constraint === "submission_categories_max_three") {
        throw new Abort("too_many_categories", `at most ${MAX_CATEGORIES} categories`);
      }
      throw error;
    }
  });
}
