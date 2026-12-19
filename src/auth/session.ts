import type { Pool, PoolClient } from "pg";
import { hashToken, isTokenShape } from "./tokens.ts";

/**
 * What the web application may do with a session: validate it and end it. Creating, renewing,
 * elevating or reauthenticating a session is impossible from here, by design and by privilege: only
 * the verifier process (a different database role) can.
 */
export const SESSION_IDLE_MINUTES = 30;
export const SESSION_ABSOLUTE_HOURS = 8;
export const LIMITED_SESSION_MINUTES = 15;
export const REAUTHENTICATION_MINUTES = 10;

export interface SessionInfo {
  userId: number;
  /** 1 = limited (enrollment only); 2 = passkey with user verification. */
  aal: 1 | 2;
  reauthenticatedAt: Date | null;
  expiresAt: Date;
}

type Queryable = Pool | PoolClient;

export async function validateSession(db: Queryable, token: unknown): Promise<SessionInfo | null> {
  if (!isTokenShape(token)) return null;
  const result = await db.query<{
    out_user_id: string;
    out_aal: number;
    out_reauthenticated_at: Date | null;
    out_expires_at: Date;
  }>("SELECT * FROM auth_validate_session($1)", [hashToken(token)]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    userId: Number(row.out_user_id),
    aal: row.out_aal === 2 ? 2 : 1,
    reauthenticatedAt: row.out_reauthenticated_at,
    expiresAt: row.out_expires_at,
  };
}

export async function revokeSession(db: Queryable, token: unknown): Promise<boolean> {
  if (!isTokenShape(token)) return false;
  const result = await db.query<{ revoked: boolean }>("SELECT auth_revoke_session($1) AS revoked", [
    hashToken(token),
  ]);
  return result.rows[0]?.revoked === true;
}
