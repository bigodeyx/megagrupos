import type { MetadataRoute } from "next";

/** The administrative area is never indexable, whatever SITE_INDEXING_ENABLED says. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
