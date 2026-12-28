// Activation switches of the adult section. Switching it on shows content only when the
// conditions of launch.ts hold, and it is never indexed.
import { siteConfig } from "../site.ts";

type Env = Record<string, string | undefined>;

export const ADULT_PATH = "/adultos";

/** The owner's switch. Throws, which fails the build, for any attempt to index the section. */
export function isAdultSectionEnabled(env: Env = process.env): boolean {
  if (env.ADULT_INDEXING_ENABLED === "true") {
    throw new Error("ADULT_INDEXING_ENABLED=true is not allowed before the reviews are done.");
  }
  return env.ADULT_SECTION_ENABLED === "true";
}

/** A request for the public domain is judged as public, whatever the variables say. */
export function isProductionRequest(host: string | null): boolean {
  const name = (host ?? "").toLowerCase().split(":")[0]!.replace(/\.$/, "");
  return name === siteConfig.domain || name.endsWith(`.${siteConfig.domain}`);
}
