// Access control of the section. The method of age assurance lives in age.ts.
import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { getSiteUrl } from "../site.ts";
import { ageProvider, isAgeTokenValid, issueAgeToken } from "./age.ts";
import { ADULT_PATH, isAdultSectionEnabled, isProductionRequest } from "./config.ts";

const COOKIE = "mg_adult_gate";

/** Every page and action of the section starts here: 404 unless it is switched on. */
export async function requireAdultSection(): Promise<void> {
  const host = (await headers()).get("host");
  if (!isAdultSectionEnabled() || isProductionRequest(host)) notFound();
}

export async function hasAdultAccess(): Promise<boolean> {
  await requireAdultSection();
  return isAgeTokenValid((await cookies()).get(COOKIE)?.value, ageProvider());
}

/** Sets the cookie only when the current provider accepts what was sent. */
export async function grantAdultAccess(input: Record<string, string>): Promise<boolean> {
  const provider = ageProvider();
  if (!(await provider.verify(input))) return false;
  (await cookies()).set(COOKIE, issueAgeToken(provider), {
    maxAge: provider.ttlSeconds,
    httpOnly: true,
    sameSite: "strict",
    secure: getSiteUrl().startsWith("https://"),
    path: ADULT_PATH,
  });
  return true;
}

export async function revokeAdultAccess(): Promise<void> {
  (await cookies()).set(COOKIE, "", { path: ADULT_PATH, maxAge: 0 });
}
