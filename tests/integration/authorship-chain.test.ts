import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import { registerOperator, type OperatorProof } from "../../src/auth/operator.ts";
import {
  completeRoleGrant,
  openRoleGrant,
  revokeRoleAssignment,
} from "../../src/auth/role-operator.ts";
import { generateToken, hashToken } from "../../src/auth/tokens.ts";
import {
  CHAIN_VERSION,
  DEFERRED_AUTHORIZATION_TARGETS,
  SUPPORTED_AUTHORIZATION_TARGETS,
  GENESIS_HASH,
  canonicalEvent,
  computeRowHash,
  readEventPage,
  verifyChain,
} from "../../src/db/chain.ts";
import {
  DirectorySink,
  anchorHash,
  exportAnchor,
  postgresChainSource,
  verifyAnchors,
  type Anchor,
} from "../../src/db/anchors.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";
import { createKit } from "./workflow-kit.ts";

// Stage S4, phase 0009, with real PostgreSQL roles and real connections. Everything is synthetic:
// users, sessions, operators and tokens are generated here in throwaway databases. No permission is
// enabled by the migration; the "live" database enables three of them as a FIXTURE (superuser) and
// installs test-only functions, owned by the definer, that stand for the moderation operations of
// the later phases. Every "must be refused" statement is sent by a login that is a plain member of
// the role under test.

interface World {
  disposable: DisposableDatabase;
  admin: LoginRole;
  pub: LoginRole;
  verifier: LoginRole;
  exporter: LoginRole;
  plain: LoginRole;
}
let enabled = false;
let superuser = false;
let fresh: World;
let live: World;

let seq = 0;
const unique = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

async function code(pool: Pool | PoolClient, sql: string, params: unknown[] = []) {
  try {
    await pool.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}
async function rows(pool: Pool | PoolClient, sql: string, params: unknown[] = []) {
  return (await pool.query(sql, params)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const count = async (pool: Pool, table: string) =>
  Number((await rows(pool, `SELECT count(*)::int AS n FROM ${table}`))[0]!.n);

async function migratedDatabase(): Promise<DisposableDatabase> {
  const disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  return disposable;
}
async function withLogins(disposable: DisposableDatabase): Promise<World> {
  return {
    disposable,
    admin: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_admin"),
    pub: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public"),
    verifier: await createLoginRole(disposable.pool, disposable.name, "megagrupos_auth_verifier"),
    exporter: await createLoginRole(disposable.pool, disposable.name, "megagrupos_chain_exporter"),
    plain: await createLoginRole(disposable.pool, disposable.name, null),
  };
}
async function dropWorld(world: World | undefined) {
  if (!world) return;
  for (const login of [world.admin, world.pub, world.verifier, world.exporter, world.plain]) {
    await login?.drop();
  }
  await world.disposable.drop();
}
const logins = (w: World) => [w.admin, w.pub, w.verifier, w.exporter, w.plain];

// ---- fixtures -----------------------------------------------------------------------------------
const owner = (w: World) => w.disposable.pool;
async function makeUser(w: World, state = "active"): Promise<number> {
  const result = await rows(
    owner(w),
    "INSERT INTO users (email, display_name, state, activated_at) VALUES ($1, 'Teste', $2, CASE WHEN $2 = 'active' THEN now() END) RETURNING id",
    [`u${unique()}@example.test`, state],
  );
  return Number(result[0]!.id);
}
async function makeSession(w: World, userId: number, ttlSeconds = 8 * 3600, reauthMinutesAgo = 0) {
  const token = generateToken();
  const cred = await rows(
    owner(w),
    "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES ($1, $2, $3, 'singleDevice', 's') RETURNING id",
    [userId, randomBytes(32), randomBytes(65)],
  );
  const challenge = await rows(
    owner(w),
    "INSERT INTO webauthn_challenges (challenge, purpose, expires_at, consumed_at) VALUES ($1, 'login', now() + interval '2 minutes', now()) RETURNING id",
    [randomBytes(32)],
  );
  const verification = await rows(
    owner(w),
    "INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin) VALUES ($1, 'login', 2, $2, $3, true, 'http://localhost:3000') RETURNING id",
    [userId, cred[0]!.id, challenge[0]!.id],
  );
  await owner(w).query(
    `INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, reauthenticated_at)
     VALUES ($1, $2, 2, 'passkey', $3, now() + make_interval(secs => $4::int), now() - make_interval(mins => $5::int))`,
    [hashToken(token), userId, verification[0]!.id, ttlSeconds, reauthMinutesAgo],
  );
  return token;
}
let operatorSeq = 0;
async function makeOperator(w: World): Promise<OperatorProof> {
  const created = await registerOperator(
    owner(w),
    `s4-${unique()}-${operatorSeq++}`,
    "responsible",
  );
  return { id: created.operatorId, token: created.token };
}
/** A completed grant through the real operator workflow (moderator_general is not a risky role). */
async function grant(w: World, userId: number, role: string, scope: string) {
  const opener = await makeOperator(w);
  const request = await openRoleGrant(owner(w), { userId, role, scope, days: 30 }, opener);
  return completeRoleGrant(owner(w), request, opener);
}
/** A moderator: user + session + moderator_general/general assignment. */
async function moderator(w: World, ttlSeconds?: number) {
  const userId = await makeUser(w);
  const assignment = await grant(w, userId, "moderator_general", "general");
  const token = await makeSession(w, userId, ttlSeconds);
  return { userId, assignment, token, hash: hashToken(token) };
}

// Test-only moderation "operations", owned by the definer like the real ones will be.
const TEST_FUNCTIONS = `
CREATE FUNCTION t_suspend(p_hash bytea, p_community bigint, p_mode text DEFAULT 'ok', p_other bigint DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint;
BEGIN
  PERFORM 1 FROM communities WHERE id = p_community FOR UPDATE;
  v_auth := moderation_open_authorization(p_hash, 'community.suspend', 'community', p_community, 'suspend',
    moderation_event_payload_hash('published', 'suspended', 'policy_violation'));
  IF p_mode = 'open_only' THEN RETURN v_auth; END IF;
  IF p_mode <> 'no_update' THEN UPDATE communities SET status = 'suspended' WHERE id = p_community; END IF;
  IF p_mode = 'no_event' THEN RETURN v_auth; END IF;
  IF p_mode = 'structural' THEN
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_community, 'suspend', 'published', 'suspended', 'policy_violation', 'structural');
  ELSIF p_mode = 'forged_actor' THEN
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind, actor_id, actor_role, permission)
      VALUES (p_community, 'suspend', 'published', 'suspended', 'policy_violation', 'human', p_other, 'moderator_general', 'community.suspend');
  ELSIF p_mode = 'bad_reason' THEN
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_community, 'suspend', 'published', 'suspended', 'spam', 'human');
  ELSIF p_mode = 'cross' THEN
    INSERT INTO verification_logs (community_id, outcome, method, actor_kind)
      VALUES (p_community, 'active', 'manual', 'human');
  ELSE
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_community, 'suspend', 'published', 'suspended', 'policy_violation', 'human');
    IF p_mode = 'double' THEN
      INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
        VALUES (p_community, 'suspend', 'published', 'suspended', 'policy_violation', 'human');
    END IF;
  END IF;
  RETURN v_auth;
END $$;

CREATE FUNCTION t_archive(p_hash bytea, p_community bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN moderation_open_authorization(p_hash, 'age.confirm', 'community', p_community, 'confirm_age_rating',
    moderation_event_payload_hash('general', 'general', NULL));
END $$;

CREATE FUNCTION t_verify(p_hash bytea, p_community bigint, p_mode text DEFAULT 'ok')
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint; v_at timestamptz := clock_timestamp();
BEGIN
  v_auth := moderation_open_authorization(p_hash, 'verification.record', 'community', p_community, 'record_verification',
    verification_payload_hash('active', 'manual', NULL, v_at));
  IF p_mode = 'structural' THEN
    INSERT INTO verification_logs (community_id, outcome, method, checked_at, actor_kind)
      VALUES (p_community, 'active', 'manual', v_at, 'structural');
    RETURN v_auth;
  END IF;
  INSERT INTO verification_logs (community_id, outcome, method, checked_at, actor_kind)
    VALUES (p_community, 'active', 'manual', v_at, 'human');
  IF p_mode = 'double' THEN
    INSERT INTO verification_logs (community_id, outcome, method, checked_at, actor_kind)
      VALUES (p_community, 'active', 'manual', v_at, 'human');
  END IF;
  RETURN v_auth;
END $$;

CREATE FUNCTION t_adult(p_community bigint, p_mode text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_mode = 'update' THEN
    UPDATE communities SET age_rating = 'adult' WHERE id = p_community;
  ELSE
    INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, age_rating, is_synthetic, status)
      VALUES ('group', 'adult-' || p_community, 'Sintetico', 'adult_' || p_community, 'https://t.me/adult_' || p_community, 'adult', true, 'pending');
  END IF;
END $$;

-- Deferred S1 checks (published community has one primary category) run at COMMIT as the committing
-- login; the real operations of phase 0010 must make them definer-run too. Fixture only here.
ALTER FUNCTION assert_published_has_one_primary(bigint) SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION communities_check_primary() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION community_categories_check_primary() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION assert_published_has_one_primary(bigint) OWNER TO megagrupos_definer;
ALTER FUNCTION communities_check_primary() OWNER TO megagrupos_definer;
ALTER FUNCTION community_categories_check_primary() OWNER TO megagrupos_definer;
ALTER FUNCTION t_suspend(bytea, bigint, text, bigint) OWNER TO megagrupos_definer;
ALTER FUNCTION t_archive(bytea, bigint) OWNER TO megagrupos_definer;
ALTER FUNCTION t_verify(bytea, bigint, text) OWNER TO megagrupos_definer;
ALTER FUNCTION t_adult(bigint, text) OWNER TO megagrupos_definer;
GRANT SELECT ON community_categories TO megagrupos_definer;
GRANT SELECT, UPDATE, INSERT, DELETE ON communities, community_change_pending, moderation_events, verification_logs TO megagrupos_definer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_suspend(bytea, bigint, text, bigint), t_archive(bytea, bigint),
  t_verify(bytea, bigint, text), t_adult(bigint, text) TO megagrupos_app_admin;
`;

beforeAll(async () => {
  const probe = await createDisposableDatabase();
  try {
    enabled = await canCreateRoles(probe.pool);
    superuser =
      (await rows(probe.pool, "SELECT rolsuper FROM pg_roles WHERE rolname = current_user"))[0]!
        .rolsuper === true;
  } finally {
    await probe.drop();
  }
  if (!enabled || !superuser) return;
  const first = await migratedDatabase();
  const second = await migratedDatabase();
  fresh = await withLogins(first);
  live = await withLogins(second);
  await live.disposable.pool.query(TEST_FUNCTIONS);
}, 120_000);
afterAll(async () => {
  await dropWorld(fresh);
  await dropWorld(live);
});

const kit = createKit(() => live?.disposable.pool, "s4");
const published = async () => Number((await kit.publishedCommunity()).id);
const suspend = (hash: Buffer, communityId: number, mode = "ok", other: number | null = null) =>
  live.admin.pool.query("SELECT t_suspend($1, $2, $3, $4) AS id", [hash, communityId, mode, other]);

// ---- 1. what migration 0009 ships ---------------------------------------------------------------
describe("migration 0009: structure only, nothing enabled, nothing callable", () => {
  it("only the thirteen permissions of phases 0010 to 0012 are enabled; no authorization, event or user exists; the head is at genesis", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(fresh);
    expect(
      (
        await rows(
          o,
          "SELECT permission FROM rbac_permissions WHERE status <> 'reserved' ORDER BY 1",
        )
      ).map((r) => r.permission),
    ).toEqual([
      "age.confirm",
      "audit.read",
      "community.archive",
      "community.publish",
      "community.restore",
      "community.suspend",
      "legal_hold.release",
      "report.dismiss.grave",
      "report.resolve",
      "report.resolve.grave",
      "submission.approve",
      "submission.review",
      "verification.record",
    ]);
    for (const table of ["moderation_authorizations", "moderation_events", "users", "sessions"]) {
      expect(await count(o, table), table).toBe(0);
    }
    const head = (await rows(o, "SELECT * FROM moderation_chain_head"))[0]!;
    expect(Number(head.length)).toBe(0);
    expect(Number(head.legacy_event_id)).toBe(0);
    expect(Buffer.from(head.last_hash).equals(GENESIS_HASH)).toBe(true);
    expect(await verifyChain(o)).toEqual([]);
    // age.reclassify, recovery.approve and the adult role stay reserved/unmapped at the end of S4.
    expect(
      (await rows(o, "SELECT status FROM rbac_permissions WHERE permission = 'age.reclassify'"))[0]!
        .status,
    ).toBe("reserved");
    expect(
      await rows(o, "SELECT 1 FROM rbac_role_permissions WHERE role = 'moderator_adult'"),
    ).toEqual([]);
  });

  it("no login role, and not PUBLIC, can execute the authorization primitives or touch the new tables", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(fresh);
    const functions = [
      "moderation_open_authorization(bytea, text, text, bigint, text, bytea)",
      "auth_authorize_detail(bytea, text, text, integer)",
      "auth_authorize(bytea, text, text, integer)",
    ];
    for (const login of logins(fresh)) {
      for (const fn of functions) {
        expect(
          (
            await rows(o, "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok", [
              login.name,
              fn,
            ])
          )[0]!.ok,
          `${login.name} ${fn}`,
        ).toBe(false);
      }
      for (const table of ["moderation_authorizations", "moderation_chain_head"]) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          expect(
            (
              await rows(o, "SELECT has_table_privilege($1, $2, $3) AS ok", [
                login.name,
                table,
                privilege,
              ])
            )[0]!.ok,
            `${login.name} ${table} ${privilege}`,
          ).toBe(false);
        }
      }
    }
    for (const fn of functions) {
      expect(
        (
          await rows(
            o,
            "SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok",
            [fn],
          )
        )[0]!.ok,
      ).toBe(false);
    }
    // Direct attempts fail with insufficient_privilege.
    const admin = fresh.admin.pool;
    expect(
      await code(
        admin,
        "SELECT moderation_open_authorization($1, 'community.suspend', 'community', 1, 'suspend', $2)",
        [randomBytes(32), randomBytes(32)],
      ),
    ).toBe("42501");
    expect(
      await code(admin, "SELECT * FROM auth_authorize_detail($1, 'audit.read', 'global', 0)", [
        randomBytes(32),
      ]),
    ).toBe("42501");
    expect(
      await code(admin, "SELECT * FROM auth_authorize($1, 'audit.read', 'global', 0)", [
        randomBytes(32),
      ]),
    ).toBe("42501");
    expect(await code(admin, "INSERT INTO moderation_authorizations (user_id) VALUES (1)")).toBe(
      "42501",
    );
    for (const sql of [
      "UPDATE moderation_chain_head SET length = 99",
      "DELETE FROM moderation_chain_head",
    ]) {
      expect(await code(admin, sql), sql).toBe("42501");
    }
  });

  it("only the exporter role can call the two read-only chain functions, and nothing else", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const exporter = fresh.exporter.pool;
    const snapshot = (await rows(exporter, "SELECT * FROM moderation_chain_snapshot()"))[0]!;
    expect(Number(snapshot.out_length)).toBe(0);
    expect(
      (await rows(exporter, "SELECT * FROM moderation_chain_proof(0)"))[0]!.out_row_hash,
    ).toBeTruthy();
    for (const sql of [
      "SELECT * FROM moderation_events",
      "SELECT * FROM moderation_chain_head",
      "SELECT * FROM users",
      "SELECT * FROM auth_authorize_detail('\\x00'::bytea, 'audit.read', 'global', 0)",
    ]) {
      expect(await code(exporter, sql), sql).toBe("42501");
    }
    for (const login of [fresh.admin, fresh.pub, fresh.verifier, fresh.plain]) {
      // 42501, or 42883 when the login cannot even see the schema (no USAGE): either way, refused.
      expect(["42501", "42883"], login.name).toContain(
        await code(login.pool, "SELECT * FROM moderation_chain_snapshot()"),
      );
      expect(["42501", "42883"], login.name).toContain(
        await code(login.pool, "SELECT * FROM moderation_chain_proof(1)"),
      );
    }
  });

  it("communities, submissions and reports are supported (0011): the CHECK, the function and the constant agree, and other targets are refused", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(fresh);
    expect([...SUPPORTED_AUTHORIZATION_TARGETS]).toEqual(["community", "submission", "report"]);
    const check = (
      await rows(
        o,
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'moderation_authorizations_target'",
      )
    )[0]!.def as string;
    for (const kind of SUPPORTED_AUTHORIZATION_TARGETS) expect(check).toContain(`'${kind}'`);
    for (const kind of DEFERRED_AUTHORIZATION_TARGETS) expect(check).not.toContain(kind);
    const body = (
      await rows(
        o,
        "SELECT prosrc FROM pg_proc WHERE oid = 'moderation_open_authorization(bytea, text, text, bigint, text, bytea)'::regprocedure",
      )
    )[0]!.prosrc as string;
    expect(body).toMatch(/p_target_kind NOT IN \('community', 'submission', 'report'\)/);
    // the superuser owner can call it: a submission/report target is refused before anything is read
    for (const kind of [...DEFERRED_AUTHORIZATION_TARGETS, "unknown"]) {
      expect(
        await code(
          o,
          "SELECT moderation_open_authorization($1, 'submission.approve', $2, 1, 'approve', $3)",
          [randomBytes(32), kind, randomBytes(32)],
        ),
        kind,
      ).toBe("42501");
      expect(
        await code(
          o,
          "INSERT INTO moderation_authorizations (txid, user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind, target_id, action, payload_hash, valid_until) VALUES (1, 1, 'r', 'p', 'general', 1, 1, 'moderation_events', $1, 1, 'approve', $2, now())",
          [kind, randomBytes(32)],
        ),
        kind,
      ).not.toBeNull();
    }
    // the documented contract exists
    const doc = await readFile(join(process.cwd(), "docs", "DATABASE.md"), "utf8");
    expect(doc).toContain("Contrato de extensão 0010/0011");
  });

  it("static checks of the call graph: who cites the authorization table, who opens an authorization", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(fresh);
    const names = async (pattern: string) =>
      (
        await rows(
          o,
          `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND prosrc ~ $1 ORDER BY proname`,
          [pattern],
        )
      ).map((r) => r.proname);
    // Only the opener inserts into the table; only it and the two consumers change it.
    expect(await names("INSERT INTO\\s+moderation_authorizations")).toEqual([
      "moderation_open_authorization",
      "moderation_open_decision_authorization",
    ]);
    expect(await names("\\m(INSERT INTO|UPDATE)\\s+moderation_authorizations")).toEqual([
      "moderation_events_consume_authorization",
      "moderation_open_authorization",
      "moderation_open_decision_authorization",
      "verification_logs_consume_authorization",
    ]);
    // Only the decision functions of phases 0010 and 0011 open an authorization.
    expect(await names("moderation_open_authorization\\(")).toEqual([
      "moderation_apply_status",
      "moderation_approve_submission",
      "moderation_record_verification",
      "moderation_reject_submission",
      "moderation_resolve_report",
    ]);
    // auth_authorize_detail is called by exactly the wrapper, the two openers, the audit read and the
    // four phase-0012 functions that identify the caller (open, cancel, complete, resolve a grave report).
    expect(await names("auth_authorize_detail\\(")).toEqual([
      "auth_authorize",
      "moderation_audit_events",
      "moderation_cancel_approval",
      "moderation_complete_approval",
      "moderation_open_approval",
      "moderation_open_authorization",
      "moderation_open_decision_authorization",
      "moderation_resolve_grave_report",
    ]);
    const source = (
      await rows(
        o,
        "SELECT prosrc FROM pg_proc WHERE oid = 'moderation_open_authorization(bytea, text, text, bigint, text, bytea)'::regprocedure",
      )
    )[0]!.prosrc as string;
    const body = source.replace(/--[^\n]*/g, "");
    expect(body.indexOf("auth_authorize_detail(")).toBeGreaterThan(-1);
    expect(body.indexOf("auth_authorize_detail(")).toBeLessThan(
      body.indexOf("INSERT INTO moderation_authorizations"),
    );
    expect(body).not.toMatch(/p_user|p_role|p_session|p_assignment/);
    expect(
      (
        await rows(
          o,
          "SELECT prosecdef FROM pg_proc WHERE oid = 'moderation_open_authorization(bytea, text, text, bigint, text, bytea)'::regprocedure",
        )
      )[0]!.prosecdef,
    ).toBe(false);
  });
});

// ---- 2. auth_authorize_detail keeps the S3 contract ---------------------------------------------------
describe("auth_authorize_detail and the auth_authorize wrapper", () => {
  it("the wrapper returns exactly the four S3 fields; the detail adds the session and assignment it locked", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const o = owner(live);
    const cases: [string, string, string, Buffer][] = [
      ["community.suspend", "general", "allowed", m.hash],
      ["community.suspend", "global", "wrong scope", m.hash],
      ["community.suspend", "adult", "adult scope", m.hash],
      ["age.confirm", "general", "reserved permission", m.hash],
      ["community.suspend", "general", "unknown token", hashToken(generateToken())],
      ["audit.read", "global", "reserved, no role", m.hash],
    ];
    for (const [permission, scope, label, hash] of cases) {
      const wrapped = (
        await rows(o, "SELECT * FROM auth_authorize($1, $2, $3, 0)", [hash, permission, scope])
      )[0]!;
      const detail = (
        await rows(o, "SELECT * FROM auth_authorize_detail($1, $2, $3, 0)", [
          hash,
          permission,
          scope,
        ])
      )[0]!;
      for (const key of ["out_user_id", "out_role", "out_scope", "out_permission"]) {
        expect(wrapped[key], `${label} ${key}`).toEqual(detail[key]);
      }
      expect(Object.keys(wrapped).sort()).toEqual([
        "out_permission",
        "out_role",
        "out_scope",
        "out_user_id",
      ]);
      if (label === "allowed") {
        expect(Number(detail.out_user_id)).toBe(m.userId);
        expect(detail.out_role).toBe("moderator_general");
        const session = (
          await rows(o, "SELECT id, user_id FROM sessions WHERE token_hash = $1", [m.hash])
        )[0]!;
        expect(Number(detail.out_session_id)).toBe(Number(session.id));
        expect(Number(detail.out_role_assignment_id)).toBe(m.assignment);
        const assignment = (
          await rows(
            o,
            "SELECT user_id, role, scope, revoked_at FROM role_assignments WHERE id = $1",
            [m.assignment],
          )
        )[0]!;
        expect(Number(assignment.user_id)).toBe(m.userId);
        expect(assignment.revoked_at).toBeNull();
      } else {
        expect(wrapped.out_user_id, label).toBeNull();
        expect(detail.out_session_id, label).toBeNull();
        expect(detail.out_role_assignment_id, label).toBeNull();
      }
    }
  });

  it("the caller still cannot move the reauthentication window (the S3 guarantee, now in the detail function)", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    const userId = await makeUser(live);
    await grant(live, userId, "moderator_general", "general");
    const stale = await makeSession(live, userId, 8 * 3600, 30); // reauthenticated 30 minutes ago
    for (const recent of [null, 0, -1, 1, 600, 601, 100000]) {
      const r = (
        await rows(
          o,
          "SELECT * FROM auth_authorize_detail($1, 'community.restore', 'general', $2)",
          [hashToken(stale), recent],
        )
      )[0]!;
      expect(r.out_user_id, `recent=${recent}`).toBeNull();
    }
    const fresher = await makeSession(live, userId, 8 * 3600, 0);
    for (const recent of [null, 0, -1, 100000]) {
      const r = (
        await rows(
          o,
          "SELECT * FROM auth_authorize_detail($1, 'community.restore', 'general', $2)",
          [hashToken(fresher), recent],
        )
      )[0]!;
      expect(Number(r.out_user_id), `recent=${recent}`).toBe(userId);
    }
  });

  it("deadlines use the real clock: a transaction that waits past the expiry of the session is refused", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const userId = await makeUser(live);
    await grant(live, userId, "moderator_general", "general");
    const shortLived = await makeSession(live, userId, 2); // expires in 2 seconds
    const hash = hashToken(shortLived);
    const before = (
      await rows(
        owner(live),
        "SELECT * FROM auth_authorize($1, 'community.suspend', 'general', 0)",
        [hash],
      )
    )[0]!;
    expect(Number(before.out_user_id)).toBe(userId);
    const client = await owner(live).connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT now()"); // the transaction clock is fixed here
      await client.query("SELECT pg_sleep(2.6)");
      const after = (
        await rows(client, "SELECT * FROM auth_authorize($1, 'community.suspend', 'general', 0)", [
          hash,
        ])
      )[0]!;
      expect(after.out_user_id).toBeNull();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const source = (
      await rows(
        owner(live),
        "SELECT prosrc FROM pg_proc WHERE oid = 'auth_resolve_session(bytea, smallint, integer, boolean, boolean)'::regprocedure",
      )
    )[0]!.prosrc as string;
    const comparisons = source
      .replace(/--[^\n]*/g, "")
      .split("\n")
      .filter((line) => /expires_at|last_used_at \+|reauthenticated_at \+/.test(line));
    expect(comparisons.length).toBeGreaterThan(0);
    for (const line of comparisons) expect(line).not.toMatch(/\bnow\(\)/);
  });
});

// ---- 3. one authorization, one event ---------------------------------------------------------------------
describe("authorization -> event: single use, no forgery, no replay, whole rollback", () => {
  it("the happy path: the author comes from the database, the event is chained, the authorization is spent", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const community = await published();
    const beforeEvents = await count(owner(live), "moderation_events");
    const result = await suspend(m.hash, community);
    const authorizationId = Number(result.rows[0].id);
    const event = (
      await rows(owner(live), "SELECT * FROM moderation_events WHERE community_id = $1", [
        community,
      ])
    )[0]!;
    expect(event.actor_kind).toBe("human");
    expect(Number(event.actor_id)).toBe(m.userId);
    expect(event.actor_role).toBe("moderator_general");
    expect(event.permission).toBe("community.suspend");
    expect(Number(event.authorization_id)).toBe(authorizationId);
    expect(event.chain_seq).not.toBeNull();
    expect(event.row_hash).not.toBeNull();
    const auth = (
      await rows(owner(live), "SELECT * FROM moderation_authorizations WHERE id = $1", [
        authorizationId,
      ])
    )[0]!;
    expect(auth.consumed).toBe(true);
    expect(Number(auth.session_id)).toBeGreaterThan(0);
    expect(Number(auth.role_assignment_id)).toBe(m.assignment);
    expect(auth.valid_until.getTime()).toBeGreaterThan(auth.opened_at.getTime());
    expect(await count(owner(live), "moderation_events")).toBe(beforeEvents + 1);
    expect(
      (await rows(owner(live), "SELECT status FROM communities WHERE id = $1", [community]))[0]!
        .status,
    ).toBe("suspended");
    expect(await verifyChain(owner(live))).toEqual([]);
  });

  it("every denial writes nothing: adult or missing community, no token, no role, expired session, reserved permission", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const outsider = await makeUser(live);
    const outsiderToken = await makeSession(live, outsider);
    const adult = Number((await kit.community({ rating: "adult", synthetic: true })).id);
    const general = await published();
    const snapshot = async () => [
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
      Number((await rows(owner(live), "SELECT length FROM moderation_chain_head"))[0]!.length),
    ];
    const before = await snapshot();
    const attempts: [string, Buffer, number][] = [
      ["adult community", m.hash, adult],
      ["missing community", m.hash, 2_000_000_000],
      ["unknown token", hashToken(generateToken()), general],
      ["no role", hashToken(outsiderToken), general],
    ];
    for (const [label, hash, community] of attempts) {
      const outcome = await code(live.admin.pool, "SELECT t_suspend($1, $2)", [hash, community]);
      expect(outcome, label).toBe("42501");
    }
    expect(await code(live.admin.pool, "SELECT t_archive($1, $2)", [m.hash, general])).toBe(
      "42501",
    ); // reserved
    const expired = await moderator(live, 1);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(await code(live.admin.pool, "SELECT t_suspend($1, $2)", [expired.hash, general])).toBe(
      "42501",
    );
    expect(await snapshot()).toEqual(before);
    expect(
      (await rows(owner(live), "SELECT status FROM communities WHERE id = $1", [general]))[0]!
        .status,
    ).toBe("published");
  });

  it("forgery: an event cannot carry another author, a structural label from the definer, or no authorization", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const other = await makeUser(live);
    const base = [
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
    ];
    const community = await published();
    // another person's id in the event
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'forged_actor', $3)", [
        m.hash,
        community,
        other,
      ]),
    ).toBe("23514");
    // a payload that differs from what was authorized
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'bad_reason')", [m.hash, community]),
    ).toBe("23514");
    // a definer function never writes structural events
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'structural')", [m.hash, community]),
    ).toBe("42501");
    // a human event without any authorization, even for the owner connection
    const direct = await code(
      owner(live),
      "INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind, actor_id, actor_role, permission, authorization_id) VALUES ($1, 'suspend', 'published', 'suspended', 'policy_violation', 'human', $2, 'moderator_general', 'community.suspend', 1)",
      [community, m.userId],
    );
    expect(direct).toBe("23514");
    // structural events must carry no author at all
    expect(
      await code(
        owner(live),
        "INSERT INTO moderation_events (community_id, action, actor_kind, actor_id) VALUES ($1, 'archive', 'structural', $2)",
        [community, m.userId],
      ),
    ).toBe("23514");
    // application roles cannot insert at all
    expect(
      await code(
        live.admin.pool,
        "INSERT INTO moderation_events (community_id, action) VALUES (1, 'suspend')",
      ),
    ).toBe("42501");
    expect(
      await code(
        live.pub.pool,
        "INSERT INTO moderation_events (community_id, action) VALUES (1, 'suspend')",
      ),
    ).toBe("42501");
    // set_config and role switching are not identity
    expect(await code(live.admin.pool, "SELECT set_config('app.actor_id', '1', false)")).toBeNull();
    expect(await code(live.admin.pool, "SET ROLE megagrupos_definer")).not.toBeNull();
    expect([
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
    ]).toEqual(base);
  });

  it("replay: a second event of the same transaction, and an authorization used in the other table, are refused and undone", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const community = await published();
    const before = [
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
      await count(owner(live), "verification_logs"),
    ];
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'double')", [m.hash, community]),
    ).toBe("23514");
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'cross')", [m.hash, community]),
    ).toBe("23514");
    expect(
      await code(live.admin.pool, "SELECT t_verify($1, $2, 'double')", [m.hash, community]),
    ).toBe("23514");
    expect([
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
      await count(owner(live), "verification_logs"),
    ]).toEqual(before);
    expect(
      (await rows(owner(live), "SELECT status FROM communities WHERE id = $1", [community]))[0]!
        .status,
    ).toBe("published");
    // uniqueness backs it up
    const names = (
      await rows(
        owner(live),
        "SELECT conname FROM pg_constraint WHERE conname IN ('moderation_events_authorization_key', 'verification_logs_authorization_key')",
      )
    )
      .map((r) => r.conname)
      .sort();
    expect(names).toEqual([
      "moderation_events_authorization_key",
      "verification_logs_authorization_key",
    ]);
  });

  it("an authorization opened and never used, or used with the INSERT dropped, fails the commit and leaves nothing", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const community = await published();
    const before = [
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
    ];
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'open_only')", [m.hash, community]),
    ).toBe("23514");
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'no_event')", [m.hash, community]),
    ).toBe("23514"); // also the community change
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'no_update')", [m.hash, community]),
    ).toBe("23514"); // event without its change
    // a trigger that silently drops the event after it consumed the authorization
    await owner(live)
      .query(`CREATE FUNCTION t_drop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER moderation_events_z9_drop BEFORE INSERT ON moderation_events FOR EACH ROW EXECUTE FUNCTION t_drop();`);
    try {
      expect(await code(live.admin.pool, "SELECT t_suspend($1, $2)", [m.hash, community])).toBe(
        "23514",
      );
    } finally {
      await owner(live).query(
        "DROP TRIGGER moderation_events_z9_drop ON moderation_events; DROP FUNCTION t_drop()",
      );
    }
    expect([
      await count(owner(live), "moderation_authorizations"),
      await count(owner(live), "moderation_events"),
    ]).toEqual(before);
    expect(await verifyChain(owner(live))).toEqual([]);
  });

  it("verification_logs: the same one-shot rule, and the record carries its author", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const community = await published();
    const result = await live.admin.pool.query("SELECT t_verify($1, $2) AS id", [
      m.hash,
      community,
    ]);
    const record = (
      await rows(owner(live), "SELECT * FROM verification_logs WHERE community_id = $1", [
        community,
      ])
    )[0]!;
    expect(record.actor_kind).toBe("human");
    expect(Number(record.actor_id)).toBe(m.userId);
    expect(record.permission).toBe("verification.record");
    expect(Number(record.authorization_id)).toBe(Number(result.rows[0].id));
    const auth = (
      await rows(
        owner(live),
        "SELECT event_table, consumed FROM moderation_authorizations WHERE id = $1",
        [record.authorization_id],
      )
    )[0]!;
    expect(auth).toEqual({ event_table: "verification_logs", consumed: true });
    expect(
      await code(live.admin.pool, "SELECT t_verify($1, $2, 'structural')", [m.hash, community]),
    ).toBe("42501");
    expect(
      await code(
        owner(live),
        "INSERT INTO verification_logs (community_id, outcome, method, actor_kind) VALUES ($1, 'active', 'manual', 'human')",
        [community],
      ),
    ).toBe("23514");
  });

  it("the authorization table is stamped by the database and changes only false -> true in its own transaction", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    const m = await moderator(live);
    const community = await published();
    await suspend(m.hash, community);
    const auth = (
      await rows(o, "SELECT id FROM moderation_authorizations ORDER BY id DESC LIMIT 1")
    )[0]!;
    for (const sql of [
      "UPDATE moderation_authorizations SET consumed = false WHERE id = $1",
      "UPDATE moderation_authorizations SET user_id = user_id WHERE id = $1",
      "DELETE FROM moderation_authorizations WHERE id = $1",
    ]) {
      expect(await code(o, sql, [auth.id]), sql).toBe("23514");
    }
    expect(await code(o, "TRUNCATE moderation_authorizations")).not.toBeNull();
    // txid, time and the flag are set by the trigger, whatever the INSERT says
    const client = await o.connect();
    try {
      await client.query("BEGIN");
      const stamped = (
        await rows(
          client,
          `INSERT INTO moderation_authorizations
             (txid, user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind, target_id, action, payload_hash, valid_until, consumed, opened_at)
           SELECT 1, user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind, target_id, action, payload_hash, now() + interval '1 minute', true, now() - interval '9 days'
             FROM moderation_authorizations WHERE id = $1
           RETURNING txid = txid_current() AS own_tx, consumed, opened_at > now() - interval '1 minute' AS recent`,
          [auth.id],
        )
      )[0]!;
      expect(stamped).toEqual({ own_tx: true, consumed: false, recent: true });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});

// ---- 4. the chain -------------------------------------------------------------------------------------------
const fixedEvent = () => ({
  chainSeq: "7",
  chainVersion: 1,
  id: "42",
  communityId: "9",
  categoryId: null,
  action: "suspend",
  fromValue: "publicado — ação ✓",
  toValue: "",
  reasonCode: null,
  actorKind: "human",
  actorId: "5",
  actorRole: "moderator_general",
  permission: "community.suspend",
  secondActorId: null,
  authorizationId: "3",
  createdUs: "1797847200123456",
});

describe("the global hash chain", () => {
  it("the SQL encoding and the independent TypeScript encoding agree on fixed vectors", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const e = fixedEvent();
    const sql = (
      await rows(
        owner(fresh),
        `SELECT encode(moderation_event_canonical(1::smallint, 7, 42, 9, NULL, 'suspend', 'publicado — ação ✓', '', NULL, 'human', 5,
           'moderator_general', 'community.suspend', NULL, 3, '2026-12-21 10:00:00.123456+00'::timestamptz), 'hex') AS hex`,
      )
    )[0]!.hex as string;
    expect(canonicalEvent(e).toString("hex")).toBe(sql);
    // empty string and NULL are different; the type byte is part of the bytes
    expect(canonicalEvent({ ...e, toValue: null }).equals(canonicalEvent(e))).toBe(false);
    // a fixed vector, so a change of either side is noticed
    const prev = GENESIS_HASH;
    expect(computeRowHash(prev, e).toString("hex")).toBe(EXPECTED_VECTOR);
    expect(GENESIS_HASH.toString("hex")).toBe(
      (
        await rows(
          owner(fresh),
          "SELECT encode(sha256(convert_to('megagrupos.moderation-chain.v1', 'UTF8')), 'hex') AS h",
        )
      )[0]!.h,
    );
  });

  it("serial and concurrent operations give positions 1..n without gaps, an intact chain and no deadlock", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const start = Number(
      (await rows(owner(live), "SELECT length FROM moderation_chain_head"))[0]!.length,
    );
    const communities: number[] = [];
    for (let i = 0; i < 9; i++) communities.push(await published());
    const outcomes = await Promise.allSettled(communities.map((c) => suspend(m.hash, c)));
    for (const outcome of outcomes) {
      expect(outcome.status).toBe("fulfilled");
    }
    const head = (await rows(owner(live), "SELECT length FROM moderation_chain_head"))[0]!;
    expect(Number(head.length)).toBe(start + 9);
    const seqs = (
      await rows(
        owner(live),
        "SELECT chain_seq FROM moderation_events WHERE chain_seq IS NOT NULL ORDER BY chain_seq",
      )
    ).map((r) => Number(r.chain_seq));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(await verifyChain(owner(live))).toEqual([]);
  });

  it("a revocation racing with operations never deadlocks, never writes after the revocation and never breaks the chain", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const communities: number[] = [];
    for (let i = 0; i < 6; i++) communities.push(await published());
    const revoke = (async () => {
      const operator = await makeOperator(live);
      await revokeRoleAssignment(owner(live), m.assignment, operator, "race");
    })();
    const results = await Promise.all([
      revoke.then(() => "revoked"),
      ...communities.map((c) => code(live.admin.pool, "SELECT t_suspend($1, $2)", [m.hash, c])),
    ]);
    for (const result of results.slice(1)) expect([null, "42501"]).toContain(result);
    expect(results).not.toContain("40P01");
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2)", [m.hash, await published()]),
    ).toBe("42501");
    expect(await verifyChain(owner(live))).toEqual([]);
  });

  it("the head moves only by one and cannot be edited, deleted or truncated; the history is append-only", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    for (const sql of [
      "UPDATE moderation_chain_head SET length = length + 2",
      "UPDATE moderation_chain_head SET length = length + 1, last_hash = '\\x00'::bytea || last_hash",
      "UPDATE moderation_chain_head SET chain_id = gen_random_uuid()",
      "DELETE FROM moderation_chain_head",
      "TRUNCATE moderation_chain_head",
      "INSERT INTO moderation_chain_head (id, last_hash) VALUES (2, '\\x00')",
      "UPDATE moderation_events SET to_value = 'x'",
      "DELETE FROM moderation_events",
      "TRUNCATE moderation_events",
    ]) {
      expect(await code(o, sql), sql).not.toBeNull();
    }
    // a head that moved without a matching event is refused at commit
    const client = await o.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE moderation_chain_head SET length = length + 1, last_hash = sha256('x'::bytea)",
      );
      await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "23514" });
    } finally {
      client.release();
    }
    expect(await verifyChain(o)).toEqual([]);
  });

  /** Runs a tamper (triggers off, as a superuser fixture) inside a transaction that is rolled back. */
  async function tampered(sql: string, params: unknown[] = []) {
    const client = await owner(live).connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(sql, params);
      return await verifyChain(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  it("tampering with a row, a position, an author, a link or a hash is detected by the verifier", async (context) => {
    if (!enabled || !superuser) return context.skip();
    expect(await count(owner(live), "moderation_events")).toBeGreaterThan(3);
    const content = await tampered(
      "UPDATE moderation_events SET to_value = 'tampered' WHERE chain_seq = 2",
    );
    expect(content.join("\n")).toContain("row_hash of position 2");
    const author = await tampered(
      "UPDATE moderation_events SET actor_id = 999999 WHERE chain_seq = 3",
    );
    expect(author.join("\n")).toContain("position 3");
    const removed = await tampered("DELETE FROM moderation_events WHERE chain_seq = 2");
    expect(removed.join("\n")).toContain("position 2 is missing");
    const link = await tampered(
      "UPDATE moderation_events SET prev_hash = sha256('x'::bytea) WHERE chain_seq = 3",
    );
    expect(link.join("\n")).toContain("prev_hash of position 3");
    const reorder = await tampered(
      "UPDATE moderation_events SET chain_seq = chain_seq + 1000 WHERE chain_seq = 2",
    );
    expect(reorder.join("\n")).toContain("position 2 is missing");
    const head = await tampered("UPDATE moderation_chain_head SET length = length - 1");
    expect(head.join("\n")).toContain("the head says");
    const forged = await tampered(
      "UPDATE moderation_events SET actor_kind = 'structural', actor_id = NULL, actor_role = NULL, permission = NULL, authorization_id = NULL WHERE chain_seq = 4",
    );
    expect(forged.length).toBeGreaterThan(0);
    const spent = await tampered(
      "UPDATE moderation_authorizations SET user_id = (SELECT min(id) FROM users WHERE id <> moderation_authorizations.user_id) WHERE id = (SELECT authorization_id FROM moderation_events WHERE chain_seq = 5)",
    );
    expect(spent.join("\n")).toContain("authorship");
    expect(await verifyChain(owner(live))).toEqual([]);
  });

  it("the BEFORE INSERT triggers of the history keep their order; an extra or disabled one is reported", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    const names = (
      await rows(
        o,
        `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'moderation_events' AND NOT t.tgisinternal AND (t.tgtype & 7) = 7 ORDER BY t.tgname`,
      )
    ).map((r) => r.tgname);
    expect(names).toEqual([
      "moderation_events_consume_change",
      "moderation_events_z1_authorization",
      "moderation_events_z2_chain",
    ]);
    const client = await o.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "CREATE FUNCTION t_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      );
      await client.query(
        "CREATE TRIGGER moderation_events_a0_noop BEFORE INSERT ON moderation_events FOR EACH ROW EXECUTE FUNCTION t_noop()",
      );
      expect((await verifyChain(client)).join("\n")).toContain(
        "BEFORE INSERT triggers of moderation_events",
      );
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE moderation_events DISABLE TRIGGER moderation_events_z2_chain",
      );
      expect((await verifyChain(client)).join("\n")).toContain(
        "moderation_events_z2_chain is not enabled",
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("compatibility with community_change_pending: one change, one event, whatever the new triggers do", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const m = await moderator(live);
    const community = await published();
    await suspend(m.hash, community);
    // the pending row was matched by the existing trigger and the settle check passed at commit
    expect(await kit.pendingCount()).toBe(0);
    const events = await kit.events(community);
    expect(events).toEqual([{ action: "suspend", from_value: "published", to_value: "suspended" }]);
    // a status change with no event still fails at commit (the S1/0005 rule is untouched)
    expect(
      await code(live.admin.pool, "SELECT t_suspend($1, $2, 'no_event')", [
        m.hash,
        await published(),
      ]),
    ).toBe("23514");
    expect(await kit.pendingCount()).toBe(0);
  });
});

// ---- 5. adult content ---------------------------------------------------------------------------------------
describe("no adult content in S4", () => {
  it("a definer function can neither create an adult community nor change an age rating", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const general = Number((await kit.community()).id);
    expect(await code(live.admin.pool, "SELECT t_adult($1, 'update')", [general])).toBe("42501");
    expect(await code(live.admin.pool, "SELECT t_adult($1, 'insert')", [general])).toBe("42501");
    expect(
      (await rows(owner(live), "SELECT age_rating FROM communities WHERE id = $1", [general]))[0]!
        .age_rating,
    ).toBe("general");
    // synthetic fixtures (superuser) are not affected: the guard restricts the definer only
    const fixture = await kit.community({ rating: "adult", synthetic: true });
    expect(fixture.age_rating).toBe("adult");
  });

  it("a human event can never reclassify age or name adult; the permissions of those actions stay reserved", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    const community = await published();
    expect(
      await code(
        o,
        "INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind) VALUES ($1, 'reclassify_age', 'general', 'adult', 'human')",
        [community],
      ),
    ).toBe("23514");
    expect(
      (
        await rows(
          o,
          "SELECT conname FROM pg_constraint WHERE conname = 'moderation_events_human_not_adult'",
        )
      ).length,
    ).toBe(1);
    expect(
      (
        await rows(
          o,
          "SELECT permission, status FROM rbac_permissions WHERE permission IN ('age.reclassify', 'age.confirm', 'legal_hold.release', 'recovery.approve') ORDER BY 1",
        )
      ).map((r) => `${r.permission}:${r.status}`),
    ).toEqual([
      "age.confirm:enabled",
      "age.reclassify:reserved",
      "legal_hold.release:enabled",
      "recovery.approve:reserved",
    ]);
    // the adult scope still authorizes nobody
    const m = await moderator(live);
    expect(
      (
        await rows(o, "SELECT * FROM auth_authorize($1, 'community.suspend', 'adult', 0)", [m.hash])
      )[0]!.out_user_id,
    ).toBeNull();
  });

  it("reviewers on submissions and reports are set only under an authorization of that very user", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    const userId = await makeUser(live);
    const name = unique();
    const submission = (
      await rows(
        o,
        "INSERT INTO submissions (type, title, raw_telegram_url, telegram_username, normalized_telegram_url) VALUES ('group', 'Envio', $1, $2, $1) RETURNING id",
        [`https://t.me/user_${name}`, `user_${name}`],
      )
    )[0]!;
    expect(
      await code(o, "UPDATE submissions SET reviewed_by = $2 WHERE id = $1", [
        submission.id,
        userId,
      ]),
    ).toBe("23514");
    expect(
      await code(o, "UPDATE submissions SET reviewed_by = 2000000000 WHERE id = $1", [
        submission.id,
      ]),
    ).not.toBeNull();
    expect(
      (await rows(o, "SELECT reviewed_by FROM submissions WHERE id = $1", [submission.id]))[0]!
        .reviewed_by,
    ).toBeNull();
  });
});

// ---- 6. external anchors ------------------------------------------------------------------------------------
describe("external anchors: signed, independent, and the only defence against a full rewrite", () => {
  const T0 = new Date("2030-01-01T00:00:00.000Z");
  const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000);
  let dir: string;
  const keys = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const publicKeys = { k1: keys.publicKey };
  const signer = { keyId: "k1", privateKey: keys.privateKey };
  const sinks = () => ({
    primary: new DirectorySink(join(dir, "primary")),
    witness: new DirectorySink(join(dir, "witness")),
  });
  const source = () => postgresChainSource(live.exporter.pool);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "mg-anchors-"));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const verify = (now: Date, extra: Partial<Parameters<typeof verifyAnchors>[0]> = {}) => {
    const { primary, witness } = sinks();
    return verifyAnchors({
      source: source(),
      primary,
      witnesses: [witness],
      publicKeys,
      now,
      ...extra,
    });
  };
  const codes = (problems: { code: number }[]) => [...new Set(problems.map((p) => p.code))].sort();

  it("exports on schedule: first anchor, nothing when not due, a heartbeat after a day, a forced one", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const { primary, witness } = sinks();
    expect(await verify(T0)).not.toEqual([]); // events exist and no anchor does
    const first = await exportAnchor({
      source: source(),
      primary,
      witnesses: [witness],
      signer,
      now: T0,
    });
    expect(first.status).toBe("written");
    expect(first.anchor!.anchorNo).toBe(1);
    expect(first.anchor!.prevAnchorHash).toBe("0".repeat(64));
    expect(
      (
        await exportAnchor({
          source: source(),
          primary,
          witnesses: [witness],
          signer,
          now: hours(0.5),
        })
      ).status,
    ).toBe("skipped");
    expect(
      (
        await exportAnchor({
          source: source(),
          primary,
          witnesses: [witness],
          signer,
          now: hours(25),
        })
      ).status,
    ).toBe("written");
    const forced = await exportAnchor({
      source: source(),
      primary,
      witnesses: [witness],
      signer,
      now: hours(25.1),
      force: true,
    });
    expect(forced.anchor!.anchorNo).toBe(3);
    expect(forced.anchor!.prevAnchorHash).toBe(anchorHash((await primary.list()).anchors[1]!));
    expect(await verify(hours(25.2))).toEqual([]);
  });

  it("the verifier needs two stores, signatures, continuity and the owner's last known record", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const { primary } = sinks();
    const stored = (await primary.list()).anchors;
    const single = await verifyAnchors({ source: source(), primary, publicKeys, now: hours(25.2) });
    expect(codes(single)).toEqual([5]);
    expect(
      await verifyAnchors({
        source: source(),
        primary,
        publicKeys,
        now: hours(25.2),
        allowSingleStore: true,
      }),
    ).toEqual([]);
    const last = stored.at(-1)!;
    expect(
      await verify(hours(25.2), { expected: { anchorNo: 3, anchorHash: anchorHash(last) } }),
    ).toEqual([]);
    // records beyond what the stores hold: they were deleted
    expect(
      codes(await verify(hours(25.2), { expected: { anchorNo: 4, anchorHash: "a".repeat(64) } })),
    ).toEqual([5]);
    expect(
      codes(await verify(hours(25.2), { expected: { anchorNo: 3, anchorHash: "b".repeat(64) } })),
    ).toEqual([5]);
    // unknown key and wrong key
    expect(codes(await verify(hours(25.2), { publicKeys: {} }))).toEqual([2]);
    expect(codes(await verify(hours(25.2), { publicKeys: { k1: other.publicKey } }))).toEqual([2]);
  });

  it("a missing, edited or shortened anchor in one store is detected", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const file = (store: string, n: number) =>
      join(dir, store, `anchor-${String(n).padStart(6, "0")}.json`);
    // edit a field of a signed record in the witness
    const original = await readFile(file("witness", 2), "utf8");
    const edited = JSON.parse(original) as Anchor;
    await writeFile(file("witness", 2), JSON.stringify({ ...edited, seq: "1" }));
    expect(codes(await verify(hours(25.2)))).toContain(2);
    expect(codes(await verify(hours(25.2)))).toContain(5);
    await writeFile(file("witness", 2), original);
    expect(await verify(hours(25.2))).toEqual([]);
    // a record removed from the end of the witness
    const third = await readFile(file("witness", 3), "utf8");
    await rm(file("witness", 3));
    expect(codes(await verify(hours(25.2)))).toEqual([5]);
    await writeFile(file("witness", 3), third);
    // a record removed from the middle of the primary store
    const second = await readFile(file("primary", 2), "utf8");
    await rm(file("primary", 2));
    expect(codes(await verify(hours(25.2)))).toContain(2);
    await writeFile(file("primary", 2), second);
    expect(await verify(hours(25.2))).toEqual([]);
  });

  it("an expected anchor that never came: a stale daily anchor and unanchored events are reported", async (context) => {
    if (!enabled || !superuser) return context.skip();
    // 27 hours after the last anchor: the daily one is missing
    expect(codes(await verify(hours(25.1 + 27)))).toEqual([3]);
    // a new event after the last anchor: fine while recent, reported once older than 2 hours
    const m = await moderator(live);
    await suspend(m.hash, await published());
    const realNow = new Date();
    const later = new Date(realNow.getTime() + 3 * 3_600_000);
    expect(await verify(realNow)).toEqual([]);
    expect(codes(await verify(later))).toEqual([3]);
    // anchoring it closes the gap
    const { primary, witness } = sinks();
    await exportAnchor({
      source: source(),
      primary,
      witnesses: [witness],
      signer,
      now: hours(25.3),
      force: true,
    });
    expect(await verify(later)).toEqual([]);
  });

  /** Superuser fixture: rewrites chain and head so that verifyChain passes again. */
  async function rewriteChain(client: PoolClient, mutate: string) {
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(mutate);
    let previous: Buffer = GENESIS_HASH;
    let cursor = "0";
    for (;;) {
      const page = await readEventPage(client, cursor, 500);
      if (page.length === 0) break;
      for (const { event } of page) {
        const row = computeRowHash(previous, event);
        await client.query(
          "UPDATE moderation_events SET prev_hash = $2, row_hash = $3 WHERE chain_seq = $1",
          [event.chainSeq, previous, row],
        );
        previous = row;
        cursor = event.chainSeq;
      }
    }
    await client.query("UPDATE moderation_chain_head SET last_hash = $1", [previous]);
  }

  it("a complete rewrite and a truncated tail pass the internal check and are caught by the anchors", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const o = owner(live);
    // rewrite: change an old event and recompute every link and the head
    let client = await o.connect();
    try {
      await client.query("BEGIN");
      await rewriteChain(
        client,
        "UPDATE moderation_events SET to_value = 'rewritten' WHERE chain_seq = 2",
      );
      expect(await verifyChain(client)).toEqual([]); // inside the database nothing looks wrong
      const { primary, witness } = sinks();
      const problems = await verifyAnchors({
        source: postgresChainSource(client),
        primary,
        witnesses: [witness],
        publicKeys,
        now: hours(25.4),
      });
      expect(codes(problems)).toEqual([4]);
      expect(problems.map((p) => p.message).join("\n")).toContain("history was rewritten");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    // truncated tail: drop the last events and move the head back
    client = await o.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("DELETE FROM moderation_events WHERE chain_seq > 3");
      // a careful attacker also removes the now-orphaned authorizations (verifyChain reports them otherwise)
      await client.query(
        "DELETE FROM moderation_authorizations a WHERE NOT EXISTS (SELECT 1 FROM moderation_events e WHERE e.authorization_id = a.id) AND NOT EXISTS (SELECT 1 FROM verification_logs v WHERE v.authorization_id = a.id)",
      );
      await client.query(
        "UPDATE moderation_chain_head SET length = 3, last_hash = (SELECT row_hash FROM moderation_events WHERE chain_seq = 3)",
      );
      expect(await verifyChain(client)).toEqual([]);
      const { primary, witness } = sinks();
      const problems = await verifyAnchors({
        source: postgresChainSource(client),
        primary,
        witnesses: [witness],
        publicKeys,
        now: hours(25.4),
      });
      expect(codes(problems)).toEqual([4]);
      expect(problems.map((p) => p.message).join("\n")).toMatch(
        /history lost or database reverted/,
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    // another chain entirely (restored elsewhere): the identity differs
    client = await o.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE moderation_chain_head SET chain_id = gen_random_uuid()");
      const { primary, witness } = sinks();
      const problems = await verifyAnchors({
        source: postgresChainSource(client),
        primary,
        witnesses: [witness],
        publicKeys,
        now: hours(25.4),
      });
      expect(codes(problems)).toEqual([4]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    expect(await verify(hours(25.4))).toEqual([]);
  });

  describe("db:verify-anchors as a command (fail-closed)", () => {
    const run = (args: string[], overrides: Record<string, string> = {}) => {
      const environment: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        DATABASE_URL_ANCHOR: live.exporter.url,
        ANCHOR_SINK_DIR: join(dir, "primary"),
        ANCHOR_WITNESS_DIR: join(dir, "witness"),
        ANCHOR_PUBLIC_KEYS_FILE: join(dir, "keys.json"),
        ...overrides,
      };
      const result = spawnSync(
        process.execPath,
        [
          "--no-warnings",
          "--experimental-strip-types",
          join(process.cwd(), "scripts", "db-verify-anchors.ts"),
          ...args,
        ],
        { cwd: dir, env: environment as NodeJS.ProcessEnv, encoding: "utf8" as const },
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };
    let reference: string[];

    beforeAll(async () => {
      const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
      await writeFile(join(dir, "keys.json"), JSON.stringify({ k1: pem }));
      const stored = (await sinks().primary.list()).anchors;
      reference = [
        "--expected-anchor-no",
        String(stored.length),
        "--expected-anchor-hash",
        anchorHash(stored.at(-1)!),
      ];
    });

    it("refuses without the reference, with only one value, and with invalid values", async (context) => {
      if (!enabled || !superuser) return context.skip();
      expect(run([]).status).toBe(1);
      expect(run([]).output).toContain("--expected-anchor-no");
      expect(run(reference.slice(0, 2)).status).toBe(1);
      expect(run(reference.slice(2)).status).toBe(1);
      expect(
        run(["--expected-anchor-no", "x", "--expected-anchor-hash", reference[3]!]).status,
      ).toBe(1);
      expect(run([reference[0]!, reference[1]!, "--expected-anchor-hash", "zz"]).status).toBe(1);
    });

    it("cannot waive the witness or single-store check outside the test mode", async (context) => {
      if (!enabled || !superuser) return context.skip();
      expect(run(reference, { ANCHOR_WITNESS_DIR: "" }).status).toBe(1);
      const waived = run([...reference, "--allow-single-store"], { ANCHOR_WITNESS_DIR: "" });
      expect(waived.status).toBe(1);
      expect(waived.output).toContain("--synthetic-test-mode");
      // the test mode is refused for a database that is not a disposable test database
      const wrongDatabase = run([...reference, "--synthetic-test-mode"], {
        DATABASE_URL_ANCHOR: live.exporter.url.replace(
          /\/megagrupos_test_[a-f0-9]{16}/,
          "/megagrupos_dev",
        ),
      });
      expect(wrongDatabase.status).toBe(1);
      expect(wrongDatabase.output).toContain("disposable test databases");
    });

    it("passes with every requirement, and a wrong reference fails with a non-zero code", async (context) => {
      if (!enabled || !superuser) return context.skip();
      const ok = run(reference);
      expect(ok.output).toContain("Anchor check passed");
      expect(ok.status).toBe(0);
      const wrong = run([
        "--expected-anchor-no",
        reference[1]!,
        "--expected-anchor-hash",
        "c".repeat(64),
      ]);
      expect(wrong.status).toBe(5);
      // the limited synthetic mode still works on a disposable database
      expect(
        run(["--synthetic-test-mode", "--allow-single-store"], { ANCHOR_WITNESS_DIR: "" }).status,
      ).toBe(0);
    });
  });

  it("the anchor files never overwrite and the version constant is the one the SQL writes", async (context) => {
    if (!enabled || !superuser) return context.skip();
    const { primary } = sinks();
    const stored = (await primary.list()).anchors[0]!;
    await expect(primary.append(stored)).rejects.toThrow();
    expect(CHAIN_VERSION).toBe(
      Number(
        (
          await rows(
            owner(live),
            "SELECT DISTINCT chain_version FROM moderation_events WHERE chain_version IS NOT NULL",
          )
        )[0]!.chain_version,
      ),
    );
  });
});

const EXPECTED_VECTOR = "8e3ed3754b8ba51449cc16a3b2d4f43bbde4909dd7ace618db7bb534a7e39d26";
