import type { AgeRating } from "./states.ts";
import { isValidSlug } from "./slug.ts";

/**
 * Decides what a URL slug means, given what the database returned. Pure: the lookups (live slug,
 * historical slug) are done by the caller.
 *
 * Isolation between scopes (pending item P1): a request made on the general routes can never reach,
 * redirect to, or reveal an adult entity, and the other way around. A mismatch is `not_found`,
 * never a redirect and never a different status code that would confirm the entity exists.
 */

export type Scope = AgeRating;

/** The entity as it is **now** (current slug, current scope, current status). */
export interface EntityRef {
  slug: string;
  scope: Scope;
  status: string;
}

export type SlugResolution =
  | { kind: "found"; slug: string }
  | { kind: "redirect"; to: string; permanent: true }
  | { kind: "gone" }
  | { kind: "not_found" };

export interface SlugLookup {
  requestedSlug: string;
  /** The scope of the route being served. */
  routeScope: Scope;
  /** Entity whose live slug equals `requestedSlug`, if any. */
  live: EntityRef | null;
  /** Current state of the entity that once used `requestedSlug`, if any. */
  historical: EntityRef | null;
}

const NOT_FOUND: SlugResolution = { kind: "not_found" };

function byStatus(entity: EntityRef, onPublished: SlugResolution): SlugResolution {
  if (entity.status === "published") return onPublished;
  if (entity.status === "archived") return { kind: "gone" };
  return NOT_FOUND;
}

export function resolveSlug(lookup: SlugLookup): SlugResolution {
  const { requestedSlug, routeScope, live, historical } = lookup;
  if (!isValidSlug(requestedSlug)) return NOT_FOUND;

  if (live) {
    if (live.scope !== routeScope || live.slug !== requestedSlug) return NOT_FOUND;
    return byStatus(live, { kind: "found", slug: live.slug });
  }

  if (historical) {
    // The destination is always the *current* slug, in the *current* scope, never a chain.
    if (historical.scope !== routeScope) return NOT_FOUND;
    if (!isValidSlug(historical.slug) || historical.slug === requestedSlug) return NOT_FOUND;
    return byStatus(historical, { kind: "redirect", to: historical.slug, permanent: true });
  }

  return NOT_FOUND;
}
