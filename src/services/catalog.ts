import type { Pool } from "pg";
import { resolveSlug, type Scope } from "../domain/slug-resolution.ts";
import { isValidSlug } from "../domain/slug.ts";

export interface CatalogCommunity {
  id: number;
  slug: string;
  type: string;
  title: string;
  description: string | null;
  language: string;
  telegramUsername: string;
  normalizedTelegramUrl: string;
  ageRating: Scope;
}

export type FindBySlugResult =
  | { kind: "found"; community: CatalogCommunity }
  | { kind: "redirect"; to: string }
  | { kind: "gone" }
  | { kind: "not_found" };

interface Row {
  origin: "live" | "historical";
  id: string;
  slug: string;
  type: string;
  title: string;
  description: string | null;
  language: string;
  telegram_username: string;
  normalized_telegram_url: string;
  age_rating: Scope;
  status: string;
}

/**
 * Looks a slug up as a live slug and as a historical one, in ONE statement (one snapshot), and
 * lets `resolveSlug` decide. A community outside the requested age scope is indistinguishable
 * from a missing one: never a redirect, never a "gone" (pending item P1).
 * Internal service: there is no public route that calls it.
 */
export async function findBySlug(
  pool: Pool,
  input: { slug: string; scope: Scope },
): Promise<FindBySlugResult> {
  if (!isValidSlug(input.slug) || (input.scope !== "general" && input.scope !== "adult")) {
    return { kind: "not_found" };
  }
  const found = await pool.query<Row>(
    `SELECT 'live' AS origin, c.id, c.slug, c.type, c.title, c.description, c.language,
            c.telegram_username, c.normalized_telegram_url, c.age_rating, c.status
       FROM communities c WHERE c.slug = $1
     UNION ALL
     SELECT 'historical' AS origin, c.id, c.slug, c.type, c.title, c.description, c.language,
            c.telegram_username, c.normalized_telegram_url, c.age_rating, c.status
       FROM slug_redirects r JOIN communities c ON c.id = r.community_id
      WHERE r.entity_type = 'community' AND r.old_slug = $1`,
    [input.slug],
  );
  const live = found.rows.find((row) => row.origin === "live");
  const historical = found.rows.find((row) => row.origin === "historical");
  const toRef = (row: Row | undefined) =>
    row ? { slug: row.slug, scope: row.age_rating, status: row.status } : null;

  const decision = resolveSlug({
    requestedSlug: input.slug,
    routeScope: input.scope,
    live: toRef(live),
    historical: toRef(historical),
  });
  if (decision.kind === "redirect") return { kind: "redirect", to: decision.to };
  if (decision.kind === "gone") return { kind: "gone" };
  if (decision.kind === "not_found" || !live) return { kind: "not_found" };
  return {
    kind: "found",
    community: {
      id: Number(live.id),
      slug: live.slug,
      type: live.type,
      title: live.title,
      description: live.description,
      language: live.language,
      telegramUsername: live.telegram_username,
      normalizedTelegramUrl: live.normalized_telegram_url,
      ageRating: live.age_rating,
    },
  };
}
