// Access control. The only method today is a self-declaration, good for building the interface and
// NOT an age verification. A real method replaces `verifier` after the legal review.
import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { getSiteUrl } from "../site.ts";
import { ADULT_PATH, isAdultSectionEnabled, isProductionRequest } from "./config.ts";

export interface AgeVerifier {
  /** False while the method cannot be used to open the section to the public. */
  acceptableForProduction: boolean;
  isVerified(cookieValue: string | undefined): boolean;
}

export const verifier: AgeVerifier = {
  acceptableForProduction: false,
  isVerified: (value) => value === "self-declared",
};

const COOKIE = "mg_adult_gate";

/** Every page and action of the section starts here: 404 unless it is switched on. */
export async function requireAdultSection(): Promise<void> {
  const host = (await headers()).get("host");
  if (!isAdultSectionEnabled() || isProductionRequest(host)) notFound();
}

export async function hasAdultAccess(): Promise<boolean> {
  await requireAdultSection();
  return verifier.isVerified((await cookies()).get(COOKIE)?.value);
}

export async function grantAdultAccess(): Promise<void> {
  (await cookies()).set(COOKIE, "self-declared", {
    httpOnly: true,
    sameSite: "strict",
    secure: getSiteUrl().startsWith("https://"),
    path: ADULT_PATH,
  });
}

export async function revokeAdultAccess(): Promise<void> {
  (await cookies()).set(COOKIE, "", { path: ADULT_PATH, maxAge: 0 });
}
