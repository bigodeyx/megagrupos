import "server-only";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { readAdminConfig } from "../config";
import { sessionCookieName } from "../route-gate";
import { createDal } from "./dal-core";

/** The single place pages, handlers and actions get a session from. No resolver exists in S5.0. */
const dal = createDal({
  async readCookie() {
    const result = readAdminConfig(process.env);
    if (result.state !== "enabled") return undefined;
    return (await cookies()).get(sessionCookieName(result.config.environment))?.value;
  },
  resolve: null,
  deny: () => notFound(),
});

export const { currentSession, requireSession, requireFullSession, requirePermission } = dal;
