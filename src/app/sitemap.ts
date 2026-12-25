import type { MetadataRoute } from "next";
import { communityPath, getCatalog, PAGE_SIZE } from "@/lib/catalog";
import { absoluteUrl, isIndexingEnabled } from "@/lib/site";

export const revalidate = 3600;

const INSTITUTIONAL = [
  "/sobre",
  "/contato",
  "/adicionar",
  "/termos",
  "/politica-de-privacidade",
] as const;

// Only canonical, indexable, publicly available pages belong here. One file holds up to 50,000
// URLs: split it (generateSitemaps) before the catalogue gets near that.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (!isIndexingEnabled()) return [];
  const catalog = getCatalog();
  const entries: MetadataRoute.Sitemap = [{ url: absoluteUrl("/") }];
  const addListing = (path: string, total: number) => {
    for (let page = 1; page <= Math.ceil(total / PAGE_SIZE); page++) {
      entries.push({ url: absoluteUrl(page === 1 ? path : `${path}/pagina/${page}`) });
    }
  };
  addListing("/grupos", (await catalog.list({ type: "group" })).length);
  addListing("/canais", (await catalog.list({ type: "channel" })).length);
  entries.push({ url: absoluteUrl("/categorias") });
  for (const category of await catalog.categories()) {
    addListing(`/categoria/${category.slug}`, category.total);
  }
  for (const community of await catalog.list()) {
    if (community.indexPolicy === "noindex") continue;
    entries.push({ url: absoluteUrl(communityPath(community)), lastModified: community.updatedAt });
  }
  return [...entries, ...INSTITUTIONAL.map((path) => ({ url: absoluteUrl(path) }))];
}
