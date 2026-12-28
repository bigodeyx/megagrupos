// When the section may show itself. On the public site every essential condition must hold; there
// is no other lock. Elsewhere the fictitious records work with the development declaration.
import { getSiteUrl, isPublicHost } from "../site.ts";
import { acceptableForProduction, ageProvider } from "./age.ts";
import { isAdultSectionEnabled, isProductionRequest } from "./config.ts";
import { SHOWING_DEMO } from "./records.ts";
import { assertSafeDatabaseUrl } from "./store-pg.ts";

type Env = Record<string, string | undefined>;

function verifiedAge(env: Env): boolean {
  try {
    const provider = ageProvider(env.ADULT_AGE_PROVIDER);
    // The key is read again from the same environment that is being judged.
    return (
      acceptableForProduction(provider) &&
      Boolean(env.ADULT_DIDIT_API_KEY?.startsWith("sk_live_") && env.ADULT_DIDIT_WORKFLOW_ID)
    );
  } catch {
    return false;
  }
}

function safeDatabase(url: string | undefined): boolean {
  if (!url) return false;
  try {
    assertSafeDatabaseUrl(url);
    return true;
  } catch {
    return false;
  }
}

/** What is still missing before real visitors may enter. Empty means ready. */
export function launchBlockers(env: Env = process.env, demo = SHOWING_DEMO): string[] {
  const missing: [boolean, string][] = [
    [verifiedAge(env), "age verification with a live key"],
    [(env.ADULT_GATE_SECRET?.length ?? 0) >= 32, "ADULT_GATE_SECRET of 32 characters or more"],
    [safeDatabase(env.ADULT_DATABASE_URL), "report database with TLS"],
    [Boolean(env.ADULT_ALERT_BOT_TOKEN && env.ADULT_ALERT_CHAT_ID), "notice of grave reports"],
    [!demo, "at least one individually reviewed community"],
  ];
  return missing.filter(([ok]) => !ok).map(([, name]) => name);
}

let warned = false;

export function isAdultOpen(
  host: string | null,
  env: Env = process.env,
  demo = SHOWING_DEMO,
): boolean {
  if (!isAdultSectionEnabled(env)) return false;
  const published = isProductionRequest(host) || isPublicHost(getSiteUrl(env));
  // Outside the public site real records still need everything, fictitious ones nothing.
  if (!published && demo) return true;
  const missing = launchBlockers(env, demo);
  if (missing.length > 0 && !warned) {
    warned = true;
    console.warn(`Adult section closed, missing: ${missing.join("; ")}.`);
  }
  return missing.length === 0;
}
