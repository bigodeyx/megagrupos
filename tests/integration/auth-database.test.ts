import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import { hashToken, generateToken } from "../../src/auth/tokens.ts";
import {
  approveRecovery,
  assertOperatorEnvironment,
  cancelRecovery,
  completeRecovery,
  openRecovery,
  registerOperator,
  revokeOperator,
  type OperatorKind,
  type OperatorProof,
} from "../../src/auth/operator.ts";
import {
  ageRecoveryRequestForTest,
  createDisposableDatabase,
  type DisposableDatabase,
} from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// Stage S2 at the database level, with REAL PostgreSQL logins: the web application role, the public
// role, the verifier role and a plain login. Fixtures are written by the owner connection; every
// "must be refused" statement is sent by a login that is a plain member of the role under test.
let disposable: DisposableDatabase;
let enabled = false;
let adminLogin: LoginRole;
let publicLogin: LoginRole;
let verifierLogin: LoginRole;
let plainLogin: LoginRole;
const owner = () => disposable.pool;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  enabled = await canCreateRoles(disposable.pool);
  if (!enabled) return;
  adminLogin = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_admin");
  publicLogin = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public");
  verifierLogin = await createLoginRole(
    disposable.pool,
    disposable.name,
    "megagrupos_auth_verifier",
  );
  plainLogin = await createLoginRole(disposable.pool, disposable.name, null);
  await owner().query(
    "INSERT INTO auth_config (id, rp_id, origins) VALUES (1, 'localhost', ARRAY['http://localhost:3000'])",
  );
});
afterAll(async () => {
  for (const login of [adminLogin, publicLogin, verifierLogin, plainLogin]) await login?.drop();
  await disposable.drop();
});

async function code(pool: Pool, sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await pool.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}
async function rows(pool: Pool, sql: string, params: unknown[] = []) {
  return (await pool.query(sql, params)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const one = async (sql: string, params: unknown[] = []) => (await rows(owner(), sql, params))[0]!;

let seq = 0;
const unique = () =>
  `${Date.now().toString(36)}${(seq++).toString(36)}${randomBytes(3).toString("hex")}`;

// ---- fixtures (owner connection) -------------------------------------------------------------
interface Fixture {
  userId: number;
  credentialRow: number;
  credentialId: Buffer;
}
async function makeUser(
  state: "active" | "invited" | "recovering" | "disabled" = "active",
  withCredential = true,
): Promise<Fixture> {
  const user = await one(
    "INSERT INTO users (email, display_name, state, activated_at, disabled_at) VALUES ($1, 'Teste', $2, CASE WHEN $2 = 'active' THEN now() END, CASE WHEN $2 = 'disabled' THEN now() END) RETURNING id",
    [`u${unique()}@example.test`, state],
  );
  const credentialId = randomBytes(32);
  let credentialRow = 0;
  if (withCredential) {
    credentialRow = Number(
      (
        await one(
          "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES ($1, $2, $3, 'singleDevice', 'k') RETURNING id",
          [user.id, credentialId, randomBytes(65)],
        )
      ).id,
    );
  }
  return { userId: Number(user.id), credentialRow, credentialId };
}
async function makeTotp(userId: number, lastStep = 0) {
  await owner().query(
    "INSERT INTO totp_factors (user_id, secret_enc, confirmed_at, last_step) VALUES ($1, $2, now(), $3)",
    [userId, randomBytes(48), lastStep],
  );
}
/** Inserts a session the way the verifier would have, with its recorded verification. */
async function makeSession(
  userId: number,
  options: { aal?: 1 | 2; reauthenticatedMinutesAgo?: number | null } = {},
) {
  const aal = options.aal ?? 2;
  const token = generateToken();
  const kind = aal === 2 ? "login" : "totp";
  let verification;
  if (aal === 2) {
    const cred = await one(
      "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES ($1, $2, $3, 'singleDevice', 's') RETURNING id",
      [userId, randomBytes(32), randomBytes(65)],
    );
    const challenge = await one(
      "INSERT INTO webauthn_challenges (challenge, purpose, expires_at, consumed_at) VALUES ($1, 'login', now() + interval '2 minutes', now()) RETURNING id",
      [randomBytes(32)],
    );
    verification = await one(
      "INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin) VALUES ($1, 'login', 2, $2, $3, true, 'http://localhost:3000') RETURNING id",
      [userId, cred.id, challenge.id],
    );
  } else {
    verification = await one(
      `INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES ($1, '${kind}', 1, false) RETURNING id`,
      [userId],
    );
  }
  const minutes =
    options.reauthenticatedMinutesAgo === undefined ? 0 : options.reauthenticatedMinutesAgo;
  const session = await one(
    `INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, reauthenticated_at)
     VALUES ($1, $2, $3, $4, $5, now() + ${aal === 2 ? "interval '8 hours'" : "interval '15 minutes'"},
             CASE WHEN $6::int IS NULL THEN NULL ELSE now() - make_interval(mins => $6::int) END) RETURNING id`,
    [
      hashToken(token),
      userId,
      aal,
      aal === 2 ? "passkey" : "totp",
      verification.id,
      aal === 2 ? minutes : null,
    ],
  );
  return { token, hash: hashToken(token), id: Number(session.id) };
}
const counts = async () =>
  one(
    "SELECT (SELECT count(*) FROM sessions)::int AS s, (SELECT count(*) FROM login_verifications)::int AS v, (SELECT count(*) FROM webauthn_credentials)::int AS c, (SELECT count(*) FROM auth_events)::int AS e",
  );

// ---- verifier-side helpers --------------------------------------------------------------------
async function issueLogin(): Promise<{ challengeId: number; challenge: Buffer }> {
  const challenge = randomBytes(32);
  const id = (
    await rows(
      verifierLogin.pool,
      "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL) AS id",
      [challenge],
    )
  )[0]!.id;
  const consumed = await rows(
    verifierLogin.pool,
    "SELECT * FROM auth_verifier_consume_challenge($1, 'login')",
    [challenge],
  );
  expect(consumed).toHaveLength(1);
  expect(String(consumed[0]!.out_id)).toBe(String(id));
  return { challengeId: Number(id), challenge };
}
async function completeLogin(
  challengeId: number,
  credentialRow: number,
  options: {
    uv?: boolean;
    origin?: string | null;
    count?: number;
    token?: string;
    hash?: Buffer;
  } = {},
) {
  const token = options.token ?? generateToken();
  const result = await rows(
    verifierLogin.pool,
    "SELECT * FROM auth_verifier_complete_login($1, $2, $3, $4, $5, $6)",
    [
      challengeId,
      credentialRow,
      options.uv ?? true,
      options.origin === undefined ? "http://localhost:3000" : options.origin,
      options.count ?? 0,
      options.hash ?? hashToken(token),
    ],
  );
  return {
    status: String(result[0]!.out_status),
    sessionId: result[0]!.out_session_id as string | null,
    token,
  };
}
async function validate(token: string) {
  return rows(adminLogin.pool, "SELECT * FROM auth_validate_session($1)", [hashToken(token)]);
}

const AUTH_TABLES = [
  "users",
  "role_assignments",
  "auth_config",
  "webauthn_credentials",
  "webauthn_challenges",
  "login_verifications",
  "sessions",
  "totp_factors",
  "recovery_codes",
  "invitations",
  "recovery_requests",
  "recovery_approvals",
  "auth_events",
  // Stage S3
  "rbac_roles",
  "rbac_permissions",
  "rbac_role_permissions",
  "rbac_role_scopes",
  "role_grant_requests",
  "role_grant_approvals",
];

describe("setup", () => {
  it("has throwaway logins (needs a connection that can create roles)", (context) => {
    if (!enabled) context.skip();
    expect(verifierLogin.name).toMatch(/^megagrupos_t_login_/);
  });
});

describe("who can do what (privilege matrix, real logins)", () => {
  it("no application, public, verifier or plain login has any privilege on any identity table or column", async (context) => {
    if (!enabled) return context.skip();
    for (const login of [adminLogin, publicLogin, verifierLogin, plainLogin]) {
      for (const table of AUTH_TABLES) {
        for (const privilege of [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER",
        ]) {
          const ok = (
            await rows(owner(), "SELECT has_table_privilege($1, $2, $3) AS ok", [
              login.name,
              table,
              privilege,
            ])
          )[0]!.ok;
          expect(ok, `${login.name} ${privilege} ${table}`).toBe(false);
        }
        const anyColumn = (
          await rows(
            owner(),
            "SELECT has_any_column_privilege($1, $2, 'SELECT,INSERT,UPDATE,REFERENCES') AS ok",
            [login.name, table],
          )
        )[0]!.ok;
        expect(anyColumn, `${login.name} column ${table}`).toBe(false);
        expect(["42501", "42P01"], `${login.name} reads ${table}`).toContain(
          await code(login.pool, `SELECT * FROM ${table} LIMIT 1`),
        );
      }
    }
  });

  it("EXECUTE: the web application can only validate and end a session; the verifier only runs auth_verifier_*; nobody else runs anything", async (context) => {
    if (!enabled) return context.skip();
    const functions = await rows(
      owner(),
      "SELECT p.oid::regprocedure::text AS sig, p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\\_%' ORDER BY 1",
    );
    expect(functions.length).toBeGreaterThan(20);
    const allowed = (login: LoginRole, name: string) => {
      if (login === adminLogin)
        return ["auth_validate_session", "auth_revoke_session", "auth_check_permission"].includes(
          name,
        );
      if (login === verifierLogin) return name.startsWith("auth_verifier_");
      return false;
    };
    for (const login of [adminLogin, publicLogin, verifierLogin, plainLogin]) {
      for (const fn of functions) {
        const ok = (
          await rows(
            owner(),
            "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok",
            [login.name, fn.sig],
          )
        )[0]!.ok;
        expect(ok, `${login.name} ${fn.sig}`).toBe(allowed(login, String(fn.proname)));
      }
    }
  });

  it("every auth function is owned by the definer, runs with the owner's rights and pins its search_path", async (context) => {
    if (!enabled) return context.skip();
    const bad = await rows(
      owner(),
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\\_%'
          AND (pg_get_userbyid(p.proowner) <> 'megagrupos_definer' OR NOT p.prosecdef
               OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=pg_catalog, public, pg_temp'))`,
    );
    expect(bad).toEqual([]);
  });

  it("the verifier role is NOLOGIN in the migration, unprivileged, and has no membership in either direction", async (context) => {
    if (!enabled) return context.skip();
    const role = await one(
      "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = 'megagrupos_auth_verifier'",
    );
    expect(Object.values(role)).toEqual([false, false, false, false, false, false]);
    expect(
      await rows(
        owner(),
        "SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE g.rolname = 'megagrupos_auth_verifier' AND u.rolname NOT LIKE 'megagrupos\\_t\\_login\\_%'",
      ),
    ).toEqual([]);
  });
});

describe("a compromised web application role cannot forge or elevate a session", () => {
  const attempts = (fixtureUser: number, sessionId: number) => [
    "INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at) VALUES (decode(repeat('ab', 32), 'hex'), 1, 2, 'passkey', 1, now() + interval '1 hour')",
    `UPDATE sessions SET revoked_at = NULL, aal = 2, reauthenticated_at = now(), expires_at = now() + interval '7 hours' WHERE id = ${sessionId}`,
    `UPDATE users SET state = 'active' WHERE id = ${fixtureUser}`,
    "INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES (1, 'totp', 1, false)",
    "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES (1, decode(repeat('cd', 32), 'hex'), decode(repeat('ef', 40), 'hex'), 'singleDevice', 'x')",
    "INSERT INTO auth_events (kind) VALUES ('login_verified')",
    "DELETE FROM auth_events",
    "TRUNCATE auth_events",
    "TRUNCATE sessions CASCADE",
    "ALTER TABLE sessions DISABLE TRIGGER ALL",
    "DROP TRIGGER sessions_match_verification ON sessions",
    "CREATE OR REPLACE FUNCTION auth_validate_session(bytea) RETURNS TABLE (a bigint, b smallint, c timestamptz, d timestamptz) LANGUAGE sql AS 'SELECT 1::bigint, 2::smallint, now(), now()'",
    "DROP FUNCTION auth_validate_session(bytea)",
    "ALTER FUNCTION auth_validate_session(bytea) OWNER TO CURRENT_USER",
    "ALTER FUNCTION auth_validate_session(bytea) SET search_path = public",
    "CREATE FUNCTION auth_fake() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    "SET ROLE megagrupos_auth_verifier",
    "SET ROLE megagrupos_definer",
    "SET SESSION AUTHORIZATION postgres",
    "ALTER ROLE CURRENT_USER BYPASSRLS",
    "GRANT megagrupos_auth_verifier TO CURRENT_USER",
    "SELECT auth_resolve_session(decode(repeat('ab', 32), 'hex'), 1::smallint, 0, true, true)",
    "SELECT auth_record_event('login_verified', 1, NULL, NULL, '{}'::jsonb)",
    "SELECT auth_revoke_user_everything(1, 'x')",
    "SELECT auth_try_activate(1)",
    "SELECT auth_is_locked(1)",
  ];

  for (const [name, login] of [
    ["megagrupos_app_admin", () => adminLogin],
    ["megagrupos_app_public", () => publicLogin],
    ["a plain login", () => plainLogin],
  ] as const) {
    it(`${name}: every forgery, tampering and elevation attempt is refused, and nothing changes`, async (context) => {
      if (!enabled) return context.skip();
      const victim = await makeUser();
      const session = await makeSession(victim.userId, { aal: 1 });
      const before = await counts();
      for (const statement of attempts(victim.userId, session.id)) {
        const result = await code(login().pool, statement);
        expect(["42501", "42P01", "3F000", "42883"], `${name}: ${statement}`).toContain(result);
      }
      // Every verifier function, called with NULL arguments, is refused before it runs.
      const verifierFunctions = await rows(
        owner(),
        "SELECT proname, pronargs FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'auth\\_verifier\\_%'",
      );
      for (const fn of verifierFunctions) {
        const args = Array.from({ length: Number(fn.pronargs) }, () => "NULL").join(", ");
        expect(["42501", "42883", "3F000"], `${name}: ${fn.proname}`).toContain(
          await code(login().pool, `SELECT * FROM ${fn.proname}(${args})`),
        );
      }
      expect(await counts()).toEqual(before);
      // The victim's session is still exactly what it was.
      const stored = await one(
        "SELECT aal, revoked_at, reauthenticated_at FROM sessions WHERE id = $1",
        [session.id],
      );
      expect(stored.aal).toBe(1);
      expect(stored.revoked_at).toBeNull();
      expect(stored.reauthenticated_at).toBeNull();
    });
  }

  it("session variables are not an identity: set_config and SET change nothing about who a session belongs to", async (context) => {
    if (!enabled) return context.skip();
    const a = await makeUser();
    const b = await makeUser();
    const sessionA = await makeSession(a.userId, { aal: 2 });
    const client = await adminLogin.pool.connect();
    try {
      for (const name of ["app.actor_id", "app.user_id", "request.jwt.claim.sub", "app.role"]) {
        await client.query("SELECT set_config($1, $2, false)", [name, String(b.userId)]);
      }
      await client.query("SET search_path = pg_temp, public");
      const result = await client.query("SELECT * FROM auth_validate_session($1)", [sessionA.hash]);
      expect(Number(result.rows[0].out_user_id)).toBe(a.userId);
      expect(
        await client.query("SELECT * FROM auth_validate_session($1)", [hashToken(generateToken())]),
      ).toHaveProperty("rowCount", 0);
    } finally {
      client.release(true);
    }
  });

  it("the web application can validate and end a session, and that is all", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const session = await makeSession(user.userId, { aal: 2 });
    expect((await validate(session.token))[0]!.out_aal).toBe(2);
    expect(
      (await rows(adminLogin.pool, "SELECT auth_revoke_session($1) AS ok", [session.hash]))[0]!.ok,
    ).toBe(true);
    expect(await validate(session.token)).toHaveLength(0);
    expect(
      (await rows(adminLogin.pool, "SELECT auth_revoke_session($1) AS ok", [session.hash]))[0]!.ok,
    ).toBe(false);
    const ended = await one("SELECT revoked_reason FROM sessions WHERE id = $1", [session.id]);
    expect(ended.revoked_reason).toBe("logout");
  });
});

describe("the verifier role itself is limited", () => {
  it("cannot read or write tables, call the internal helpers, the application functions or moderation, or change roles", async (context) => {
    if (!enabled) return context.skip();
    const before = await counts();
    for (const statement of [
      "SELECT * FROM sessions",
      "INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at) VALUES (decode(repeat('ab', 32), 'hex'), 1, 2, 'passkey', 1, now() + interval '1 hour')",
      "UPDATE users SET state = 'active'",
      "DELETE FROM auth_events",
      "SELECT auth_resolve_session(decode(repeat('ab', 32), 'hex'), 1::smallint, 0, true, true)",
      "SELECT auth_record_event('login_verified', 1, NULL, NULL, '{}'::jsonb)",
      "SELECT auth_revoke_user_everything(1, 'x')",
      "SELECT * FROM auth_validate_session(decode(repeat('ab', 32), 'hex'))",
      "SELECT auth_revoke_session(decode(repeat('ab', 32), 'hex'))",
      "SELECT moderation_resolve_report('t', 1, 'dismissed', 'n', false)",
      "SELECT * FROM communities LIMIT 1",
      "SET ROLE megagrupos_definer",
      "SET ROLE megagrupos_app_admin",
      "CREATE TABLE intruder (id int)",
      "ALTER TABLE sessions DISABLE TRIGGER ALL",
      "ALTER FUNCTION auth_verifier_complete_login(bigint, bigint, boolean, text, bigint, bytea) OWNER TO CURRENT_USER",
    ]) {
      expect(["42501", "42P01", "42883"], statement).toContain(
        await code(verifierLogin.pool, statement),
      );
    }
    expect(await counts()).toEqual(before);
  });

  it("a hostile search_path does not change what its functions do", async (context) => {
    if (!enabled) return context.skip();
    const client = await verifierLogin.pool.connect();
    try {
      await client.query("SET search_path = pg_temp");
      const result = await client.query(
        "SELECT * FROM public.auth_verifier_find_user('nobody@example.test')",
      );
      expect(result.rowCount).toBe(0);
      expect(await code(verifierLogin.pool, "CREATE TEMP TABLE users (id int)")).toBe("42501");
    } finally {
      client.release(true);
    }
  });
});

describe("table integrity (owner connection)", () => {
  it("the log and the verification records are append-only", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    await makeSession(user.userId, { aal: 1 });
    const event = await one(
      "INSERT INTO auth_events (kind, user_id) VALUES ('test', $1) RETURNING id",
      [user.userId],
    );
    expect(await code(owner(), "UPDATE auth_events SET kind = 'x' WHERE id = $1", [event.id])).toBe(
      "23514",
    );
    expect(await code(owner(), "DELETE FROM auth_events WHERE id = $1", [event.id])).toBe("23514");
    expect(await code(owner(), "TRUNCATE auth_events")).toBe("23514");
    expect(await code(owner(), "UPDATE login_verifications SET aal = 2")).toBe("23514");
    expect(await code(owner(), "DELETE FROM login_verifications")).toBe("23514");
    expect(await code(owner(), "TRUNCATE login_verifications CASCADE")).toBe("23514");
  });

  it("a session cannot exist without a matching recorded verification, nor mix levels and methods, nor outlive its limits", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const other = await makeUser();
    const verification = await one(
      "INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES ($1, 'totp', 1, false) RETURNING id",
      [user.userId],
    );
    const insert = (over: Record<string, string>) =>
      code(
        owner(),
        `INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, created_at)
         VALUES (decode($1, 'hex'), ${over.user ?? user.userId}, ${over.aal ?? 1}, '${over.method ?? "totp"}', ${over.verification ?? verification.id}, now() + interval '${over.life ?? "10 minutes"}', now())`,
        [randomBytes(32).toString("hex")],
      );
    expect(await insert({})).toBeNull();
    const fresh = await one(
      "INSERT INTO login_verifications (user_id, kind, aal, user_verified) VALUES ($1, 'totp', 1, false) RETURNING id",
      [user.userId],
    );
    expect(await insert({ verification: String(fresh.id), user: String(other.userId) })).toBe(
      "23514",
    );
    expect(await insert({ verification: String(fresh.id), method: "invitation" })).toBe("23514");
    expect(await insert({ verification: String(fresh.id), aal: "2", method: "passkey" })).toBe(
      "23514",
    );
    expect(await insert({ verification: String(fresh.id), aal: "2", method: "totp" })).toBe(
      "23514",
    );
    expect(await insert({ verification: String(fresh.id), life: "20 minutes" })).toBe("23514");
    expect(await insert({ verification: "999999999" })).toBe("23514");
    // A level-2 verification needs a credential, a consumed challenge and user verification.
    for (const shape of [
      "'login', 2, NULL, NULL, true, 'http://localhost:3000'",
      "'totp', 2, NULL, NULL, false, NULL",
      "'login', 1, NULL, NULL, false, NULL",
    ]) {
      expect(
        await code(
          owner(),
          `INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin) VALUES (${user.userId}, ${shape})`,
        ),
        shape,
      ).toBe("23514");
    }
  });
});

describe("challenges: atomic, single use, durable", () => {
  it("a challenge is consumed exactly once, even by concurrent callers", async (context) => {
    if (!enabled) return context.skip();
    const challenge = randomBytes(32);
    await rows(
      verifierLogin.pool,
      "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL)",
      [challenge],
    );
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
          challenge,
        ]),
      ),
    );
    expect(results.filter((r) => r.length === 1)).toHaveLength(1);
    expect(
      await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
        challenge,
      ]),
    ).toHaveLength(0);
  });

  it("is spent by a consume that commits on its own: nothing a later failure does can give it back", async (context) => {
    if (!enabled) return context.skip();
    const challenge = randomBytes(32);
    await rows(
      verifierLogin.pool,
      "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL)",
      [challenge],
    );
    await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
      challenge,
    ]);
    expect(
      (await one("SELECT consumed_at FROM webauthn_challenges WHERE challenge = $1", [challenge]))
        .consumed_at,
    ).not.toBeNull();
    expect(
      await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
        challenge,
      ]),
    ).toHaveLength(0);
  });

  it("expired, wrong-purpose and malformed challenges are not consumable (a wrong purpose does not burn it)", async (context) => {
    if (!enabled) return context.skip();
    const expired = randomBytes(32);
    await rows(
      verifierLogin.pool,
      "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL)",
      [expired],
    );
    await owner().query(
      "UPDATE webauthn_challenges SET created_at = now() - interval '10 minutes', expires_at = now() - interval '8 minutes' WHERE challenge = $1",
      [expired],
    );
    expect(
      await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
        expired,
      ]),
    ).toHaveLength(0);
    const fresh = randomBytes(32);
    await rows(
      verifierLogin.pool,
      "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL)",
      [fresh],
    );
    expect(
      await rows(
        verifierLogin.pool,
        "SELECT * FROM auth_verifier_consume_challenge($1, 'registration')",
        [fresh],
      ),
    ).toHaveLength(0);
    expect(
      await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_consume_challenge($1, 'login')", [
        fresh,
      ]),
    ).toHaveLength(1);
    expect(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL) AS id",
          [randomBytes(31)],
        )
      )[0]!.id,
    ).toBeNull();
    expect(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, 'bogus', NULL, NULL) AS id",
          [randomBytes(32)],
        )
      )[0]!.id,
    ).toBeNull();
  });

  it("registration and reauthentication challenges need a valid session of the right level", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const limited = await makeSession(user.userId, { aal: 1 });
    const full = await makeSession(user.userId, { aal: 2, reauthenticatedMinutesAgo: 0 });
    const stale = await makeSession(user.userId, { aal: 2, reauthenticatedMinutesAgo: 11 });
    const issue = async (purpose: string, hash: Buffer | null) =>
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, $2, NULL, $3) AS id",
          [randomBytes(32), purpose, hash],
        )
      )[0]!.id;
    expect(await issue("registration", limited.hash)).not.toBeNull();
    expect(await issue("registration", full.hash)).not.toBeNull();
    expect(await issue("registration", stale.hash)).toBeNull();
    expect(await issue("registration", hashToken(generateToken()))).toBeNull();
    expect(await issue("registration", null)).toBeNull();
    expect(await issue("reauth", limited.hash)).toBeNull();
    expect(await issue("reauth", stale.hash)).not.toBeNull();
    expect(await issue("reauth", full.hash)).not.toBeNull();
  });
});

describe("completing a login: what the database re-checks (a faulty or lying verifier is contained, not trusted)", () => {
  it("issues a level-2 session for consistent facts, records them, and the session validates", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const { challengeId } = await issueLogin();
    const result = await completeLogin(challengeId, user.credentialRow, { count: 0 });
    expect(result.status).toBe("ok");
    const rowsOut = await validate(result.token);
    expect(rowsOut).toHaveLength(1);
    expect(rowsOut[0]!.out_aal).toBe(2);
    expect(Number(rowsOut[0]!.out_user_id)).toBe(user.userId);
    const verification = await one(
      "SELECT kind, aal, user_verified, origin FROM login_verifications WHERE challenge_id = $1",
      [challengeId],
    );
    expect(verification).toMatchObject({
      kind: "login",
      aal: 2,
      user_verified: true,
      origin: "http://localhost:3000",
    });
    const stored = await one(
      "SELECT token_hash, expires_at - created_at AS life FROM sessions WHERE id = $1",
      [result.sessionId],
    );
    expect(Buffer.compare(stored.token_hash, hashToken(result.token))).toBe(0);
    expect(JSON.stringify(stored)).not.toContain(result.token);
  });

  it("refuses, records and issues nothing for every inconsistent fact", async (context) => {
    if (!enabled) return context.skip();
    const active = await makeUser();
    const revoked = await makeUser();
    await owner().query("UPDATE webauthn_credentials SET revoked_at = now() WHERE id = $1", [
      revoked.credentialRow,
    ]);
    const blocked = await makeUser();
    await owner().query("UPDATE webauthn_credentials SET blocked_at = now() WHERE id = $1", [
      blocked.credentialRow,
    ]);
    const disabled = await makeUser("disabled");
    const invited = await makeUser("invited");
    const cases: [string, number, Parameters<typeof completeLogin>[2], string][] = [
      [
        "user verification missing",
        active.credentialRow,
        { uv: false },
        "rejected_user_verification",
      ],
      [
        "origin not allowed",
        active.credentialRow,
        { origin: "http://evil.example" },
        "rejected_origin",
      ],
      ["origin absent", active.credentialRow, { origin: null }, "rejected_origin"],
      ["credential revoked", revoked.credentialRow, {}, "rejected_credential"],
      ["credential blocked", blocked.credentialRow, {}, "rejected_credential"],
      ["user disabled", disabled.credentialRow, {}, "rejected_user"],
      ["user not yet active", invited.credentialRow, {}, "rejected_user"],
      [
        "token hash of the wrong size",
        active.credentialRow,
        { hash: Buffer.alloc(31) },
        "rejected_bad_request",
      ],
      ["counter out of range", active.credentialRow, { count: 4294967296 }, "rejected_bad_request"],
      ["unknown credential", 999999999, {}, "rejected_credential"],
    ];
    for (const [label, credentialRow, options, expected] of cases) {
      const { challengeId } = await issueLogin();
      const before = await counts();
      const result = await completeLogin(challengeId, credentialRow, options);
      expect(result.status, label).toBe(expected);
      const after = await counts();
      expect(after.s, `${label}: sessions`).toBe(before.s);
      expect(after.v, `${label}: verifications`).toBe(before.v);
      if (expected !== "rejected_bad_request")
        expect(after.e, `${label}: logged`).toBe(before.e + 1);
    }
  });

  it("refuses an unconsumed, reused, wrong-purpose or foreign challenge", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const other = await makeUser();
    const unconsumed = Number(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, 'login', NULL, NULL) AS id",
          [randomBytes(32)],
        )
      )[0]!.id,
    );
    expect((await completeLogin(unconsumed, user.credentialRow)).status).toBe("rejected_challenge");
    const { challengeId } = await issueLogin();
    expect((await completeLogin(challengeId, user.credentialRow)).status).toBe("ok");
    expect((await completeLogin(challengeId, user.credentialRow)).status).toBe(
      "rejected_challenge",
    );
    expect((await completeLogin(challengeId, other.credentialRow)).status).toBe(
      "rejected_challenge",
    );
    expect((await completeLogin(999999999, user.credentialRow)).status).toBe("rejected_challenge");
    const session = await makeSession(user.userId, { aal: 2, reauthenticatedMinutesAgo: 0 });
    const reauthChallenge = randomBytes(32);
    await rows(verifierLogin.pool, "SELECT auth_verifier_issue_challenge($1, 'reauth', NULL, $2)", [
      reauthChallenge,
      session.hash,
    ]);
    const consumed = await rows(
      verifierLogin.pool,
      "SELECT * FROM auth_verifier_consume_challenge($1, 'reauth')",
      [reauthChallenge],
    );
    expect((await completeLogin(Number(consumed[0]!.out_id), user.credentialRow)).status).toBe(
      "rejected_challenge",
    );
    const bound = randomBytes(32);
    await owner().query(
      "INSERT INTO webauthn_challenges (challenge, purpose, user_id, expires_at, consumed_at) VALUES ($1, 'login', $2, now() + interval '1 minute', now())",
      [bound, other.userId],
    );
    const boundId = Number(
      (await one("SELECT id FROM webauthn_challenges WHERE challenge = $1", [bound])).id,
    );
    expect((await completeLogin(boundId, user.credentialRow)).status).toBe("rejected_challenge");
  });

  it("refuses every login when the deployment has no allowed origins configured", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    await owner().query("DELETE FROM auth_config");
    try {
      const { challengeId } = await issueLogin();
      expect((await completeLogin(challengeId, user.credentialRow)).status).toBe("rejected_origin");
    } finally {
      await owner().query(
        "INSERT INTO auth_config (id, rp_id, origins) VALUES (1, 'localhost', ARRAY['http://localhost:3000'])",
      );
    }
  });

  it("counters: a counter that stays at zero is accepted; a counter that goes backwards blocks the credential", async (context) => {
    if (!enabled) return context.skip();
    const zero = await makeUser();
    for (let i = 0; i < 3; i++) {
      const { challengeId } = await issueLogin();
      expect((await completeLogin(challengeId, zero.credentialRow, { count: 0 })).status).toBe(
        "ok",
      );
    }
    // Zero, then the authenticator starts counting: accepted; then back to zero: a possible clone.
    const counting = await makeUser();
    for (const [count, expected] of [
      [1, "ok"],
      [7, "ok"],
      [7, "rejected_counter"],
    ] as const) {
      const { challengeId } = await issueLogin();
      expect(
        (await completeLogin(challengeId, counting.credentialRow, { count })).status,
        `count ${count}`,
      ).toBe(expected);
    }
    const stored = await one(
      "SELECT sign_count, blocked_at, blocked_reason FROM webauthn_credentials WHERE id = $1",
      [counting.credentialRow],
    );
    expect(Number(stored.sign_count)).toBe(7);
    expect(stored.blocked_at).not.toBeNull();
    expect(stored.blocked_reason).toBe("counter_regression");
    expect(
      Number(
        (
          await one(
            "SELECT count(*) AS n FROM auth_events WHERE credential_id = $1 AND kind = 'credential_clone_suspected'",
            [counting.credentialRow],
          )
        ).n,
      ),
    ).toBe(1);
    const { challengeId } = await issueLogin();
    expect((await completeLogin(challengeId, counting.credentialRow, { count: 99 })).status).toBe(
      "rejected_credential",
    );
    const backToZero = await makeUser();
    await owner().query("UPDATE webauthn_credentials SET sign_count = 10 WHERE id = $1", [
      backToZero.credentialRow,
    ]);
    const second = await issueLogin();
    expect(
      (await completeLogin(second.challengeId, backToZero.credentialRow, { count: 0 })).status,
    ).toBe("rejected_counter");
  });
});

describe("sessions: validation, expiry, idleness, revocation", () => {
  it("accepts a live session and refuses expired, idle, revoked, unknown and malformed ones", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const live = await makeSession(user.userId, { aal: 2 });
    expect(await validate(live.token)).toHaveLength(1);

    const expired = await makeSession(user.userId, { aal: 2 });
    await owner().query(
      "UPDATE sessions SET created_at = now() - interval '9 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [expired.id],
    );
    expect(await validate(expired.token)).toHaveLength(0);

    const idle = await makeSession(user.userId, { aal: 2 });
    await owner().query(
      "UPDATE sessions SET last_used_at = now() - interval '31 minutes' WHERE id = $1",
      [idle.id],
    );
    expect(await validate(idle.token)).toHaveLength(0);

    const almostIdle = await makeSession(user.userId, { aal: 2 });
    await owner().query(
      "UPDATE sessions SET last_used_at = now() - interval '29 minutes' WHERE id = $1",
      [almostIdle.id],
    );
    expect(await validate(almostIdle.token)).toHaveLength(1);
    expect(
      (
        await one(
          "SELECT last_used_at > now() - interval '1 minute' AS slid FROM sessions WHERE id = $1",
          [almostIdle.id],
        )
      ).slid,
    ).toBe(true);

    const revoked = await makeSession(user.userId, { aal: 2 });
    await owner().query("UPDATE sessions SET revoked_at = now() WHERE id = $1", [revoked.id]);
    expect(await validate(revoked.token)).toHaveLength(0);

    expect(await validate(generateToken())).toHaveLength(0);
    expect(
      await rows(adminLogin.pool, "SELECT * FROM auth_validate_session($1)", [Buffer.alloc(31)]),
    ).toHaveLength(0);
    expect(await rows(adminLogin.pool, "SELECT * FROM auth_validate_session(NULL)")).toHaveLength(
      0,
    );
  });

  it("stops at once when the user is disabled or is no longer active", async (context) => {
    if (!enabled) return context.skip();
    for (const state of ["disabled", "recovering", "invited"]) {
      const user = await makeUser();
      const session = await makeSession(user.userId, { aal: 2 });
      expect(await validate(session.token)).toHaveLength(1);
      await owner().query(
        "UPDATE users SET state = $2, disabled_at = CASE WHEN $2 = 'disabled' THEN now() END WHERE id = $1",
        [user.userId, state],
      );
      expect(await validate(session.token), state).toHaveLength(0);
    }
  });

  it("a level-1 session lasts at most 15 minutes and survives only for non-active users that can still enroll", async (context) => {
    if (!enabled) return context.skip();
    const invited = await makeUser("invited", false);
    const limited = await makeSession(invited.userId, { aal: 1 });
    expect((await validate(limited.token))[0]!.out_aal).toBe(1);
    await owner().query("UPDATE users SET state = 'disabled', disabled_at = now() WHERE id = $1", [
      invited.userId,
    ]);
    expect(await validate(limited.token)).toHaveLength(0);
  });
});

describe("TOTP and recovery codes never give a privileged session", () => {
  it("TOTP sign-in yields level 1; privileged functions refuse it; a code works once; failures lock the account", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    await makeTotp(user.userId, 100);
    const accept = async (step: number) => {
      const token = generateToken();
      const result = await rows(
        verifierLogin.pool,
        "SELECT * FROM auth_verifier_accept_totp($1, $2, $3)",
        [user.userId, step, hashToken(token)],
      );
      return { status: String(result[0]!.out_status), token };
    };
    const first = await accept(101);
    expect(first.status).toBe("ok");
    expect((await validate(first.token))[0]!.out_aal).toBe(1);
    // Privileged entry points refuse it.
    const hashes = Array.from({ length: 10 }, () => randomBytes(32));
    expect(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_replace_recovery_codes($1, $2) AS ok",
          [hashToken(first.token), hashes],
        )
      )[0]!.ok,
    ).toBe(false);
    expect(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, 'reauth', NULL, $2) AS id",
          [randomBytes(32), hashToken(first.token)],
        )
      )[0]!.id,
    ).toBeNull();
    // Recovery has no verifier entry point at all (operator-only).
    expect(
      await code(verifierLogin.pool, "SELECT auth_verifier_approve_recovery($1, 1)", [
        hashToken(first.token),
      ]),
    ).toBe("42883");
    // Replay and older steps.
    expect((await accept(101)).status).toBe("rejected_replay");
    expect((await accept(100)).status).toBe("rejected_replay");
    expect((await accept(102)).status).toBe("ok");
    // Five logged failures lock secret-based sign-in for 15 minutes.
    for (let i = 0; i < 5; i++)
      await rows(
        verifierLogin.pool,
        "SELECT auth_verifier_log_rejection('totp_rejected', $1, 'code')",
        [user.userId],
      );
    expect((await accept(500)).status).toBe("rejected_locked");
    expect(
      (
        await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_find_user($1)", [
          (await one("SELECT email FROM users WHERE id = $1", [user.userId])).email,
        ])
      )[0]!.out_locked,
    ).toBe(true);
    // Not for users that are not active.
    const invited = await makeUser("invited", false);
    await makeTotp(invited.userId);
    const token = generateToken();
    expect(
      (
        await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_accept_totp($1, 5, $2)", [
          invited.userId,
          hashToken(token),
        ])
      )[0]!.out_status,
    ).toBe("rejected_user");
  });

  it("recovery codes: replaced only from a recent level-2 session, hashed, single use, and old ones die on replacement", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const fresh = await makeSession(user.userId, { aal: 2, reauthenticatedMinutesAgo: 1 });
    const stale = await makeSession(user.userId, { aal: 2, reauthenticatedMinutesAgo: 11 });
    const replace = async (hash: Buffer, hashes: Buffer[]) =>
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_replace_recovery_codes($1, $2) AS ok",
          [hash, hashes],
        )
      )[0]!.ok;
    const first = Array.from({ length: 10 }, () => randomBytes(32));
    expect(await replace(stale.hash, first)).toBe(false);
    expect(await replace(fresh.hash, first.slice(0, 9))).toBe(false);
    expect(await replace(fresh.hash, first)).toBe(true);
    const redeem = async (hash: Buffer) => {
      const token = generateToken();
      const out = await rows(
        verifierLogin.pool,
        "SELECT * FROM auth_verifier_redeem_recovery_code($1, $2, $3)",
        [user.userId, hash, hashToken(token)],
      );
      return { status: String(out[0]!.out_status), token };
    };
    const used = await redeem(first[0]!);
    expect(used.status).toBe("ok");
    expect((await validate(used.token))[0]!.out_aal).toBe(1);
    expect((await redeem(first[0]!)).status).toBe("rejected_code");
    const second = Array.from({ length: 10 }, () => randomBytes(32));
    expect(await replace(fresh.hash, second)).toBe(true);
    expect((await redeem(first[1]!)).status).toBe("rejected_code");
    expect((await redeem(second[0]!)).status).toBe("ok");
    const stored = await rows(
      owner(),
      "SELECT length(code_hash) AS n FROM recovery_codes WHERE user_id = $1",
      [user.userId],
    );
    expect(stored.every((r) => r.n === 32)).toBe(true);
  });
});

describe("enrollment and activation", () => {
  it("an invitation opens a limited session once; the user becomes active only with two passkeys and a confirmed TOTP", async (context) => {
    if (!enabled) return context.skip();
    const invited = await makeUser("invited", false);
    const invitation = generateToken();
    await owner().query(
      "INSERT INTO invitations (user_id, token_hash, purpose, expires_at) VALUES ($1, $2, 'enroll', now() + interval '1 hour')",
      [invited.userId, hashToken(invitation)],
    );
    const session = generateToken();
    const redeemed = await rows(
      verifierLogin.pool,
      "SELECT * FROM auth_verifier_redeem_invitation($1, $2)",
      [hashToken(invitation), hashToken(session)],
    );
    expect(redeemed[0]!.out_status).toBe("ok");
    expect((await validate(session))[0]!.out_aal).toBe(1);
    expect(
      (
        await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_redeem_invitation($1, $2)", [
          hashToken(invitation),
          hashToken(generateToken()),
        ])
      )[0]!.out_status,
    ).toBe("rejected_invitation");

    const register = async (
      hash: Buffer,
      over: { uv?: boolean; origin?: string; credentialId?: Buffer; session?: Buffer } = {},
    ) => {
      const challenge = randomBytes(32);
      await rows(
        verifierLogin.pool,
        "SELECT auth_verifier_issue_challenge($1, 'registration', NULL, $2)",
        [challenge, hash],
      );
      const consumed = await rows(
        verifierLogin.pool,
        "SELECT * FROM auth_verifier_consume_challenge($1, 'registration')",
        [challenge],
      );
      const out = await rows(
        verifierLogin.pool,
        "SELECT * FROM auth_verifier_complete_registration($1, $2, $3, $4, 0, ARRAY['internal'], 'singleDevice', false, $5, $6, 'k')",
        [
          consumed[0]!.out_id,
          over.session ?? hash,
          over.credentialId ?? randomBytes(32),
          randomBytes(77),
          over.uv ?? true,
          over.origin ?? "http://localhost:3000",
        ],
      );
      return out[0]!;
    };
    const hash = hashToken(session);
    expect((await register(hash, { uv: false })).out_status).toBe("rejected_user_verification");
    expect((await register(hash, { origin: "http://evil.example" })).out_status).toBe(
      "rejected_origin",
    );
    expect((await register(hash, { session: hashToken(generateToken()) })).out_status).toBe(
      "rejected_session",
    );
    const first = await register(hash);
    expect(first.out_status).toBe("ok");
    expect(first.out_user_state).toBe("invited");
    expect((await register(hash, { credentialId: Buffer.alloc(8) })).out_status).toBe(
      "rejected_credential",
    );
    const second = await register(hash);
    expect(second.out_user_state).toBe("invited");
    // TOTP: needs a pending factor, then a confirmation with a step.
    expect(
      (await rows(verifierLogin.pool, "SELECT auth_verifier_confirm_totp($1, 5) AS s", [hash]))[0]!
        .s,
    ).toBe("rejected_no_pending_factor");
    expect(
      (
        await rows(verifierLogin.pool, "SELECT auth_verifier_begin_totp($1, $2) AS ok", [
          hash,
          randomBytes(48),
        ])
      )[0]!.ok,
    ).toBe(true);
    expect(
      (
        await rows(verifierLogin.pool, "SELECT auth_verifier_begin_totp($1, $2) AS ok", [
          hash,
          randomBytes(10),
        ])
      )[0]!.ok,
    ).toBe(false);
    expect(
      (await rows(verifierLogin.pool, "SELECT auth_verifier_confirm_totp($1, 5) AS s", [hash]))[0]!
        .s,
    ).toBe("ok");
    expect(
      (await one("SELECT state, activated_at FROM users WHERE id = $1", [invited.userId])).state,
    ).toBe("active");
    // From now on a limited session cannot replace the confirmed factor.
    expect(
      (
        await rows(verifierLogin.pool, "SELECT auth_verifier_begin_totp($1, $2) AS ok", [
          hash,
          randomBytes(48),
        ])
      )[0]!.ok,
    ).toBe(false);
    // The limited session cannot register more passkeys once the user is active without reauthentication... it is level 1, so it can.
    // An active user's level-2 session needs a recent reauthentication to add a passkey.
    const stale = await makeSession(invited.userId, { aal: 2, reauthenticatedMinutesAgo: 11 });
    expect(
      (
        await rows(
          verifierLogin.pool,
          "SELECT auth_verifier_issue_challenge($1, 'registration', NULL, $2) AS id",
          [randomBytes(32), stale.hash],
        )
      )[0]!.id,
    ).toBeNull();
  });

  it("an expired, revoked or wrong-state invitation is refused and recorded", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser("invited", false);
    const make = async (sql: string) => {
      const token = generateToken();
      await owner().query(
        `INSERT INTO invitations (user_id, token_hash, purpose, expires_at, created_at, revoked_at) VALUES ($1, $2, 'enroll', ${sql})`,
        [user.userId, hashToken(token)],
      );
      return token;
    };
    const expired = await make("now() - interval '1 hour', now() - interval '2 hours', NULL");
    const revoked = await make("now() + interval '1 hour', now(), now()");
    const active = await makeUser("active");
    const wrongState = generateToken();
    await owner().query(
      "INSERT INTO invitations (user_id, token_hash, purpose, expires_at) VALUES ($1, $2, 'enroll', now() + interval '1 hour')",
      [active.userId, hashToken(wrongState)],
    );
    for (const token of [expired, revoked, wrongState, generateToken()]) {
      const before = await counts();
      expect(
        (
          await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_redeem_invitation($1, $2)", [
            hashToken(token),
            hashToken(generateToken()),
          ])
        )[0]!.out_status,
      ).toBe("rejected_invitation");
      expect((await counts()).s).toBe(before.s);
    }
    // The wrong-state invitation was not consumed by the refusal.
    expect(
      (await one("SELECT used_at FROM invitations WHERE token_hash = $1", [hashToken(wrongState)]))
        .used_at,
    ).toBeNull();
  });
});

describe("administrator recovery is operator-only: nothing but the owner can approve or complete it", () => {
  let operatorSeq = 0;
  async function makeOperator(kind: OperatorKind = "responsible"): Promise<OperatorProof> {
    const created = await registerOperator(owner(), `op-${unique()}-${operatorSeq++}`, kind);
    return { id: created.operatorId, token: created.token };
  }
  /** Simulates elapsed time through the guarded test fixture (no ordinary UPDATE of the protected columns). */
  const age = (request: number) => ageRecoveryRequestForTest(owner(), request);
  async function scenario(emergency = false) {
    const subject = await makeUser();
    await makeTotp(subject.userId);
    await owner().query("INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1, $2)", [
      subject.userId,
      randomBytes(32),
    ]);
    const subjectSession = await makeSession(subject.userId, {
      aal: 2,
      reauthenticatedMinutesAgo: 0,
    });
    const a = await makeUser();
    const b = await makeUser();
    const sessionA = await makeSession(a.userId, { aal: 2, reauthenticatedMinutesAgo: 0 });
    const sessionB = await makeSession(b.userId, { aal: 2, reauthenticatedMinutesAgo: 0 });
    const opener = await makeOperator();
    const v1 = await makeOperator();
    const v2 = await makeOperator();
    const authorizer = await makeOperator("emergency_authorizer");
    const request = await openRecovery(
      owner(),
      subject.userId,
      opener,
      emergency ? authorizer : undefined,
    );
    return {
      subject,
      subjectSession,
      a,
      b,
      sessionA,
      sessionB,
      opener,
      v1,
      v2,
      authorizer,
      request,
    };
  }
  /** Raw INSERT of an approval, to observe the database's own refusal (SQLSTATE). */
  const rawApprove = (request: number, approver: number, validator: number, proof: string | null) =>
    code(
      owner(),
      "INSERT INTO recovery_approvals (request_id, approver_user_id, validated_by, validator_proof) VALUES ($1, $2, $3, $4)",
      [request, approver, validator, proof === null ? null : Buffer.from(proof)],
    );

  it("two ordinary users with level-2 sessions cannot approve or complete: no role has a function or a privilege for it", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    for (const name of [
      "auth_verifier_approve_recovery(bytea, bigint)",
      "auth_verifier_cancel_recovery(bytea, bigint)",
      "auth_verifier_complete_recovery(bigint, bytea)",
      "auth_revoke_user_everything(bigint, text)",
    ]) {
      expect((await one("SELECT to_regprocedure($1) IS NULL AS gone", [name])).gone, name).toBe(
        true,
      );
    }
    const statements: [string, unknown[]][] = [
      [
        "INSERT INTO recovery_approvals (request_id, approver_user_id, validated_by) VALUES ($1, $2, $3)",
        [s.request, s.a.userId, s.v1.id],
      ],
      ["UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [s.request]],
      ["UPDATE recovery_requests SET not_before = now() WHERE id = $1", [s.request]],
      ["SELECT * FROM recovery_approvals", []],
      ["SELECT * FROM recovery_requests", []],
      ["SELECT * FROM operator_identities", []],
      [
        "INSERT INTO operator_identities (label, kind, proof_hash) VALUES ('x', 'responsible', $1)",
        [randomBytes(32)],
      ],
      ["UPDATE operator_identities SET revoked_at = NULL", []],
    ];
    for (const login of [verifierLogin, adminLogin, publicLogin, plainLogin]) {
      for (const [sql, params] of statements) {
        expect(["42501", "42P01"], sql).toContain(await code(login.pool, sql, params));
      }
    }
    for (const table of ["recovery_requests", "recovery_approvals", "operator_identities"]) {
      for (const privilege of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        for (const role of [
          "megagrupos_definer",
          "megagrupos_auth_verifier",
          "megagrupos_app_admin",
          "megagrupos_app_public",
        ]) {
          expect(
            (await one("SELECT has_table_privilege($1, $2, $3) AS ok", [role, table, privilege]))
              .ok,
            `${role} ${table} ${privilege}`,
          ).toBe(false);
        }
      }
    }
    expect(
      Number(
        (
          await one("SELECT count(*) AS n FROM recovery_approvals WHERE request_id = $1", [
            s.request,
          ])
        ).n,
      ),
    ).toBe(0);
    expect(await validate(s.subjectSession.token)).toHaveLength(1);
  });

  it("a compromised verifier cannot complete a recovery on its own, even by elevating itself", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    await age(s.request);
    for (const sql of [
      "SET ROLE megagrupos_definer",
      "SET ROLE megagrupos_migrator",
      "SET ROLE postgres",
      "SELECT auth_verifier_complete_recovery(1, '\\x00'::bytea)",
      "SELECT auth_verifier_approve_recovery('\\x00'::bytea, 1)",
      "SELECT auth_record_event('recovery_completed', 1, NULL, NULL, '{}'::jsonb)",
      "SELECT auth_resolve_session('\\x00'::bytea, 2::smallint, 600, true, false)",
    ]) {
      expect(["42501", "42883", "22023", "3F000"], sql).toContain(
        await code(verifierLogin.pool, sql),
      );
    }
    expect(
      await code(verifierLogin.pool, "UPDATE recovery_requests SET completed_at = now()"),
    ).toBe("42501");
    expect(
      await code(
        verifierLogin.pool,
        "INSERT INTO invitations (user_id, token_hash, purpose, expires_at) VALUES ($1, $2, 'recovery', now() + interval '1 day')",
        [s.subject.userId, randomBytes(32)],
      ),
    ).toBe("42501");
    expect((await one("SELECT state FROM users WHERE id = $1", [s.subject.userId])).state).toBe(
      "active",
    );
    expect(await validate(s.subjectSession.token)).toHaveLength(1);
  });

  it("identities are controlled data: unauthenticated, wrong-kind, revoked and unknown validators are refused", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, null)).toBe("23514");
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, "free text: operator-1")).toBe("23514");
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, s.v2.token)).toBe("23514"); // someone else's token
    expect(await rawApprove(s.request, s.a.userId, s.authorizer.id, s.authorizer.token)).toBe(
      "23514",
    ); // an authorizer is not a validator
    expect(await rawApprove(s.request, s.a.userId, 999999, s.v1.token)).toBe("23514");
    const revoked = await makeOperator();
    await revokeOperator(owner(), revoked.id);
    expect(await rawApprove(s.request, s.a.userId, revoked.id, revoked.token)).toBe("23514");
    // The proof is never stored, and the stored hash is not the token.
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, s.v1.token)).toBeNull();
    const stored = await one(
      "SELECT validator_proof, validated_by FROM recovery_approvals WHERE request_id = $1",
      [s.request],
    );
    expect(stored.validator_proof).toBeNull();
    expect(Number(stored.validated_by)).toBe(s.v1.id);
    const dump = JSON.stringify(
      await rows(
        owner(),
        "SELECT o::text AS t FROM operator_identities o UNION ALL SELECT r::text FROM recovery_requests r UNION ALL SELECT a::text FROM recovery_approvals a",
      ),
    );
    for (const operator of [s.v1, s.v2, s.opener, s.authorizer]) {
      expect(dump).not.toContain(operator.token);
    }
    // The opener must be authenticated too.
    expect(
      await code(
        owner(),
        "INSERT INTO recovery_requests (subject_user_id, opened_by, opener_proof, not_before) VALUES ($1, $2, $3, now() + interval '24 hours')",
        [s.a.userId, s.opener.id, Buffer.from("not the token")],
      ),
    ).toBe("23514");
    await expect(
      openRecovery(owner(), s.a.userId, { id: s.v1.id, token: s.opener.token }),
    ).rejects.toThrow();
    await expect(
      openRecovery(owner(), s.a.userId, { id: s.authorizer.id, token: s.authorizer.token }),
    ).rejects.toThrow(); // an authorizer cannot open
  });

  it("the normal procedure refuses non-independent validations: one person cannot validate both approvers, nor the opener either", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    expect(await rawApprove(s.request, s.a.userId, s.opener.id, s.opener.token)).toBe("23514"); // opener
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, s.v1.token)).toBeNull();
    expect(await rawApprove(s.request, s.b.userId, s.v1.id, s.v1.token)).toBe("23514"); // same validator again
    await expect(approveRecovery(owner(), s.request, s.b.userId, s.v1)).rejects.toThrow();
    // Nothing from the refused attempts was kept, in the table or in the audit trail.
    expect(
      Number(
        (
          await one("SELECT count(*) AS n FROM recovery_approvals WHERE request_id = $1", [
            s.request,
          ])
        ).n,
      ),
    ).toBe(1);
    await approveRecovery(owner(), s.request, s.b.userId, s.v2);
    await age(s.request);
    await expect(completeRecovery(owner(), s.request, "operator")).resolves.toBeDefined();
  });

  it("completion checks independence again: a validator revoked after approving leaves too few independent validations", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    await approveRecovery(owner(), s.request, s.b.userId, s.v2);
    await age(s.request);
    await revokeOperator(owner(), s.v2.id);
    expect(
      await code(owner(), "UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [
        s.request,
      ]),
    ).toBe("23514");
    await expect(completeRecovery(owner(), s.request, "operator")).rejects.toThrow();
    expect(await validate(s.subjectSession.token)).toHaveLength(1);
  });

  it("the emergency procedure needs a specific authorization, is flagged, and is the only way one person validates both approvers", async (context) => {
    if (!enabled) return context.skip();
    const subject = await makeUser();
    const opener = await makeOperator();
    const authorizer = await makeOperator("emergency_authorizer");
    // Without, with a wrong, or with the wrong kind of authorization: refused.
    await expect(
      openRecovery(owner(), subject.userId, opener, { id: authorizer.id, token: "nope" }),
    ).rejects.toThrow();
    await expect(openRecovery(owner(), subject.userId, opener, opener)).rejects.toThrow();
    expect(
      await code(
        owner(),
        "INSERT INTO recovery_requests (subject_user_id, opened_by, opener_proof, emergency, not_before) VALUES ($1, $2, $3, true, now() + interval '24 hours')",
        [subject.userId, opener.id, Buffer.from(opener.token)],
      ),
    ).toBe("23514");
    expect(
      await code(
        owner(),
        "INSERT INTO recovery_requests (subject_user_id, opened_by, opener_proof, emergency, emergency_authorized_by, authorizer_proof, not_before) VALUES ($1, $2, $3, false, $4, $5, now() + interval '24 hours')",
        [
          subject.userId,
          opener.id,
          Buffer.from(opener.token),
          authorizer.id,
          Buffer.from(authorizer.token),
        ],
      ),
    ).toBe("23514");
    const request = await openRecovery(owner(), subject.userId, opener, authorizer);
    const flagged = await one(
      "SELECT emergency, emergency_authorized_by FROM recovery_requests WHERE id = $1",
      [request],
    );
    expect(flagged.emergency).toBe(true);
    expect(Number(flagged.emergency_authorized_by)).toBe(authorizer.id);
    const a = await makeUser();
    const b = await makeUser();
    await approveRecovery(owner(), request, a.userId, opener); // even the opener, only here
    await approveRecovery(owner(), request, b.userId, opener);
    // The 24-hour delay and two distinct approver users still apply.
    await expect(completeRecovery(owner(), request, "operator")).rejects.toThrow();
    await age(request);
    await expect(completeRecovery(owner(), request, "operator")).resolves.toBeDefined();
    const events = await rows(
      owner(),
      "SELECT detail FROM auth_events WHERE kind = 'recovery_opened' AND user_id = $1",
      [subject.userId],
    );
    expect(events[0]!.detail.emergency).toBe(true);
  });

  it("the database refuses the subject, an inactive user, a closed request and a duplicate, even from the owner", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    expect(await rawApprove(s.request, s.subject.userId, s.v1.id, s.v1.token)).toBe("23514");
    const invited = await makeUser("invited");
    expect(await rawApprove(s.request, invited.userId, s.v1.id, s.v1.token)).toBe("23514");
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, s.v1.token)).toBeNull();
    expect(await rawApprove(s.request, s.a.userId, s.v2.id, s.v2.token)).toBe("23505");
    await cancelRecovery(owner(), s.request, "test");
    expect(await rawApprove(s.request, s.b.userId, s.v2.id, s.v2.token)).toBe("23514");
  });

  it("the 24-hour window is fixed in PostgreSQL: it cannot be backdated at creation nor edited afterwards, not even by the owner", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    for (const sql of [
      "UPDATE recovery_requests SET opened_at = now() - interval '3 days' WHERE id = $1",
      "UPDATE recovery_requests SET not_before = now() WHERE id = $1",
      "UPDATE recovery_requests SET not_before = not_before + interval '1 day' WHERE id = $1",
      "UPDATE recovery_requests SET opened_at = now() - interval '3 days', not_before = now() - interval '2 days' WHERE id = $1",
      "UPDATE recovery_requests SET subject_user_id = " + s.a.userId + " WHERE id = $1",
      "UPDATE recovery_requests SET opened_by = " + s.v1.id + " WHERE id = $1",
      "UPDATE recovery_requests SET emergency = true WHERE id = $1",
    ]) {
      expect(await code(owner(), sql, [s.request]), sql).toBe("23514");
    }
    const backdated = await code(
      owner(),
      "INSERT INTO recovery_requests (subject_user_id, opened_by, opener_proof, opened_at, not_before) VALUES ($1, $2, $3, now() - interval '3 days', now() - interval '2 days')",
      [s.a.userId, s.opener.id, Buffer.from(s.opener.token)],
    );
    expect(backdated).toBe("23514");
    expect(
      await code(
        owner(),
        "INSERT INTO recovery_requests (subject_user_id, opened_by, opener_proof, not_before) VALUES ($1, $2, $3, now() + interval '1 hour')",
        [s.a.userId, s.opener.id, Buffer.from(s.opener.token)],
      ),
    ).toBe("23514");
    const row = await one("SELECT opened_at, not_before FROM recovery_requests WHERE id = $1", [
      s.request,
    ]);
    expect(
      new Date(row.not_before).getTime() - new Date(row.opened_at).getTime(),
    ).toBeGreaterThanOrEqual(24 * 3600 * 1000);
    // Before the delay, completion is refused even with two valid, independent approvals.
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    await approveRecovery(owner(), s.request, s.b.userId, s.v2);
    expect(
      await code(owner(), "UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [
        s.request,
      ]),
    ).toBe("23514");
    await expect(completeRecovery(owner(), s.request, "operator")).rejects.toThrow();
    expect(await validate(s.subjectSession.token)).toHaveLength(1);
  });

  it("a legitimate recovery keeps every guarantee: independent validators, delay, total revocation, one-use enrollment, audit trail", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    await approveRecovery(owner(), s.request, s.b.userId, s.v2);
    await age(s.request);
    const { invitationToken } = await completeRecovery(owner(), s.request, "operator");
    expect(await validate(s.subjectSession.token)).toHaveLength(0);
    expect((await one("SELECT state FROM users WHERE id = $1", [s.subject.userId])).state).toBe(
      "recovering",
    );
    for (const [table, extra] of [
      ["webauthn_credentials", ""],
      ["totp_factors", ""],
      ["recovery_codes", " AND used_at IS NULL"],
      ["sessions", ""],
    ] as const) {
      expect(
        Number(
          (
            await one(
              `SELECT count(*) AS n FROM ${table} WHERE user_id = $1 AND revoked_at IS NULL${extra}`,
              [s.subject.userId],
            )
          ).n,
        ),
        table,
      ).toBe(0);
    }
    expect(await validate(s.sessionA.token)).toHaveLength(1);
    const kinds = (
      await rows(owner(), "SELECT kind FROM auth_events WHERE user_id = $1", [s.subject.userId])
    ).map((r) => r.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["recovery_opened", "recovery_completed", "sessions_revoked_all"]),
    );
    const approvals = await rows(
      owner(),
      "SELECT detail FROM auth_events WHERE kind = 'recovery_approved' AND detail->>'request' = $1::text",
      [s.request],
    );
    expect(approvals.map((r) => Number(r.detail.validated_by)).sort()).toEqual(
      [s.v1.id, s.v2.id].sort(),
    );
    expect(JSON.stringify(await rows(owner(), "SELECT detail FROM auth_events"))).not.toContain(
      invitationToken,
    );
    await expect(completeRecovery(owner(), s.request, "operator")).rejects.toThrow();
    await expect(cancelRecovery(owner(), s.request, "late")).rejects.toThrow();
    const limited = generateToken();
    expect(
      (
        await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_redeem_invitation($1, $2)", [
          hashToken(invitationToken),
          hashToken(limited),
        ])
      )[0]!.out_status,
    ).toBe("ok");
    expect((await validate(limited))[0]!.out_aal).toBe(1);
    expect(
      (
        await rows(verifierLogin.pool, "SELECT * FROM auth_verifier_redeem_invitation($1, $2)", [
          hashToken(invitationToken),
          hashToken(generateToken()),
        ])
      )[0]!.out_status,
    ).toBe("rejected_invitation");
    expect((await one("SELECT state FROM users WHERE id = $1", [s.subject.userId])).state).toBe(
      "recovering",
    );
  });

  it("a cancelled recovery cannot be completed, a completed one cannot be edited, and operator identities can only be revoked", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario();
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    await approveRecovery(owner(), s.request, s.b.userId, s.v2);
    await age(s.request);
    await cancelRecovery(owner(), s.request, "mistake");
    await expect(completeRecovery(owner(), s.request, "operator")).rejects.toThrow();
    expect(
      await code(
        owner(),
        "UPDATE recovery_requests SET cancelled_at = NULL, completed_at = now() WHERE id = $1",
        [s.request],
      ),
    ).toBe("23514");
    const other = await scenario();
    await approveRecovery(owner(), other.request, other.a.userId, other.v1);
    await approveRecovery(owner(), other.request, other.b.userId, other.v2);
    await age(other.request);
    await completeRecovery(owner(), other.request, "operator");
    expect(
      await code(
        owner(),
        "UPDATE recovery_requests SET completed_at = now() + interval '1 hour' WHERE id = $1",
        [other.request],
      ),
    ).toBe("23514");
    for (const sql of [
      "UPDATE operator_identities SET label = 'renamed' WHERE id = $1",
      "UPDATE operator_identities SET kind = 'emergency_authorizer' WHERE id = $1",
      "UPDATE operator_identities SET proof_hash = decode(repeat('ab', 32), 'hex') WHERE id = $1",
      "DELETE FROM operator_identities WHERE id = $1",
    ]) {
      expect(await code(owner(), sql, [s.v1.id]), sql).toBe("23514");
    }
    await revokeOperator(owner(), s.v1.id);
    expect(
      await code(owner(), "UPDATE operator_identities SET revoked_at = NULL WHERE id = $1", [
        s.v1.id,
      ]),
    ).toBe("23514");
    await expect(revokeOperator(owner(), s.v1.id)).rejects.toThrow();
  });

  it("the emergency procedure cannot bypass what the normal one guarantees", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario(true);
    // Still needs two distinct, active approver users who are not the subject.
    expect(await rawApprove(s.request, s.subject.userId, s.v1.id, s.v1.token)).toBe("23514");
    const invited = await makeUser("invited");
    expect(await rawApprove(s.request, invited.userId, s.v1.id, s.v1.token)).toBe("23514");
    // The validators are still authenticated registered identities; the authorizer cannot validate.
    expect(await rawApprove(s.request, s.a.userId, s.authorizer.id, s.authorizer.token)).toBe(
      "23514",
    );
    expect(await rawApprove(s.request, s.a.userId, s.v1.id, "free text")).toBe("23514");
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    await age(s.request);
    // One approver is not enough, even in an emergency and after the delay.
    expect(
      await code(owner(), "UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [
        s.request,
      ]),
    ).toBe("23514");
    await approveRecovery(owner(), s.request, s.b.userId, s.v1);
    // A revoked validator no longer counts in an emergency either.
    await revokeOperator(owner(), s.v1.id);
    expect(
      await code(owner(), "UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [
        s.request,
      ]),
    ).toBe("23514");
    // The flag, window and authorizer cannot be edited to turn a normal request into an emergency one.
    const normal = await scenario(false);
    for (const sql of [
      "UPDATE recovery_requests SET emergency = true, emergency_authorized_by = " +
        s.authorizer.id +
        " WHERE id = $1",
      "UPDATE recovery_requests SET emergency_authorized_by = " +
        s.authorizer.id +
        " WHERE id = $1",
    ]) {
      expect(["23514"], sql).toContain(await code(owner(), sql, [normal.request]));
    }
    // Its delay is the same 24 hours as the normal one's.
    const windows = await rows(
      owner(),
      "SELECT not_before - opened_at AS w FROM recovery_requests WHERE id = ANY($1::bigint[])",
      [[s.request, normal.request]],
    );
    for (const row of windows) expect(row.w.days ?? 0).toBeGreaterThanOrEqual(1);
    // A revoked authorizer cannot open an emergency request.
    const authorizer = await makeOperator("emergency_authorizer");
    await revokeOperator(owner(), authorizer.id);
    await expect(openRecovery(owner(), s.a.userId, s.opener, authorizer)).rejects.toThrow();
  });

  it("proof tokens never appear in error messages, the audit trail, any table or the operator process output", async (context) => {
    if (!enabled) return context.skip();
    const s = await scenario(true);
    const tokens = [s.opener.token, s.v1.token, s.v2.token, s.authorizer.token];
    const messages: string[] = [];
    const attempt = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        messages.push(String((error as Error).message), JSON.stringify(error));
      }
    };
    await attempt(() =>
      approveRecovery(owner(), s.request, s.a.userId, { id: s.v2.id, token: s.v1.token }),
    );
    await attempt(() => approveRecovery(owner(), s.request, s.subject.userId, s.v1));
    await attempt(() => openRecovery(owner(), s.a.userId, { id: s.opener.id, token: s.v1.token }));
    await attempt(() =>
      openRecovery(owner(), s.a.userId, s.opener, { id: s.authorizer.id, token: s.v2.token }),
    );
    await attempt(() => completeRecovery(owner(), s.request, "operator"));
    await approveRecovery(owner(), s.request, s.a.userId, s.v1);
    for (const token of tokens)
      for (const message of messages) expect(message).not.toContain(token);
    const tables = [
      "operator_identities",
      "recovery_requests",
      "recovery_approvals",
      "auth_events",
      "users",
      "sessions",
    ];
    for (const table of tables) {
      const dump = (
        await one(`SELECT coalesce(string_agg(t::text, ' '), '') AS text FROM ${table} t`)
      ).text as string;
      for (const token of tokens) {
        expect(dump, table).not.toContain(token);
        expect(dump, table).not.toContain(Buffer.from(token).toString("hex"));
      }
    }
    // Neither the failing attempts nor the stored rows kept any proof column value.
    expect(
      Number(
        (
          await one(
            "SELECT count(*) AS n FROM recovery_requests WHERE opener_proof IS NOT NULL OR authorizer_proof IS NOT NULL",
          )
        ).n,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await one(
            "SELECT count(*) AS n FROM recovery_approvals WHERE validator_proof IS NOT NULL",
          )
        ).n,
      ),
    ).toBe(0);
  });

  it("session_replication_role exists only in the guarded test fixture and in tests that prove its refusal", () => {
    const root = process.cwd();
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          /\.(ts|tsx|mjs|js|sql)$/.test(entry.name) &&
          readFileSync(path, "utf8").includes("session_replication_role")
        ) {
          offenders.push(path.slice(root.length + 1).replaceAll("\\", "/"));
        }
      }
    };
    for (const dir of ["src", "scripts", "drizzle"]) walk(join(root, dir));
    expect(offenders).toEqual([]);
  });

  it("the operator and the verifier keep separate credentials: no table or function gives one the other's power", async (context) => {
    if (!enabled) return context.skip();
    expect(await code(verifierLogin.pool, "SELECT * FROM users")).toBe("42501");
    expect(() => assertOperatorEnvironment({ DATABASE_URL_AUTH_VERIFIER: "postgres://x" })).toThrow(
      /verifier/,
    );
    expect(() => assertOperatorEnvironment({ AUTH_TOTP_KEY: "00" })).toThrow(/verifier/);
    expect(() => assertOperatorEnvironment({ AUTH_CHANNEL_SECRET: "00" })).toThrow(/verifier/);
    expect(() =>
      assertOperatorEnvironment({
        DATABASE_URL: "postgres://owner",
        AUTH_OPERATOR_TOKEN: "t",
        AUTH_EMERGENCY_TOKEN: "t",
      }),
    ).not.toThrow();
  });
});

describe("concurrent revocation is never lost", () => {
  async function waitForLockWait(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const waiting = await rows(
        owner(),
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'",
      );
      if (waiting.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the concurrent call never waited on the lock");
  }

  it("a login that races with disabling the user ends with no session", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const { challengeId } = await issueLogin();
    const holder = await owner().connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [user.userId]);
      await holder.query("UPDATE users SET state = 'disabled', disabled_at = now() WHERE id = $1", [
        user.userId,
      ]);
      await holder.query("UPDATE webauthn_credentials SET revoked_at = now() WHERE user_id = $1", [
        user.userId,
      ]);
      const login = completeLogin(challengeId, user.credentialRow);
      await waitForLockWait();
      await holder.query("COMMIT");
      const result = await login;
      expect(result.status).toMatch(/^rejected_/);
      expect(await validate(result.token)).toHaveLength(0);
      expect(
        Number(
          (await one("SELECT count(*) AS n FROM sessions WHERE user_id = $1", [user.userId])).n,
        ),
      ).toBe(0);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("a validation that races with a revocation sees the revocation", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const session = await makeSession(user.userId, { aal: 2 });
    const holder = await owner().connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "UPDATE sessions SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1",
        [session.id],
      );
      const pending = validate(session.token);
      await waitForLockWait();
      await holder.query("COMMIT");
      expect(await pending).toHaveLength(0);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });

  it("revoking a credential while a login is in flight leaves no session behind", async (context) => {
    if (!enabled) return context.skip();
    const user = await makeUser();
    const { challengeId } = await issueLogin();
    const holder = await owner().connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [user.userId]);
      await holder.query(
        "UPDATE webauthn_credentials SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1",
        [user.credentialRow],
      );
      const login = completeLogin(challengeId, user.credentialRow);
      await waitForLockWait();
      await holder.query("COMMIT");
      expect((await login).status).toBe("rejected_credential");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });
});

describe("what the log may and may not contain", () => {
  it("no event holds a token, a hash of one, a code or a secret", async (context) => {
    if (!enabled) return context.skip();
    const events = await rows(owner(), "SELECT kind, detail::text AS detail FROM auth_events");
    expect(events.length).toBeGreaterThan(10);
    for (const event of events) {
      expect(String(event.detail), String(event.kind)).not.toMatch(/[A-Za-z0-9_-]{40,}/);
      expect(String(event.detail), String(event.kind)).not.toMatch(/\\x[0-9a-f]{16,}/i);
    }
    expect(
      await code(
        owner(),
        "INSERT INTO auth_events (kind, detail) VALUES ('x', jsonb_build_object('a', repeat('a', 3000)))",
      ),
    ).toBe("23514");
  });
});
