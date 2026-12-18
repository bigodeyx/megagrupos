type Env = Record<string, string | undefined>;

export const siteConfig = {
  name: "MegaGrupos",
  locale: "pt-BR",
  homeTitle: "Grupos Telegram | Encontre Grupos e Canais — MegaGrupos",
  description:
    "MegaGrupos é um buscador independente de grupos e canais públicos do Telegram para o Brasil. Em construção.",
} as const;

const DEFAULT_SITE_URL = "http://localhost:3000";

/**
 * Indexing is opt-in: only the exact value "true" enables it.
 * It must not be derived from NODE_ENV, which cannot tell staging from production.
 */
export function isIndexingEnabled(env: Env = process.env): boolean {
  return env.SITE_INDEXING_ENABLED === "true";
}

/** Returns the site origin (no trailing slash). Throws on misconfiguration. */
export function getSiteUrl(env: Env = process.env): string {
  const raw = env.NEXT_PUBLIC_SITE_URL?.trim() || DEFAULT_SITE_URL;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`NEXT_PUBLIC_SITE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("NEXT_PUBLIC_SITE_URL must use http or https.");
  }
  if (isIndexingEnabled(env) && url.protocol !== "https:") {
    throw new Error("SITE_INDEXING_ENABLED=true requires an https NEXT_PUBLIC_SITE_URL.");
  }
  return url.origin;
}

/** Builds an absolute URL for a site path such as "/" or "/grupos". */
export function absoluteUrl(path: string, env: Env = process.env): string {
  if (!path.startsWith("/")) {
    throw new Error(`Path must start with "/": ${path}`);
  }
  return `${getSiteUrl(env)}${path}`;
}
