/**
 * Core of the data access layer (docs/STAGE-5-S5-PROPOSAL.md, 3.3, 4.3), free of framework imports so
 * it can be tested. Every page, route handler and action in the administrative application must go
 * through `requireSession()` / `requirePermission()` in ./session.ts; tests/unit/admin-routes.test.ts
 * fails if one does not.
 *
 * S5.0 ships only the skeleton: NO session resolver exists yet (login arrives in S5.1), so every
 * check answers "no". Any failure of the resolver is also "no": the layer fails closed.
 */
import { isTokenShape } from "../route-gate";

export interface VerifiedSession {
  userId: number;
  aal: 1 | 2;
}

/** Asks the database (S5.1+). Must not throw for an invalid token: it returns null. */
export type SessionResolver = (token: string) => Promise<VerifiedSession | null>;

export interface DalDependencies {
  readCookie: () => Promise<string | undefined>;
  resolve: SessionResolver | null;
  deny: () => never;
}

export function createDal({ readCookie, resolve, deny }: DalDependencies) {
  async function currentSession(): Promise<VerifiedSession | null> {
    if (resolve === null) return null;
    try {
      const token = await readCookie();
      if (!isTokenShape(token)) return null;
      return await resolve(token);
    } catch {
      return null;
    }
  }
  return {
    currentSession,
    /** Returns the session or never returns (404 for everything: no oracle about what exists). */
    async requireSession(): Promise<VerifiedSession> {
      const session = await currentSession();
      return session ?? deny();
    },
    /** Level-2 (passkey) session only; level 1 is for enrolment screens. */
    async requireFullSession(): Promise<VerifiedSession> {
      const session = await currentSession();
      return session !== null && session.aal === 2 ? session : deny();
    },
    /** S5.0: no permission can be granted yet; the permission check itself arrives with S5.2. */
    async requirePermission(permission: string): Promise<never> {
      void permission;
      return deny();
    },
  };
}
