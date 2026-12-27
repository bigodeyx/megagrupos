type Env = Record<string, string | undefined>;

export const siteConfig = {
  name: "MegaGrupos",
  locale: "pt-BR",
  domain: "megagrupos.com",
  email: "drumondeduart@gmail.com",
  /** Legal name shown in the terms and privacy pages. Only the owner can supply it. */
  operatorName: "" as string,
  homeTitle: "Grupos Telegram | Encontre Grupos e Canais — MegaGrupos",
  description:
    "Encontre grupos e canais públicos do Telegram por categoria no MegaGrupos, um diretório independente feito para o Brasil.",
} as const;

const DEFAULT_SITE_URL = "http://localhost:3000";

// Host name tokens that mark a non-public environment (split on "." and "-").
const NON_PUBLIC_TOKENS = new Set([
  "localhost",
  "local",
  "internal",
  "dev",
  "development",
  "stage",
  "staging",
  "test",
  "qa",
  "preview",
  "sandbox",
  "homolog",
]);

/** False for localhost, IP addresses and staging or test host names. */
export function isPublicHost(address: string): boolean {
  const host = new URL(address).hostname.toLowerCase();
  const isIpAddress = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
  const tokens = host.split(/[.-]/);
  return !(isIpAddress || !host.includes(".") || tokens.some((t) => NON_PUBLIC_TOKENS.has(t)));
}

/**
 * Best-effort guard against enabling indexing on a non-public deployment by mistake.
 * It complements, and never replaces, authentication and noindex on staging.
 */
function assertPublicHost(url: URL): void {
  const host = url.hostname.toLowerCase();
  if (!isPublicHost(url.href)) {
    throw new Error(
      `SITE_INDEXING_ENABLED=true is not allowed for a non-public host (${host}). ` +
        "Use it only on the public production deployment.",
    );
  }
}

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
  if (isIndexingEnabled(env)) assertPublicHost(url);
  return url.origin;
}

/** Builds an absolute URL for a site path such as "/" or "/grupos". */
export function absoluteUrl(path: string, env: Env = process.env): string {
  if (!path.startsWith("/")) {
    throw new Error(`Path must start with "/": ${path}`);
  }
  return `${getSiteUrl(env)}${path}`;
}
