// Activation switches of the adult section. It is a structure under development: it can only be
// switched on outside the public site, and indexing it is not possible at all yet.
import { getSiteUrl, isIndexingEnabled, isPublicHost, siteConfig } from "../site.ts";

type Env = Record<string, string | undefined>;

export const ADULT_PATH = "/adultos";

/**
 * True only with ADULT_SECTION_ENABLED="true" on a non-public environment. Throws, which fails the
 * build, for a combination that would publish or index the section before the legal, safety and
 * moderation reviews (docs/ADULT-STRUCTURE.md).
 */
export function isAdultSectionEnabled(env: Env = process.env): boolean {
  if (env.ADULT_INDEXING_ENABLED === "true") {
    throw new Error("ADULT_INDEXING_ENABLED=true is not allowed before the reviews are done.");
  }
  if (env.ADULT_SECTION_ENABLED !== "true") return false;
  if (isIndexingEnabled(env) || isPublicHost(getSiteUrl(env))) {
    throw new Error("ADULT_SECTION_ENABLED=true is only allowed on a non-public, unindexed site.");
  }
  return true;
}

/** Second lock: whatever the variables say, a request for the public domain gets nothing. */
export function isProductionRequest(host: string | null): boolean {
  const name = (host ?? "").toLowerCase().split(":")[0]!.replace(/\.$/, "");
  return name === siteConfig.domain || name.endsWith(`.${siteConfig.domain}`);
}
