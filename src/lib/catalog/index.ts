import { readFileSync } from "node:fs";
import published from "../../../data/catalog.json";
import { getSiteUrl, siteConfig } from "../site.ts";
import { createStaticRepository, type CatalogRepository } from "./query.ts";
import type { CatalogData, Community } from "./types.ts";
import { catalogErrors } from "./validate.ts";

export * from "./query.ts";
export * from "./types.ts";

/** CATALOG_FILE exists for the tests; neither it nor synthetic entries may reach production. */
export function loadCatalog(env: Record<string, string | undefined> = process.env): CatalogData {
  const file = env.CATALOG_FILE;
  const data: unknown = file
    ? JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"))
    : published;
  const errors = catalogErrors(data);
  if (errors.length > 0) throw new Error(`Invalid catalogue:\n${errors.slice(0, 20).join("\n")}`);
  const catalog = data as CatalogData;
  const production = new URL(getSiteUrl(env)).hostname.endsWith(siteConfig.domain);
  if (production && (file || catalog.communities.some((c) => c.synthetic))) {
    throw new Error("Test data cannot be used on the production domain.");
  }
  return catalog;
}

let repository: CatalogRepository | undefined;
export function getCatalog(): CatalogRepository {
  repository ??= createStaticRepository(loadCatalog());
  return repository;
}

export function communityPath(community: Pick<Community, "type" | "slug">): string {
  return `/${community.type === "group" ? "grupo" : "canal"}/${community.slug}`;
}

export const typeLabel = { group: "Grupo", channel: "Canal" } as const;
