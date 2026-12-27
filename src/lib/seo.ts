import type { Metadata } from "next";
import { absoluteUrl, isIndexingEnabled, siteConfig } from "./site.ts";

/** Metadata of one page: self-referencing canonical and complete Open Graph. */
export function pageMetadata(options: {
  title: string;
  description: string;
  path: string;
  /** Kept out of the index, links still followed. */
  noindex?: boolean;
}): Metadata {
  const { title, description, path, noindex } = options;
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      type: "website",
      siteName: siteConfig.name,
      locale: "pt_BR",
      url: path,
      title,
      description,
      images: [{ url: "/og.png", width: 1200, height: 630, alt: siteConfig.name }],
    },
    twitter: { card: "summary_large_image" },
    // A non-public environment already sends "noindex, nofollow" from the layout.
    ...(noindex && isIndexingEnabled() ? { robots: { index: false, follow: true } } : {}),
  };
}

/** A meta description: whole sentences when they fit, otherwise whole words. */
export function excerpt(text: string, max = 160): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 2);
  const sentence = head.lastIndexOf(". ");
  if (sentence >= max / 2) return head.slice(0, sentence + 1);
  return `${head.slice(0, head.lastIndexOf(" ")).replace(/[,;:.]$/, "")}...`;
}

export function breadcrumbJsonLd(trail: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}

/** JSON for a <script> element: "<" is escaped so that no text can close the element. */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
