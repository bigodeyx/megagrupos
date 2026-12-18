import type { MetadataRoute } from "next";
import { absoluteUrl, isIndexingEnabled } from "@/lib/site";

// Only canonical, indexable, publicly available pages belong here.
// Add lastModified only when a page has a real, significant change date.
export default function sitemap(): MetadataRoute.Sitemap {
  if (!isIndexingEnabled()) return [];
  return [{ url: absoluteUrl("/") }];
}
