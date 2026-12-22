import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { registerOperator, type OperatorProof } from "../../src/auth/operator.ts";
import {
  completeRoleGrant,
  openRoleGrant,
  validateRoleGrant,
} from "../../src/auth/role-operator.ts";
import { generateToken, hashToken } from "../../src/auth/tokens.ts";

/**
 * Synthetic people for the human-moderation tests: users, sessions and role assignments written the
 * way the operator tooling writes them (never by fixture shortcuts that skip a trigger). Nothing here
 * is a real account; every value is random and lives in a throwaway database.
 */
export function createModerationKit(getPool: () => Pool, prefix: string) {
  let seq = 0;
  const unique = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;
  const owner = () => getPool();

  async function rows(sql: string, params: unknown[] = []) {
    return (await owner().query(sql, params)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  async function makeUser(): Promise<number> {
    const result = await rows(
      "INSERT INTO users (email, display_name, state, activated_at) VALUES ($1, 'Teste', 'active', now()) RETURNING id",
      [`u${unique()}@example.test`],
    );
    return Number(result[0]!.id);
  }

  async function makeSession(
    userId: number,
    ttlSeconds = 8 * 3600,
    reauthAgeSeconds = 0,
  ): Promise<string> {
    const token = generateToken();
    const cred = await rows(
      "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES ($1, $2, $3, 'singleDevice', 's') RETURNING id",
      [userId, randomBytes(32), randomBytes(65)],
    );
    const challenge = await rows(
      "INSERT INTO webauthn_challenges (challenge, purpose, expires_at, consumed_at) VALUES ($1, 'login', now() + interval '2 minutes', now()) RETURNING id",
      [randomBytes(32)],
    );
    const verification = await rows(
      "INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin) VALUES ($1, 'login', 2, $2, $3, true, 'http://localhost:3000') RETURNING id",
      [userId, cred[0]!.id, challenge[0]!.id],
    );
    await owner().query(
      `INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, reauthenticated_at)
       VALUES ($1, $2, 2, 'passkey', $3, now() + make_interval(secs => $4::int), now() - make_interval(secs => $5::int))`,
      [hashToken(token), userId, verification[0]!.id, ttlSeconds, reauthAgeSeconds],
    );
    return token;
  }

  async function makeOperator(): Promise<OperatorProof> {
    const created = await registerOperator(owner(), `${prefix}-${unique()}`, "responsible");
    return { id: created.operatorId, token: created.token };
  }

  async function grant(userId: number, role: string, scope: string) {
    const opener = await makeOperator();
    const request = await openRoleGrant(owner(), { userId, role, scope, days: 30 }, opener);
    if (role === "admin" || role === "trust_safety") {
      await validateRoleGrant(owner(), request, await makeOperator());
      await validateRoleGrant(owner(), request, await makeOperator());
    }
    return completeRoleGrant(owner(), request, opener);
  }

  async function person(
    role: string,
    scope: string,
    ttlSeconds?: number,
    reauthAgeSeconds?: number,
  ) {
    const userId = await makeUser();
    const assignment = await grant(userId, role, scope);
    const token = await makeSession(userId, ttlSeconds, reauthAgeSeconds);
    return {
      userId,
      assignment,
      token,
      hash: hashToken(token),
      session: { tokenHash: hashToken(token) },
    };
  }

  return { unique, makeUser, makeSession, makeOperator, grant, person };
}
