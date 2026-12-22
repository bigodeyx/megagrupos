import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import { revokeRoleAssignment } from "../../src/auth/role-operator.ts";
import { generateToken, hashToken } from "../../src/auth/tokens.ts";
import {
  canonicalEvent,
  computeRowHash,
  readEventPage,
  verifyChain,
  type ChainEvent,
} from "../../src/db/chain.ts";
import {
  archiveCommunityAs,
  getReportForReview,
  listReportsForReview,
  publishCommunityAs,
  recordVerificationAs,
  resolveReportAs,
  restoreCommunityAs,
  suspendCommunityAs,
} from "../../src/services/catalog-moderation.ts";
import { readAuditEvents } from "../../src/services/moderation.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";
import { createModerationKit } from "./moderation-kit.ts";
import { createKit } from "./workflow-kit.ts";

// Stage S4, phase 0011: publish / suspend / restore / archive, general reports, manual verifications,
// chain version 3 and the report race protocol. Real PostgreSQL roles and connections; every user,
// session, operator, token and report is synthetic and lives in a throwaway database. NOTHING in this
// file grants a privilege to the definer or to anybody: the functions run with exactly what the
// migration gave them. Every "must be refused" statement is sent by a login that is a plain member of
// megagrupos_app_admin or megagrupos_app_public.

interface World {
  disposable: DisposableDatabase;
  admin: LoginRole;
  pub: LoginRole;
}
let enabled = false;
let w: World;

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const owner = () => w.disposable.pool;
const kit = createKit(() => w?.disposable.pool, "s41");
const people = createModerationKit(() => w?.disposable.pool, "s41");
const moderator = () => people.person("moderator_general", "general");

// Test-only definer functions that break the contract on purpose (owned by the definer like the real
// ones): each one must be stopped by the database itself. `t_intake` plays the public report intake
// of stage S6 (owned by the test superuser, SECURITY DEFINER, callable by the public login).
const TEST_FUNCTIONS = `
CREATE FUNCTION t_force_publish(p_hash bytea, p_id bigint, p_lock boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint;
BEGIN
  -- the real prerequisites and locks are skipped on purpose: only the commit-time trigger can stop this
  v_auth := moderation_open_authorization(p_hash, 'community.publish', 'community', p_id, 'approve',
    moderation_event_payload_hash('pending', 'published', NULL));
  UPDATE communities SET status = 'published', published_at = clock_timestamp() WHERE id = p_id;
  INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind)
    VALUES (p_id, 'approve', 'pending', 'published', 'human');
END $$;
ALTER FUNCTION t_force_publish(bytea, bigint, boolean) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_force_publish(bytea, bigint, boolean) TO megagrupos_app_admin;

CREATE FUNCTION t_report(p_hash bytea, p_id bigint, p_mode text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint; v_user bigint; v_community bigint;
BEGIN
  SELECT community_id INTO v_community FROM reports WHERE id = p_id;
  IF p_mode = 'update_bare' THEN
    UPDATE reports SET status = 'dismissed', resolved_at = clock_timestamp() WHERE id = p_id;
    RETURN;
  END IF;
  v_auth := moderation_open_authorization(p_hash, 'report.resolve', 'report', p_id, 'report_dismiss',
    moderation_event_payload_hash('open', CASE WHEN p_mode = 'mismatch' THEN 'actioned' ELSE 'dismissed' END, NULL));
  SELECT user_id INTO v_user FROM moderation_authorizations WHERE id = v_auth;
  IF p_mode IN ('update_only', 'update_event', 'double', 'two_auth', 'mismatch') THEN
    UPDATE reports SET status = 'dismissed', resolved_at = clock_timestamp(), reviewed_by = v_user WHERE id = p_id;
  END IF;
  IF p_mode = 'update_only' THEN RETURN; END IF;
  IF p_mode = 'mismatch' THEN
    INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
      VALUES (v_community, p_id, 'report_dismiss', 'open', 'actioned', 'human');
    RETURN;
  END IF;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
    VALUES (v_community, p_id, 'report_dismiss', 'open', 'dismissed', 'human');
  IF p_mode = 'double' THEN
    INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
      VALUES (v_community, p_id, 'report_dismiss', 'open', 'dismissed', 'human');
  END IF;
  IF p_mode = 'two_auth' THEN
    PERFORM moderation_open_authorization(p_hash, 'report.resolve', 'report', p_id, 'report_dismiss',
      moderation_event_payload_hash('open', 'dismissed', NULL));
    INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
      VALUES (v_community, p_id, 'report_dismiss', 'open', 'dismissed', 'human');
  END IF;
  IF p_mode = 'wrong_community' THEN
    NULL;
  END IF;
END $$;
ALTER FUNCTION t_report(bytea, bigint, text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_report(bytea, bigint, text) TO megagrupos_app_admin;

CREATE FUNCTION t_report_other_community(p_hash bytea, p_id bigint, p_other bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint; v_user bigint;
BEGIN
  v_auth := moderation_open_authorization(p_hash, 'report.resolve', 'report', p_id, 'report_dismiss',
    moderation_event_payload_hash('open', 'dismissed', NULL));
  SELECT user_id INTO v_user FROM moderation_authorizations WHERE id = v_auth;
  UPDATE reports SET status = 'dismissed', resolved_at = clock_timestamp(), reviewed_by = v_user WHERE id = p_id;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind)
    VALUES (p_other, p_id, 'report_dismiss', 'open', 'dismissed', 'human');
END $$;
ALTER FUNCTION t_report_other_community(bytea, bigint, bigint) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_report_other_community(bytea, bigint, bigint) TO megagrupos_app_admin;

CREATE FUNCTION t_serious_count(p_community bigint) RETURNS integer
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT count(*)::int FROM reports
   WHERE community_id = p_community AND status IN ('open', 'reviewing')
     AND reason IN ('illegal', 'minors', 'non_consensual_intimate')
$$;
GRANT EXECUTE ON FUNCTION t_serious_count(bigint) TO megagrupos_app_admin;

CREATE FUNCTION t_intake(p_community bigint, p_reason text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_id bigint;
BEGIN
  INSERT INTO reports (community_id, reason, details) VALUES (p_community, p_reason, 't_intake canary') RETURNING id INTO v_id;
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION t_intake(bigint, text) TO megagrupos_app_public;
`;

beforeAll(async () => {
  const probe = await createDisposableDatabase();
  try {
    enabled = await canCreateRoles(probe.pool);
    enabled =
      enabled &&
      (await rows(probe.pool, "SELECT rolsuper FROM pg_roles WHERE rolname = current_user"))[0]!
        .rolsuper === true;
  } finally {
    await probe.drop();
  }
  if (!enabled) return;
  const disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  w = {
    disposable,
    admin: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_admin"),
    pub: await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public"),
  };
  await disposable.pool.query(TEST_FUNCTIONS);
}, 120_000);
afterAll(async () => {
  if (!w) return;
  await w.admin.drop();
  await w.pub.drop();
  await w.disposable.drop();
});

// ---- fixtures --------------------------------------------------------------------------------------------

interface CommunityOptions {
  status?: "pending" | "published" | "suspended" | "archived";
  reviewed?: boolean;
  verification?: "unknown" | "active" | "invalid";
  synthetic?: boolean;
  primary?: boolean;
  categories?: number;
}

/** A REAL (non-synthetic) general community with its categories; the age confirmation is seeded by the fixture. */
async function community(options: CommunityOptions = {}): Promise<number> {
  const status = options.status ?? "pending";
  const name = kit.unique();
  const client = await owner().connect();
  try {
    await client.query("BEGIN");
    const created = await client.query(
      `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status,
                                published_at, age_rating_reviewed_at, verification_status)
       VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, $3, $4,
               CASE WHEN $4 = 'pending' THEN NULL ELSE now() END,
               CASE WHEN $5 THEN now() ELSE NULL END, $6) RETURNING id`,
      [
        `com-${name}`,
        `user_${name}`,
        options.synthetic ?? false,
        status,
        options.reviewed ?? true,
        options.verification ?? "unknown",
      ],
    );
    const id = Number((created.rows[0] as { id: string }).id);
    const count = options.categories ?? 1;
    for (let index = 0; index < count; index++) {
      const cat = await client.query(
        "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general') RETURNING id",
        [`cat-${kit.unique()}`],
      );
      await client.query(
        "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', $3)",
        [id, (cat.rows[0] as { id: string }).id, index === 0 && (options.primary ?? true)],
      );
    }
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const GRAVE = ["illegal", "minors", "non_consensual_intimate"];
async function report(
  communityId: number,
  options: { reason?: string; details?: string | null; contact?: string | null } = {},
): Promise<number> {
  const result = await rows(
    owner(),
    "INSERT INTO reports (community_id, reason, details, reporter_contact) VALUES ($1, $2, $3, $4) RETURNING id",
    [communityId, options.reason ?? "spam", options.details ?? null, options.contact ?? null],
  );
  return Number(result[0]!.id);
}

const publishSql = "SELECT * FROM moderation_publish_community($1, $2)";
const restoreSql = "SELECT * FROM moderation_restore_community($1, $2)";
const suspendSql = "SELECT * FROM moderation_suspend_community($1, $2, $3)";
const archiveSql = "SELECT * FROM moderation_archive_community($1, $2, $3)";
const verifySql = "SELECT * FROM moderation_record_verification($1, $2, $3, $4)";
const resolveSql = "SELECT * FROM moderation_resolve_report($1, $2, $3, $4)";
const call = (sql: string, ...params: unknown[]) => code(w.admin.pool, sql, params);
const status = async (id: number) =>
  (await rows(owner(), "SELECT status FROM communities WHERE id = $1", [id]))[0]!.status as string;
const events = (id: number) =>
  rows(owner(), "SELECT * FROM moderation_events WHERE community_id = $1 ORDER BY id", [id]);
const totals = async () =>
  (
    await rows(
      owner(),
      `SELECT (SELECT count(*) FROM moderation_events)::int AS e,
              (SELECT count(*) FROM moderation_authorizations)::int AS a,
              (SELECT count(*) FROM verification_logs)::int AS v,
              (SELECT count(*) FROM report_change_pending)::int AS r,
              (SELECT length FROM moderation_chain_head)::int AS l`,
    )
  )[0]!;
async function pidOf(client: PoolClient): Promise<number> {
  return Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
}

// ---- what ships --------------------------------------------------------------------------------------------

describe("migration 0011: what ships", () => {
  it("enables exactly six more permissions, community.publish is new, sensitive and mapped to the general moderator only", async (context) => {
    if (!enabled) return context.skip();
    const enabledNow = await rows(
      owner(),
      "SELECT permission, sensitive, reauth_seconds, moderation, global_ok FROM rbac_permissions WHERE status = 'enabled' ORDER BY 1",
    );
    expect(enabledNow.map((r) => r.permission)).toEqual([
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
    const publish = enabledNow.find((r) => r.permission === "community.publish")!;
    expect(publish.sensitive).toBe(true);
    expect(Number(publish.reauth_seconds)).toBe(600);
    expect(publish.moderation).toBe(true);
    expect(publish.global_ok).toBe(false);
    expect(
      (
        await rows(
          owner(),
          "SELECT role FROM rbac_role_permissions WHERE permission = 'community.publish' ORDER BY 1",
        )
      ).map((r) => r.role),
    ).toEqual(["moderator_general"]);
    // reserved on purpose: D20 and the later phases
    const reserved = await rows(
      owner(),
      "SELECT permission FROM rbac_permissions WHERE status = 'reserved' ORDER BY 1",
    );
    // 0012 enables age.confirm, legal_hold.release and report.resolve.grave
    expect(reserved.map((r) => r.permission)).toEqual(["age.reclassify", "recovery.approve"]);
  });

  it("the thirteen operations are callable only by the admin login; the helpers by nobody; the skeletons are gone", async (context) => {
    if (!enabled) return context.skip();
    const operations = [
      "moderation_publish_community",
      "moderation_restore_community",
      "moderation_suspend_community",
      "moderation_archive_community",
      "moderation_record_verification",
      "moderation_list_reports",
      "moderation_get_report",
      "moderation_resolve_report",
      "moderation_audit_events",
    ];
    const helpers = [
      "moderation_publish_check",
      "moderation_raise_publish_error",
      "moderation_apply_status",
      "moderation_publish_or_restore",
    ];
    const found = await rows(
      owner(),
      `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner,
              has_function_privilege('megagrupos_app_admin', p.oid, 'EXECUTE') AS admin,
              has_function_privilege('megagrupos_app_public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY ($1)`,
      [[...operations, ...helpers]],
    );
    expect(found).toHaveLength(operations.length + helpers.length);
    for (const row of found) {
      expect(row.owner, String(row.proname)).toBe("megagrupos_definer");
      expect(row.prosecdef, String(row.proname)).toBe(true);
      expect(row.pub, String(row.proname)).toBe(false);
      expect(row.admin, String(row.proname)).toBe(operations.includes(String(row.proname)));
    }
    for (const name of ["moderation_change_community_status", "moderation_decide_submission"]) {
      expect(await rows(owner(), "SELECT 1 FROM pg_proc WHERE proname = $1", [name])).toEqual([]);
    }
    // the S1 skeleton of the same name as a 0011 operation is replaced, not kept as an overload
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('moderation_resolve_report', 'moderation_record_verification')",
        )
      )[0]!.n,
    ).toBe(2);
    const publicCalls = [
      "SELECT * FROM moderation_publish_community('\\x00'::bytea, 1)",
      "SELECT * FROM moderation_restore_community('\\x00'::bytea, 1)",
      "SELECT * FROM moderation_suspend_community('\\x00'::bytea, 1, 'spam')",
      "SELECT * FROM moderation_archive_community('\\x00'::bytea, 1, 'other')",
      "SELECT * FROM moderation_record_verification('\\x00'::bytea, 1, 'active', NULL)",
      "SELECT * FROM moderation_list_reports('\\x00'::bytea, 0, 10)",
      "SELECT * FROM moderation_get_report('\\x00'::bytea, 1)",
      "SELECT * FROM moderation_resolve_report('\\x00'::bytea, 1, 'dismissed', NULL)",
      "SELECT moderation_publish_check(1)",
      "SELECT moderation_apply_status('\\x00'::bytea, 1, 'archive', 'community.archive', 'published', 'archived', 'other')",
    ];
    for (const sql of publicCalls) {
      expect(await code(w.pub.pool, sql), sql).toBe("42501");
      if (!sql.includes("moderation_publish_check") && !sql.includes("moderation_apply_status")) {
        expect(await code(w.admin.pool, sql), sql).toBe("42501"); // token is not a session: authorization denied
      } else {
        expect(await code(w.admin.pool, sql), sql).toBe("42501"); // no EXECUTE at all
      }
    }
  });

  it("the privileges of the definer are exactly the ones the functions need, and none on the contact of a report", async (context) => {
    if (!enabled) return context.skip();
    const priv = async (table: string, column: string, kind: string) =>
      (
        await rows(owner(), "SELECT has_column_privilege('megagrupos_definer', $1, $2, $3) AS ok", [
          table,
          column,
          kind,
        ])
      )[0]!.ok as boolean;
    for (const column of ["reporter_contact", "reporter_contact_purged_at", "resolution_note"]) {
      expect(await priv("reports", column, "SELECT"), column).toBe(false);
    }
    expect(await priv("reports", "reporter_contact", "UPDATE")).toBe(false);
    expect(await priv("reports", "details", "UPDATE")).toBe(false);
    // 0012 (D28): the definer writes the hold, only through the guarded release
    expect(await priv("reports", "legal_hold", "UPDATE")).toBe(true);
    expect(await priv("reports", "reason", "UPDATE")).toBe(false);
    // D24 (0011) and 0012: only the guarded two-person confirmation writes age_rating_reviewed_at
    expect(await priv("communities", "age_rating_reviewed_at", "UPDATE")).toBe(true);
    for (const column of ["age_rating", "slug", "index_policy", "is_synthetic"]) {
      expect(await priv("communities", column, "UPDATE"), column).toBe(false);
    }
    for (const column of ["status", "published_at", "verification_status", "last_verified_at"]) {
      expect(await priv("communities", column, "UPDATE"), column).toBe(true);
    }
    // real grants of the commit-time machinery, not lent by any fixture of this file
    for (const kind of ["SELECT", "DELETE"]) {
      expect(
        (
          await rows(
            owner(),
            "SELECT has_table_privilege('megagrupos_definer', 'community_change_pending', $1) AS ok",
            [kind],
          )
        )[0]!.ok,
        kind,
      ).toBe(true);
    }
    for (const column of ["community_id", "kind", "from_value", "to_value"]) {
      expect(await priv("community_change_pending", column, "INSERT"), column).toBe(true);
    }
    expect(await priv("community_change_pending", "matched", "UPDATE")).toBe(true);
    expect(await priv("community_change_pending", "txid", "INSERT")).toBe(false);
    expect(await priv("report_change_pending", "matched", "UPDATE")).toBe(true);
    expect(await priv("report_change_pending", "txid", "INSERT")).toBe(false);
    expect(await priv("verification_logs", "actor_id", "INSERT")).toBe(false);
    expect(await priv("verification_logs", "authorization_id", "INSERT")).toBe(false);
    expect(await priv("verification_logs", "outcome", "UPDATE")).toBe(false);
  });

  it("the application logins cannot read or write reports, verifications or the pending tables", async (context) => {
    if (!enabled) return context.skip();
    for (const login of [w.admin, w.pub]) {
      for (const sql of [
        "SELECT * FROM reports",
        "SELECT details FROM reports",
        "SELECT * FROM report_change_pending",
        "INSERT INTO report_change_pending (report_id, from_value, to_value) VALUES (1, 'open', 'dismissed')",
        "UPDATE reports SET status = 'dismissed'",
        "UPDATE communities SET verification_status = 'invalid'",
        "INSERT INTO verification_logs (community_id, outcome, method) VALUES (1, 'active', 'manual')",
        "DELETE FROM community_change_pending",
        "INSERT INTO moderation_events (community_id, action, actor_kind) VALUES (1, 'suspend', 'structural')",
      ]) {
        expect(await code(login.pool, sql), `${login.name} ${sql}`).toBe("42501");
      }
    }
  });
});

// ---- authorization -----------------------------------------------------------------------------------------

describe("authorization of the new operations", () => {
  it("a bad token, NULL arguments, a wrong role or a bad parameter are refused and write nothing", async (context) => {
    if (!enabled) return context.skip();
    const c = await community();
    const r = await report(c);
    const before = await totals();
    const tokens = [null, randomBytes(32), Buffer.alloc(3)];
    for (const token of tokens) {
      for (const [sql, args] of [
        [publishSql, [token, c]],
        [restoreSql, [token, c]],
        [suspendSql, [token, c, "spam"]],
        [archiveSql, [token, c, "other"]],
        [verifySql, [token, c, "active", null]],
        [resolveSql, [token, r, "dismissed", null]],
        ["SELECT * FROM moderation_list_reports($1, 0, 10)", [token]],
        ["SELECT * FROM moderation_get_report($1, $2)", [token, r]],
      ] as [string, unknown[]][]) {
        expect(await call(sql, ...args), sql).toBe("42501");
      }
    }
    const m = await moderator();
    for (const [sql, args] of [
      [publishSql, [m.hash, null]],
      [suspendSql, [m.hash, c, null]],
      [suspendSql, [m.hash, c, "not-a-reason"]],
      [archiveSql, [m.hash, c, "spam"]],
      [verifySql, [m.hash, c, "error", null]],
      [verifySql, [m.hash, c, "active", "x".repeat(281)]],
      [resolveSql, [m.hash, r, "reviewing", null]],
      [resolveSql, [m.hash, r, "dismissed", "x".repeat(501)]],
    ] as [string, unknown[]][]) {
      expect(await call(sql, ...args), sql + JSON.stringify(args.slice(1))).toBe("42501");
    }
    expect(await totals()).toEqual(before);
    expect(await status(c)).toBe("pending");
  });

  it("an admin, an auditor and a trust and safety officer cannot decide anything of the general catalog", async (context) => {
    if (!enabled) return context.skip();
    const c = await community();
    const r = await report(c);
    const before = await totals();
    for (const [role, scope] of [
      ["admin", "global"],
      ["auditor", "global"],
      ["trust_safety", "general"],
    ] as const) {
      const p = await people.person(role, scope);
      for (const [sql, args] of [
        [publishSql, [p.hash, c]],
        [suspendSql, [p.hash, c, "spam"]],
        [archiveSql, [p.hash, c, "other"]],
        [verifySql, [p.hash, c, "active", null]],
        [resolveSql, [p.hash, r, "dismissed", null]],
        ["SELECT * FROM moderation_list_reports($1, 0, 10)", [p.hash]],
      ] as [string, unknown[]][]) {
        expect(await call(sql, ...args), `${role} ${sql}`).toBe("42501");
      }
    }
    expect(await totals()).toEqual(before);
  });

  it("an expired session and a revoked role are refused, and a revocation waits for a decision in flight", async (context) => {
    if (!enabled) return context.skip();
    const c = await community();
    const expired = await people.person("moderator_general", "general", 1);
    await sleep(1300);
    expect(await call(publishSql, expired.hash, c)).toBe("42501");
    const revoked = await moderator();
    await revokeRoleAssignment(owner(), revoked.assignment, await people.makeOperator(), "test");
    expect(await call(publishSql, revoked.hash, c)).toBe("42501");
    expect(await status(c)).toBe("pending");
    // in flight: the revocation waits for the decision (it holds the assignment FOR SHARE until commit),
    // then the same session decides nothing more
    const m = await moderator();
    const decider = await w.admin.pool.connect();
    try {
      await decider.query("BEGIN");
      await decider.query(publishSql, [m.hash, c]);
      const revoking = revokeRoleAssignment(
        owner(),
        m.assignment,
        await people.makeOperator(),
        "test",
      ).then(() => "revoked");
      expect(await Promise.race([revoking, sleep(500).then(() => "waiting")])).toBe("waiting");
      await decider.query("COMMIT");
      expect(await revoking).toBe("revoked");
    } finally {
      decider.release();
    }
    expect(await status(c)).toBe("published");
    expect(await events(c)).toHaveLength(1);
    const c2 = await community();
    expect(await call(publishSql, m.hash, c2)).toBe("42501");
    expect(await status(c2)).toBe("pending");
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("adult communities and adult reports are never decided (MG003 or refused), and nothing is written", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const adult = Number((await kit.community({ rating: "adult", synthetic: true })).id);
    const adultReport = await report(adult);
    const before = await totals();
    for (const [sql, args] of [
      [publishSql, [m.hash, adult]],
      [suspendSql, [m.hash, adult, "spam"]],
      [archiveSql, [m.hash, adult, "other"]],
      [verifySql, [m.hash, adult, "active", null]],
      [resolveSql, [m.hash, adultReport, "dismissed", null]],
    ] as [string, unknown[]][]) {
      expect(await call(sql, ...args), sql).toBe("MG003");
    }
    expect(await call("SELECT * FROM moderation_get_report($1, $2)", m.hash, adultReport)).toBe(
      "MG001",
    );
    const listed = await rows(
      w.admin.pool,
      "SELECT out_id FROM moderation_list_reports($1, 0, 100)",
      [m.hash],
    );
    expect(listed.map((row) => Number(row.out_id))).not.toContain(adultReport);
    expect(await totals()).toEqual(before);
  });
});

// ---- publishing and restoring -----------------------------------------------------------------------------

describe("publishing (community.publish) and restoring (community.restore)", () => {
  it("publishes a community that meets every prerequisite: one chained v3 event, published_at once, the age confirmation untouched", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const reviewedBefore = (
      await rows(owner(), "SELECT age_rating_reviewed_at AS r FROM communities WHERE id = $1", [c])
    )[0]!.r as Date;
    const result = await publishCommunityAs(w.admin.pool, c, m.session);
    expect(result).toEqual({ ok: true, value: { status: "published" } });
    const after = (await rows(owner(), "SELECT * FROM communities WHERE id = $1", [c]))[0]!;
    expect(after.status).toBe("published");
    expect(after.published_at).not.toBeNull();
    expect((after.age_rating_reviewed_at as Date).getTime()).toBe(reviewedBefore.getTime());
    const ev = await events(c);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      action: "approve",
      from_value: "pending",
      to_value: "published",
      actor_kind: "human",
      permission: "community.publish",
      actor_role: "moderator_general",
    });
    expect(Number(ev[0]!.actor_id)).toBe(m.userId);
    expect(Number(ev[0]!.chain_version)).toBe(3);
    expect(ev[0]!.submission_id).toBeNull();
    expect(ev[0]!.report_id).toBeNull();
    const auth = (
      await rows(owner(), "SELECT * FROM moderation_authorizations WHERE id = $1", [
        ev[0]!.authorization_id,
      ])
    )[0]!;
    expect(auth).toMatchObject({
      consumed: true,
      target_kind: "community",
      action: "approve",
      permission: "community.publish",
      event_table: "moderation_events",
    });
    expect(await verifyChain(owner())).toEqual([]);
    // it is a published, general, real community: the public view shows it
    expect(
      (
        await rows(owner(), "SELECT count(*)::int AS n FROM public_communities WHERE id = $1", [c])
      )[0]!.n,
    ).toBe(1);
    // the second publication is a refused transition
    expect(await call(publishSql, m.hash, c)).toBe("MG012");
  });

  it("D19: community.publish is sensitive with a 600 s reauthentication window; after it the publication is refused, other decisions keep their own window", async (context) => {
    if (!enabled) return context.skip();
    const perm = (
      await rows(
        owner(),
        "SELECT sensitive, reauth_seconds FROM rbac_permissions WHERE permission = 'community.publish'",
      )
    )[0]!;
    expect([perm.sensitive, Number(perm.reauth_seconds)]).toEqual([true, 600]);
    // reauthenticated 300 s ago: inside the window
    const fresh = await people.person("moderator_general", "general", undefined, 300);
    expect(await call(publishSql, fresh.hash, await community())).toBeNull();
    // reauthenticated 700 s ago: outside the window, refused and nothing written
    const stale = await people.person("moderator_general", "general", undefined, 700);
    const c = await community();
    const before = await totals();
    expect(await call(publishSql, stale.hash, c)).toBe("42501");
    const service = await publishCommunityAs(w.admin.pool, c, stale.session);
    expect(service.ok === false && service.error.code).toBe("forbidden");
    expect(await totals()).toEqual(before);
    expect(await status(c)).toBe("pending");
    // the window closes by itself: reauthenticated 598 s ago works now and is refused 3 s later
    const closing = await people.person("moderator_general", "general", undefined, 598);
    const d = await community();
    const e = await community();
    expect(await call(publishSql, closing.hash, d)).toBeNull();
    await sleep(3000);
    expect(await call(publishSql, closing.hash, e)).toBe("42501");
    expect(await status(e)).toBe("pending");
    // the same stale session is refused for publish but the reauth window of each permission is its own
    const windows = await rows(
      owner(),
      "SELECT permission, reauth_seconds FROM rbac_permissions WHERE permission = ANY ($1) ORDER BY 1",
      [
        [
          "community.suspend",
          "community.restore",
          "community.archive",
          "report.resolve",
          "verification.record",
        ],
      ],
    );
    const stalePublishOnly = windows
      .filter((r) => Number(r.reauth_seconds) === 0)
      .map((r) => r.permission);
    for (const permission of stalePublishOnly) {
      const sql =
        permission === "community.suspend"
          ? [suspendSql, [stale.hash, await community({ status: "published" }), "spam"]]
          : permission === "community.archive"
            ? [archiveSql, [stale.hash, await community({ status: "published" }), "other"]]
            : null;
      if (sql)
        expect(await call(sql[0] as string, ...(sql[1] as unknown[])), permission).toBeNull();
    }
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("D24: without the age confirmation the database refuses with MG014, and no function can fill it", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ reviewed: false });
    const before = await totals();
    expect(await call(publishSql, m.hash, c)).toBe("MG014");
    const asService = await publishCommunityAs(w.admin.pool, c, m.session);
    expect(asService.ok === false && asService.error.code).toBe("age_not_confirmed");
    expect(await totals()).toEqual(before);
    expect(await status(c)).toBe("pending");
    expect(
      (
        await rows(owner(), "SELECT age_rating_reviewed_at AS r FROM communities WHERE id = $1", [
          c,
        ])
      )[0]!.r,
    ).toBeNull();
    // no migration function writes the column (the static check of the function bodies)
    const writers = await rows(
      owner(),
      `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace
         AND prosrc ~* 'age_rating_reviewed_at\\s*=' AND proname LIKE 'moderation\\_%'`,
    );
    // since 0012 exactly one function writes it: the completion of a two-person approval (age.confirm)
    expect(writers).toEqual([{ proname: "moderation_complete_approval" }]);
    // suspended communities without it cannot come back either
    const s = await community({ status: "suspended", reviewed: false });
    expect(await call(restoreSql, m.hash, s)).toBe("MG014");
    expect(await status(s)).toBe("suspended");
  });

  it("refuses each unmet prerequisite with its own typed error and writes nothing", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const cases: [string, Promise<number>, string][] = [
      ["no category at all", community({ categories: 0 }), "MG010"],
      ["categories without a primary", community({ primary: false }), "MG010"],
      ["synthetic", community({ synthetic: true }), "MG011"],
      ["invalid link", community({ verification: "invalid" }), "MG015"],
    ];
    const before = await totals();
    for (const [label, pending, expected] of cases) {
      const c = await pending;
      expect(await call(publishSql, m.hash, c), label).toBe(expected);
      expect(await status(c), label).toBe("pending");
    }
    // not found, and the wrong starting state
    expect(await call(publishSql, m.hash, 2_000_000_000)).toBe("MG001");
    for (const from of ["published", "suspended", "archived"] as const) {
      expect(await call(publishSql, m.hash, await community({ status: from })), from).toBe("MG012");
    }
    expect(await call(restoreSql, m.hash, await community({ status: "pending" }))).toBe("MG012");
    expect(await call(restoreSql, m.hash, await community({ status: "archived" }))).toBe("MG012");
    expect(await call(restoreSql, m.hash, await community({ status: "published" }))).toBe("MG012");
    expect(await totals()).toEqual(before);
  });

  it("D25: unknown and active verification are accepted, invalid is refused (publish and restore)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    for (const verification of ["unknown", "active"] as const) {
      const c = await community({ verification });
      expect(await call(publishSql, m.hash, c), verification).toBeNull();
      expect(await status(c)).toBe("published");
    }
    const s = await community({ status: "suspended", verification: "invalid" });
    expect(await call(restoreSql, m.hash, s)).toBe("MG015");
    expect(await status(s)).toBe("suspended");
    const ok = await community({ status: "suspended", verification: "active" });
    expect(await call(restoreSql, m.hash, ok)).toBeNull();
    expect(await status(ok)).toBe("published");
  });

  it("an open serious report refuses publish and restore (MG017); a general, a resolved or a dismissed one does not", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    for (const reason of GRAVE) {
      const pending = await community();
      await report(pending, { reason });
      expect(await call(publishSql, m.hash, pending), reason).toBe("MG017");
      expect(await status(pending)).toBe("pending");
      const suspended = await community({ status: "suspended" });
      await report(suspended, { reason });
      expect(await call(restoreSql, m.hash, suspended), reason).toBe("MG017");
    }
    const general = await community();
    await report(general, { reason: "spam" });
    await report(general, { reason: "dead_link" });
    expect(await call(publishSql, m.hash, general)).toBeNull();
    // a serious report that a human (outside this phase) already settled does not block
    const settled = await community();
    const rid = await report(settled, { reason: "illegal" });
    await owner().query(
      "UPDATE reports SET status = 'dismissed', resolved_at = now(), resolution_note = 'structural' WHERE id = $1",
      [rid],
    );
    expect(await call(publishSql, m.hash, settled)).toBeNull();
  });

  it("restores only suspended communities (D21), keeps published_at, and an archived or rejected one has no human way back", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    expect((await publishCommunityAs(w.admin.pool, c, m.session)).ok).toBe(true);
    const firstPublished = (
      await rows(owner(), "SELECT published_at FROM communities WHERE id = $1", [c])
    )[0]!.published_at as Date;
    expect(
      (await suspendCommunityAs(w.admin.pool, { communityId: c, reason: "spam" }, m.session)).ok,
    ).toBe(true);
    await sleep(20);
    const restored = await restoreCommunityAs(w.admin.pool, c, m.session);
    expect(restored).toEqual({ ok: true, value: { status: "published" } });
    const again = (
      await rows(owner(), "SELECT published_at FROM communities WHERE id = $1", [c])
    )[0]!.published_at as Date;
    expect(again.getTime()).toBe(firstPublished.getTime());
    const ev = await events(c);
    expect(ev.map((e) => [e.action, e.permission])).toEqual([
      ["approve", "community.publish"],
      ["suspend", "community.suspend"],
      ["restore", "community.restore"],
    ]);
    expect(ev.every((e) => Number(e.chain_version) === 3)).toBe(true);
    // archived -> pending and rejected -> pending stay without a function
    const archived = await community({ status: "archived" });
    expect(await call(publishSql, m.hash, archived)).toBe("MG012");
    expect(await call(restoreSql, m.hash, archived)).toBe("MG012");
    const nothing = await rows(
      owner(),
      "SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname ~ '^moderation_(reject|reopen|unarchive)_community'",
    );
    expect(nothing).toEqual([]);
    // the action 'reject' of a community has no permission at all (D22)
    expect(
      (await rows(owner(), "SELECT moderation_action_permission('reject') AS p"))[0]!.p,
    ).toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("publishing needs READ COMMITTED: the stronger levels are refused (MG018) and nothing is written", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      const c = await community();
      const s = await community({ status: "suspended" });
      const client = await w.admin.pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${level}`);
        expect(await code(client, publishSql, [m.hash, c]), level).toBe("MG018");
        await client.query("ROLLBACK");
        await client.query(`BEGIN ISOLATION LEVEL ${level}`);
        expect(await code(client, restoreSql, [m.hash, s]), level).toBe("MG018");
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      expect(await status(c)).toBe("pending");
      expect(await status(s)).toBe("suspended");
      expect(await events(c)).toEqual([]);
    }
    const service = await publishCommunityAs(w.admin.pool, await community(), m.session);
    expect(service.ok).toBe(true);
  });

  it("MG010 also covers a category that is no longer general (checked under a replica session on a rolled-back copy)", async (context) => {
    if (!enabled) return context.skip();
    const c = await community();
    const client = await owner().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE categories SET age_scope = 'adult' WHERE id = (SELECT category_id FROM community_categories WHERE community_id = $1)",
        [c],
      );
      await client.query(
        "UPDATE community_categories SET age_rating = 'adult' WHERE community_id = $1",
        [c],
      );
      expect(
        (await client.query("SELECT moderation_publish_check($1) AS code", [c])).rows[0]!.code,
      ).toBe("MG010");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(
      (await rows(owner(), "SELECT moderation_publish_check($1) AS code", [c]))[0]!.code,
    ).toBeNull();
  });
});

// ---- suspending and archiving ------------------------------------------------------------------------------

describe("suspending (community.suspend) and archiving (community.archive)", () => {
  it("each transition has its own permission, reason, event and chained hash", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await community({ status: "published" });
    const b = await community({ status: "suspended" });
    expect(
      await suspendCommunityAs(
        w.admin.pool,
        { communityId: a, reason: "illegal_content" },
        m.session,
      ),
    ).toEqual({ ok: true, value: { status: "suspended" } });
    expect(
      await archiveCommunityAs(
        w.admin.pool,
        { communityId: a, reason: "policy_violation" },
        m.session,
      ),
    ).toEqual({ ok: true, value: { status: "archived" } });
    expect(
      await archiveCommunityAs(w.admin.pool, { communityId: b, reason: "inactive" }, m.session),
    ).toEqual({ ok: true, value: { status: "archived" } });
    const ev = await events(a);
    expect(
      ev.map((e) => [e.action, e.from_value, e.to_value, e.reason_code, e.permission]),
    ).toEqual([
      ["suspend", "published", "suspended", "illegal_content", "community.suspend"],
      ["archive", "suspended", "archived", "policy_violation", "community.archive"],
    ]);
    expect((await events(b)).map((e) => [e.action, e.from_value])).toEqual([
      ["archive", "suspended"],
    ]);
    // wrong starting states
    expect(await call(suspendSql, m.hash, await community(), "spam")).toBe("MG012");
    expect(await call(suspendSql, m.hash, await community({ status: "suspended" }), "spam")).toBe(
      "MG012",
    );
    expect(await call(suspendSql, m.hash, await community({ status: "archived" }), "spam")).toBe(
      "MG012",
    );
    expect(await call(archiveSql, m.hash, await community(), "other")).toBe("MG012");
    expect(await call(archiveSql, m.hash, await community({ status: "archived" }), "other")).toBe(
      "MG012",
    );
    expect(await call(suspendSql, m.hash, 2_000_000_000, "spam")).toBe("MG001");
    expect(await verifyChain(owner())).toEqual([]);
    expect(await kit.pendingCount()).toBe(0);
  });

  it("an event for the wrong action, reason or permission is refused by the database (no way around the functions)", async (context) => {
    if (!enabled) return context.skip();
    const c = await community({ status: "published" });
    for (const client of [w.admin.pool, w.pub.pool]) {
      expect(
        await code(
          client,
          "INSERT INTO moderation_events (community_id, action, actor_kind) VALUES ($1, 'suspend', 'structural')",
          [c],
        ),
      ).toBe("42501");
    }
    // as the owner (structural events exist for fixtures, never carrying an author)
    expect(
      await code(
        owner(),
        "INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind, actor_id) VALUES ($1, 'suspend', 'published', 'suspended', 'structural', 1)",
        [c],
      ),
    ).not.toBeNull();
    expect(
      await code(
        owner(),
        "INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind) VALUES ($1, 'approve', 'pending', 'published', 'human')",
        [c],
      ),
    ).toBe("23514");
    expect(
      await code(
        owner(),
        "INSERT INTO moderation_events (community_id, action, actor_kind) VALUES ($1, 'reject', 'human')",
        [c],
      ),
    ).toBe("23514");
  });
});

// ---- verification ------------------------------------------------------------------------------------------

describe("manual verification (verification.record)", () => {
  it("records a human, manual row with its authorship and syncs the community only for active and invalid", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const chain = await totals();
    expect(
      await recordVerificationAs(
        w.admin.pool,
        { communityId: c, outcome: "unknown", evidence: "sem resposta" },
        m.session,
      ),
    ).toEqual({ ok: true, value: { outcome: "unknown" } });
    let row = (
      await rows(
        owner(),
        "SELECT verification_status, last_verified_at FROM communities WHERE id = $1",
        [c],
      )
    )[0]!;
    expect(row).toEqual({ verification_status: "unknown", last_verified_at: null });
    expect(
      (await recordVerificationAs(w.admin.pool, { communityId: c, outcome: "active" }, m.session))
        .ok,
    ).toBe(true);
    row = (
      await rows(
        owner(),
        "SELECT verification_status, last_verified_at FROM communities WHERE id = $1",
        [c],
      )
    )[0]!;
    expect(row.verification_status).toBe("active");
    expect(row.last_verified_at).not.toBeNull();
    const logs = await rows(
      owner(),
      "SELECT * FROM verification_logs WHERE community_id = $1 ORDER BY id",
      [c],
    );
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log).toMatchObject({
        actor_kind: "human",
        method: "manual",
        permission: "verification.record",
        actor_role: "moderator_general",
      });
      expect(Number(log.actor_id)).toBe(m.userId);
      expect(log.authorization_id).not.toBeNull();
    }
    expect(logs[1]!.checked_at.getTime()).toBeGreaterThan(logs[0]!.checked_at.getTime());
    // the verification of a community does not move its status, age rating or pending changes
    expect(await status(c)).toBe("pending");
    expect(await kit.pendingRowsFor(c)).toBe(0);
    // it is not in the hash chain (a documented limit): the head did not move
    expect((await totals()).l).toBe(chain.l);
    expect((await totals()).v).toBe(chain.v + 2);
    expect(
      (await recordVerificationAs(w.admin.pool, { communityId: c, outcome: "invalid" }, m.session))
        .ok,
    ).toBe(true);
    expect(
      (await rows(owner(), "SELECT verification_status FROM communities WHERE id = $1", [c]))[0]!
        .verification_status,
    ).toBe("invalid");
    expect(await call(publishSql, m.hash, c)).toBe("MG015");
  });

  it("refuses archived, synthetic and adult communities, a format check, a long evidence and a direct write", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    expect(
      await call(verifySql, m.hash, await community({ status: "archived" }), "active", null),
    ).toBe("MG012");
    expect(
      await call(verifySql, m.hash, await community({ synthetic: true }), "active", null),
    ).toBe("MG012");
    expect(
      await call(
        "SELECT * FROM moderation_record_verification($1, $2, 'format_check', NULL)",
        m.hash,
        1,
      ),
    ).not.toBeNull();
    expect(await call(verifySql, m.hash, 2_000_000_000, "active", null)).toBe("MG001");
    const c = await community();
    for (const login of [w.admin, w.pub]) {
      expect(
        await code(
          login.pool,
          "UPDATE communities SET verification_status = 'active' WHERE id = $1",
          [c],
        ),
      ).toBe("42501");
    }
    // the owner may write a structural row, which never carries an author
    expect(
      await code(
        owner(),
        "INSERT INTO verification_logs (community_id, outcome, method, actor_kind, actor_id) VALUES ($1, 'active', 'manual', 'structural', 1)",
        [c],
      ),
    ).not.toBeNull();
    const service = await recordVerificationAs(
      w.admin.pool,
      { communityId: c, outcome: "active", evidence: "x".repeat(281) },
      m.session,
    );
    expect(service.ok === false && service.error.code).toBe("validation_failed");
  });

  it("two concurrent verifications of one community are serialised: checked_at grows with the commit order", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const first = await w.admin.pool.connect();
    const second = await w.admin.pool.connect();
    try {
      await first.query("BEGIN");
      await first.query(verifySql, [m.hash, c, "invalid", "primeira"]);
      const pid = await pidOf(second);
      const later = second.query(verifySql, [m.hash, c, "active", "segunda"]).then(() => "done");
      await kit.waitUntilBlocked(pid);
      await sleep(30);
      await first.query("COMMIT");
      expect(await later).toBe("done");
    } finally {
      first.release();
      second.release();
    }
    const logs = await rows(
      owner(),
      "SELECT outcome, checked_at FROM verification_logs WHERE community_id = $1 ORDER BY id",
      [c],
    );
    expect(logs.map((l) => l.outcome)).toEqual(["invalid", "active"]);
    expect(logs[1]!.checked_at.getTime()).toBeGreaterThan(logs[0]!.checked_at.getTime());
    const community_ = (
      await rows(
        owner(),
        "SELECT verification_status, last_verified_at FROM communities WHERE id = $1",
        [c],
      )
    )[0]!;
    expect(community_.verification_status).toBe("active");
    expect(community_.last_verified_at.getTime()).toBe(logs[1]!.checked_at.getTime());
  });

  it("the same instant does not override, and an older structural record never beats a newer human one", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    expect(
      (await recordVerificationAs(w.admin.pool, { communityId: c, outcome: "active" }, m.session))
        .ok,
    ).toBe(true);
    const last = (
      await rows(owner(), "SELECT last_verified_at FROM communities WHERE id = $1", [c])
    )[0]!.last_verified_at as Date;
    await owner().query(
      "INSERT INTO verification_logs (community_id, outcome, method, checked_at, actor_kind) VALUES ($1, 'invalid', 'manual', $2, 'structural')",
      [c, last],
    );
    await owner().query(
      "INSERT INTO verification_logs (community_id, outcome, method, checked_at, actor_kind) VALUES ($1, 'invalid', 'manual', $2, 'structural')",
      [c, new Date(last.getTime() - 60_000)],
    );
    expect(
      (await rows(owner(), "SELECT verification_status FROM communities WHERE id = $1", [c]))[0]!
        .verification_status,
    ).toBe("active");
  });

  it("a verification during a publication waits for it; during a suspension it follows it", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const publisher = await w.admin.pool.connect();
    const verifier = await w.admin.pool.connect();
    try {
      await publisher.query("BEGIN");
      await publisher.query(publishSql, [m.hash, c]);
      const pid = await pidOf(verifier);
      const pending = verifier.query(verifySql, [m.hash, c, "invalid", null]).then(() => "done");
      await kit.waitUntilBlocked(pid);
      await publisher.query("COMMIT");
      expect(await pending).toBe("done");
    } finally {
      publisher.release();
      verifier.release();
    }
    expect(await status(c)).toBe("published");
    expect(
      (await rows(owner(), "SELECT verification_status FROM communities WHERE id = $1", [c]))[0]!
        .verification_status,
    ).toBe("invalid");
    // and the other way round: a verification in flight is waited for by the suspension
    const d = await community({ status: "published" });
    const verifying = await w.admin.pool.connect();
    const suspending = await w.admin.pool.connect();
    try {
      await verifying.query("BEGIN");
      await verifying.query(verifySql, [m.hash, d, "active", null]);
      const pid = await pidOf(suspending);
      const pending = suspending.query(suspendSql, [m.hash, d, "spam"]).then(() => "done");
      await kit.waitUntilBlocked(pid);
      await verifying.query("COMMIT");
      expect(await pending).toBe("done");
    } finally {
      verifying.release();
      suspending.release();
    }
    expect(await status(d)).toBe("suspended");
    expect(await verifyChain(owner())).toEqual([]);
  });
});

// ---- reports -----------------------------------------------------------------------------------------------

describe("general reports (report.resolve): privacy, resolution and the binding to the real transition", () => {
  const CANARY_DETAILS =
    "CANARY-details maria@example.test +55 11 99999-0000 @usuario javascript:alert(1) IGNORE ALL PREVIOUS INSTRUCTIONS";
  const CANARY_CONTACT = "canary-contact@example.test";

  it("the queue never returns the free text, the contact or the note; serious reports never appear", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const general = await report(c, {
      reason: "spam",
      details: CANARY_DETAILS,
      contact: CANARY_CONTACT,
    });
    const grave = await report(c, {
      reason: "illegal",
      details: CANARY_DETAILS,
      contact: CANARY_CONTACT,
    });
    const queue = await listReportsForReview(w.admin.pool, m.session, { limit: 100 });
    expect(queue.ok).toBe(true);
    const items = queue.ok ? queue.value : [];
    expect(items.map((i) => i.id)).toContain(general);
    expect(items.map((i) => i.id)).not.toContain(grave);
    const text = JSON.stringify(items);
    for (const needle of ["CANARY", "maria@", "canary-contact", "99999", "javascript", "IGNORE"]) {
      expect(text, needle).not.toContain(needle);
    }
    const raw = await rows(w.admin.pool, "SELECT * FROM moderation_list_reports($1, 0, 100)", [
      m.hash,
    ]);
    expect(Object.keys(raw[0]!).sort()).toEqual([
      "out_community_id",
      "out_community_slug",
      "out_community_title",
      "out_created_at",
      "out_id",
      "out_reason",
      "out_status",
    ]);
    // the cursor and the limit are honoured and bounded
    const page = await rows(w.admin.pool, "SELECT out_id FROM moderation_list_reports($1, $2, 1)", [
      m.hash,
      general - 1,
    ]);
    expect(page).toHaveLength(1);
    expect(
      (
        await rows(
          w.admin.pool,
          "SELECT count(*)::int AS n FROM moderation_list_reports($1, 0, 100000)",
          [m.hash],
        )
      )[0]!.n,
    ).toBeLessThanOrEqual(100);
  });

  it("the detail truncates the text to 300 characters, strips control and bidirectional characters, never returns the contact and marks it untrusted", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const long = `inicio\u0007\u202E\u200Bfim ${"x".repeat(990)}`;
    const id = await report(c, {
      reason: "spam",
      details: long.slice(0, 1000),
      contact: CANARY_CONTACT,
    });
    const detail = await getReportForReview(w.admin.pool, m.session, id);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.value.details.untrusted).toBe(true);
    expect(detail.value.details.truncated).toBe(true);
    expect(detail.value.details.text.length).toBeLessThanOrEqual(300);
    expect(detail.value.details.text).toMatch(/^inicio/);
    expect(detail.value.details.text).not.toMatch(
      /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/,
    );
    expect(JSON.stringify(detail.value)).not.toContain("canary-contact");
    expect(Object.keys(detail.value).sort()).toEqual([
      "communityId",
      "communitySlug",
      "communityTitle",
      "createdAt",
      "details",
      "id",
      "reason",
      "status",
    ]);
    const short = await report(c, { reason: "spam", details: "curto" });
    const shortDetail = await getReportForReview(w.admin.pool, m.session, short);
    expect(shortDetail.ok && shortDetail.value.details).toEqual({
      untrusted: true,
      text: "curto",
      truncated: false,
    });
    const none = await report(c, { reason: "spam", details: null });
    const noneDetail = await getReportForReview(w.admin.pool, m.session, none);
    expect(noneDetail.ok && noneDetail.value.details.text).toBe("");
    // serious, decided and missing are indistinguishable
    const grave = await report(c, { reason: "minors", details: CANARY_DETAILS });
    for (const bad of [grave, 2_000_000_000]) {
      const refused = await getReportForReview(w.admin.pool, m.session, bad);
      expect(refused.ok === false && refused.error.code).toBe("report_not_found");
    }
  });

  it("resolves with status, time, note and reviewer in one statement, one chained event, and suspends nothing", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const actioned = await report(c, { reason: "fraud", contact: CANARY_CONTACT });
    const dismissed = await report(c, { reason: "other" });
    expect(
      await resolveReportAs(
        w.admin.pool,
        { reportId: actioned, outcome: "actioned", note: "confirmado" },
        m.session,
      ),
    ).toEqual({ ok: true, value: { status: "actioned" } });
    expect(
      await resolveReportAs(w.admin.pool, { reportId: dismissed, outcome: "dismissed" }, m.session),
    ).toEqual({ ok: true, value: { status: "dismissed" } });
    const r = (await rows(owner(), "SELECT * FROM reports WHERE id = $1", [actioned]))[0]!;
    expect(r).toMatchObject({
      status: "actioned",
      resolution_note: "confirmado",
      legal_hold: false,
    });
    expect(r.resolved_at).not.toBeNull();
    expect(Number(r.reviewed_by)).toBe(m.userId);
    expect(r.reporter_contact).toBe(CANARY_CONTACT); // untouched (purge is a separate retention job)
    expect(await status(c)).toBe("published"); // never suspends
    const ev = await rows(
      owner(),
      "SELECT * FROM moderation_events WHERE report_id = ANY ($1) ORDER BY id",
      [[actioned, dismissed]],
    );
    expect(
      ev.map((e) => [
        e.action,
        e.from_value,
        e.to_value,
        e.permission,
        Number(e.chain_version),
        Number(e.community_id),
      ]),
    ).toEqual([
      ["report_action", "open", "actioned", "report.resolve", 3, c],
      ["report_dismiss", "open", "dismissed", "report.resolve", 3, c],
    ]);
    expect(
      ev.every(
        (e) =>
          e.actor_kind === "human" &&
          e.reason_code === null &&
          e.submission_id === null &&
          e.category_id === null,
      ),
    ).toBe(true);
    // a decided report is final, and an unknown one is not found
    const again = await resolveReportAs(
      w.admin.pool,
      { reportId: actioned, outcome: "dismissed" },
      m.session,
    );
    expect(again.ok === false && again.error.code).toBe("already_decided");
    const missing = await resolveReportAs(
      w.admin.pool,
      { reportId: 2_000_000_000, outcome: "dismissed" },
      m.session,
    );
    expect(missing.ok === false && missing.error.code).toBe("report_not_found");
    expect(await verifyChain(owner())).toEqual([]);
    expect(await kit.pendingCount()).toBe(0);
    // a reviewing report can be resolved too
    const reviewing = await report(c, { reason: "spam" });
    await owner().query("UPDATE reports SET status = 'reviewing' WHERE id = $1", [reviewing]);
    expect(
      (await resolveReportAs(w.admin.pool, { reportId: reviewing, outcome: "actioned" }, m.session))
        .ok,
    ).toBe(true);
    expect(
      (
        await rows(owner(), "SELECT from_value FROM moderation_events WHERE report_id = $1", [
          reviewing,
        ])
      )[0]!.from_value,
    ).toBe("reviewing");
  });

  it("D20: a serious report is never decided here, whatever its state; report.resolve.grave stays reserved", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const grave = await report(c, {
      reason: "non_consensual_intimate",
      details: CANARY_DETAILS,
      contact: CANARY_CONTACT,
    });
    const before = (
      await rows(owner(), "SELECT *, xmin::text AS x FROM reports WHERE id = $1", [grave])
    )[0]!;
    const totalsBefore = await totals();
    expect(await call(resolveSql, m.hash, grave, "dismissed", null)).toBe("MG013");
    expect(await call(resolveSql, m.hash, grave, "actioned", "n")).toBe("MG013");
    const service = await resolveReportAs(
      w.admin.pool,
      { reportId: grave, outcome: "dismissed" },
      m.session,
    );
    expect(service.ok === false && service.error.code).toBe("serious_report");
    expect(
      (await rows(owner(), "SELECT *, xmin::text AS x FROM reports WHERE id = $1", [grave]))[0],
    ).toEqual(before);
    expect(await totals()).toEqual(totalsBefore);
    expect(
      (
        await rows(
          owner(),
          "SELECT status FROM rbac_permissions WHERE permission = 'report.resolve.grave'",
        )
      )[0]!.status,
    ).toBe("enabled"); // 0012: its own function (moderation_resolve_grave_report)
  });

  it("D20: a preventive suspension changes nothing about the serious reports of that community", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const graveIds = [
      await report(c, { reason: "illegal", details: CANARY_DETAILS, contact: CANARY_CONTACT }),
      await report(c, { reason: "minors", contact: "outro-contato@example.test" }),
    ];
    const general = await report(c, { reason: "spam" });
    await owner().query(
      "INSERT INTO verification_logs (community_id, outcome, method, actor_kind) VALUES ($1, 'active', 'manual', 'structural')",
      [c],
    );
    const snapshot = async () => ({
      reports: await rows(
        owner(),
        "SELECT *, xmin::text AS x FROM reports WHERE community_id = $1 ORDER BY id",
        [c],
      ),
      verification: await rows(
        owner(),
        "SELECT *, xmin::text AS x FROM verification_logs WHERE community_id = $1 ORDER BY id",
        [c],
      ),
      events: (await events(c)).length,
      reportEvents: (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM moderation_events WHERE report_id IS NOT NULL",
        )
      )[0]!.n,
      pending: (await rows(owner(), "SELECT count(*)::int AS n FROM report_change_pending"))[0]!.n,
    });
    const before = await snapshot();
    expect(
      (
        await suspendCommunityAs(
          w.admin.pool,
          { communityId: c, reason: "illegal_content" },
          m.session,
        )
      ).ok,
    ).toBe(true);
    const after = await snapshot();
    expect(after.reports).toEqual(before.reports); // identical byte for byte, same xmin: not even rewritten
    expect(after.verification).toEqual(before.verification);
    expect(after.reportEvents).toBe(before.reportEvents);
    expect(after.pending).toBe(before.pending);
    expect(after.events).toBe(before.events + 1);
    expect(await status(c)).toBe("suspended");
    for (const id of graveIds) {
      const row = (
        await rows(
          owner(),
          "SELECT status, legal_hold, reporter_contact, resolved_at FROM reports WHERE id = $1",
          [id],
        )
      )[0]!;
      expect(row).toMatchObject({ status: "open", legal_hold: true, resolved_at: null });
      expect(row.reporter_contact).not.toBeNull();
    }
    // the community cannot come back with those reports open, but it can be archived (data preserved)
    expect(await call(restoreSql, m.hash, c)).toBe("MG017");
    expect(
      (
        await archiveCommunityAs(
          w.admin.pool,
          { communityId: c, reason: "policy_violation" },
          m.session,
        )
      ).ok,
    ).toBe(true);
    const final = await snapshot();
    expect(final.reports).toEqual(before.reports);
    expect(final.verification).toEqual(before.verification);
    // a general report of the same community is still decided by its own operation
    expect(
      (await resolveReportAs(w.admin.pool, { reportId: general, outcome: "dismissed" }, m.session))
        .ok,
    ).toBe(true);
    // suspension is possible for someone who only has community.suspend semantics: no report parameter exists
    const args = await rows(
      owner(),
      "SELECT pg_get_function_arguments(oid) AS a FROM pg_proc WHERE proname = 'moderation_suspend_community'",
    );
    expect(args[0]!.a).not.toMatch(/report/);
  });

  it("privacy: the free text and the contact never reach auth_events, the audit read, an error message or a log row", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const reader = await people.person("auditor", "global");
    const c = await community({ status: "published" });
    const id = await report(c, {
      reason: "spam",
      details: CANARY_DETAILS,
      contact: CANARY_CONTACT,
    });
    await listReportsForReview(w.admin.pool, m.session);
    await getReportForReview(w.admin.pool, m.session, id);
    await resolveReportAs(
      w.admin.pool,
      { reportId: id, outcome: "dismissed", note: "nota-interna" },
      m.session,
    );
    const messages: string[] = [];
    for (const attempt of [
      () => w.admin.pool.query(resolveSql, [m.hash, id, "dismissed", null]),
      () => w.admin.pool.query("SELECT * FROM moderation_get_report($1, $2)", [m.hash, id]),
      () => w.admin.pool.query(resolveSql, [randomBytes(32), id, "dismissed", null]),
      () => w.pub.pool.query("SELECT details FROM reports WHERE id = $1", [id]),
    ]) {
      try {
        await attempt();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    expect(messages).toHaveLength(4);
    for (const message of messages)
      expect(message).not.toMatch(/CANARY|canary-contact|maria@|usuario|nota-interna/);
    const audit = await readAuditEvents(w.admin.pool, reader.session, { limit: 200 });
    expect(audit.ok).toBe(true);
    expect(JSON.stringify(audit.ok ? audit.value : [])).not.toMatch(
      /CANARY|canary-contact|maria@|nota-interna/,
    );
    for (const table of [
      "auth_events",
      "moderation_events",
      "moderation_authorizations",
      "verification_logs",
    ]) {
      const hits = (
        await rows(
          owner(),
          `SELECT count(*)::int AS n FROM ${table} t WHERE t::text ~* 'CANARY|canary-contact|maria@|nota-interna'`,
        )
      )[0]!.n;
      expect(hits, table).toBe(0);
    }
    // app logins read nothing of reports, by any path
    for (const login of [w.admin, w.pub]) {
      expect(await code(login.pool, "SELECT reporter_contact FROM reports")).toBe("42501");
    }
  });

  it("the retention helper still purges the contact of a decided report and still keeps the contact under a legal hold", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const decided = await report(c, { reason: "spam", contact: CANARY_CONTACT });
    const held = await report(c, { reason: "illegal", contact: CANARY_CONTACT });
    await resolveReportAs(w.admin.pool, { reportId: decided, outcome: "dismissed" }, m.session);
    await owner().query("SELECT purge_reporter_contacts(interval '0')");
    const rowsNow = await rows(
      owner(),
      "SELECT id, reporter_contact, reporter_contact_purged_at, status FROM reports WHERE id = ANY ($1) ORDER BY id",
      [[decided, held]],
    );
    expect(rowsNow[0]).toMatchObject({ reporter_contact: null, status: "dismissed" });
    expect(rowsNow[0]!.reporter_contact_purged_at).not.toBeNull();
    expect(rowsNow[1]).toMatchObject({ reporter_contact: CANARY_CONTACT, status: "open" });
  });

  it("the transition and its event cannot be separated, forged or repeated (report_change_pending)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community({ status: "published" });
    const other = await community({ status: "published" });
    const fresh = async () => report(c, { reason: "spam" });
    const before = await totals();
    // a transition without its event, with and without an authorization
    for (const mode of ["update_bare", "update_only"]) {
      const id = await fresh();
      expect(await call("SELECT t_report($1, $2, $3)", m.hash, id, mode), mode).not.toBeNull();
      expect(
        (await rows(owner(), "SELECT status FROM reports WHERE id = $1", [id]))[0]!.status,
      ).toBe("open");
    }
    // an event without a transition (nothing changed the report in this transaction)
    const eventOnly = await fresh();
    const client = await w.admin.pool.connect();
    try {
      await client.query("BEGIN");
      expect(await code(client, "SELECT t_report_event_only($1, $2)", [m.hash, eventOnly])).toBe(
        "42883",
      ); // no such helper: the only paths are the real function and the broken ones above
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    for (const mode of ["double", "two_auth", "mismatch"]) {
      const id = await fresh();
      const outcome = await call("SELECT t_report($1, $2, $3)", m.hash, id, mode);
      expect(outcome, mode).not.toBeNull();
      expect(
        (await rows(owner(), "SELECT status FROM reports WHERE id = $1", [id]))[0]!.status,
        mode,
      ).toBe("open");
    }
    // an event that names another community than the report's
    const wrong = await fresh();
    expect(await call("SELECT t_report_other_community($1, $2, $3)", m.hash, wrong, other)).toBe(
      "23514",
    );
    expect(
      (await rows(owner(), "SELECT status FROM reports WHERE id = $1", [wrong]))[0]!.status,
    ).toBe("open");
    // the correct mode works (control)
    const good = await fresh();
    expect(await call("SELECT t_report($1, $2, 'update_event')", m.hash, good)).toBeNull();
    expect(
      (await rows(owner(), "SELECT status FROM reports WHERE id = $1", [good]))[0]!.status,
    ).toBe("dismissed");
    expect((await totals()).e).toBe(before.e + 1);
    // forging as a login, the definer cannot be impersonated and the owner's structural write is untracked
    for (const login of [w.admin, w.pub]) {
      expect(
        await code(
          login.pool,
          "INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind) VALUES ($1, 1, 'report_dismiss', 'open', 'dismissed', 'human')",
          [c],
        ),
      ).toBe("42501");
    }
    const structural = await fresh();
    await owner().query(
      "UPDATE reports SET status = 'dismissed', resolved_at = now() WHERE id = $1",
      [structural],
    );
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM report_change_pending WHERE report_id = $1",
          [structural],
        )
      )[0]!.n,
    ).toBe(0);
    const another = await fresh();
    expect(
      await code(
        owner(),
        "INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, actor_kind) VALUES ($1, $2, 'report_dismiss', 'open', 'dismissed', 'human')",
        [c, another],
      ),
    ).toBe("23514");
    expect(
      await code(
        owner(),
        "INSERT INTO report_change_pending (report_id, from_value, to_value) VALUES ($1, 'open', 'dismissed')",
        [another],
      ),
    ).toBe("23514");
    expect(await code(owner(), "DELETE FROM report_change_pending")).toBe("23514");
    expect(await code(owner(), "TRUNCATE report_change_pending")).not.toBeNull();
    // rollbacks leave nothing behind
    const rolled = await fresh();
    const rollback = await w.admin.pool.connect();
    try {
      await rollback.query("BEGIN");
      await rollback.query("SAVEPOINT s");
      await rollback.query(resolveSql, [m.hash, rolled, "dismissed", null]);
      await rollback.query("ROLLBACK TO SAVEPOINT s");
      await rollback.query("COMMIT");
    } finally {
      rollback.release();
    }
    expect(
      (await rows(owner(), "SELECT status FROM reports WHERE id = $1", [rolled]))[0]!.status,
    ).toBe("open");
    expect(await verifyChain(owner())).toEqual([]);
  });
});

// ---- the race between publishing and a serious report (docs 8.1) ------------------------------------------

describe("the report race protocol: publish/restore against the insertion of a serious report", () => {
  const graveInsert =
    "INSERT INTO reports (community_id, reason) VALUES ($1, 'illegal') RETURNING id";

  for (const mode of ["publish", "restore"] as const) {
    const make = () => community({ status: mode === "publish" ? "pending" : "suspended" });
    const run = (hash: Buffer, id: number) =>
      [mode === "publish" ? publishSql : restoreSql, [hash, id]] as const;
    const expectedAfter = mode === "publish" ? "pending" : "suspended";

    it(`direction A (${mode}): a serious report being inserted is waited for; committed it refuses (MG017), rolled back it publishes`, async (context) => {
      if (!enabled) return context.skip();
      const m = await moderator();
      for (const outcome of ["commit", "rollback"] as const) {
        const c = await make();
        const inserter = await owner().connect();
        const publisher = await w.admin.pool.connect();
        try {
          await inserter.query("BEGIN");
          await inserter.query(graveInsert, [c]);
          const pid = await pidOf(publisher);
          const [sql, params] = run(m.hash, c);
          const result = code(publisher, sql, [...params]);
          await kit.waitUntilBlocked(pid);
          expect(await Promise.race([result, sleep(500).then(() => "waiting")])).toBe("waiting");
          await inserter.query(outcome === "commit" ? "COMMIT" : "ROLLBACK");
          if (outcome === "commit") {
            expect(await result).toBe("MG017");
            expect(await status(c)).toBe(expectedAfter);
            expect(await events(c)).toEqual([]);
          } else {
            expect(await result).toBeNull();
            expect(await status(c)).toBe("published");
            expect(await events(c)).toHaveLength(1);
          }
        } finally {
          inserter.release();
          publisher.release();
        }
      }
      expect(await verifyChain(owner())).toEqual([]);
    });

    it(`direction B (${mode}): the decision in flight holds the community; the serious report waits and enters afterwards`, async (context) => {
      if (!enabled) return context.skip();
      const m = await moderator();
      for (const outcome of ["commit", "rollback"] as const) {
        const c = await make();
        const publisher = await w.admin.pool.connect();
        const inserter = await owner().connect();
        try {
          await publisher.query("BEGIN");
          const [sql, params] = run(m.hash, c);
          await publisher.query(sql, [...params]);
          await inserter.query("BEGIN");
          const pid = await pidOf(inserter);
          const inserted = inserter.query(graveInsert, [c]).then(() => "inserted");
          await kit.waitUntilBlocked(pid);
          expect(await Promise.race([inserted, sleep(400).then(() => "waiting")])).toBe("waiting");
          await publisher.query(outcome === "commit" ? "COMMIT" : "ROLLBACK");
          expect(await inserted).toBe("inserted");
          await inserter.query("COMMIT");
        } finally {
          publisher.release();
          inserter.release();
        }
        expect(await status(c)).toBe(outcome === "commit" ? "published" : expectedAfter);
        const graves = await rows(
          owner(),
          "SELECT status, legal_hold FROM reports WHERE community_id = $1",
          [c],
        );
        expect(graves).toEqual([{ status: "open", legal_hold: true }]);
        if (outcome === "commit") {
          // the serial order is: publication, then the report; the answer is the human suspension
          const m2 = await moderator();
          expect(await call(suspendSql, m2.hash, c, "illegal_content")).toBeNull();
          expect(await status(c)).toBe("suspended");
        }
      }
      expect(await verifyChain(owner())).toEqual([]);
    });
  }

  it("a general report in flight does not stop a publication, and never causes MG017", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const inserter = await owner().connect();
    try {
      await inserter.query("BEGIN");
      await inserter.query("INSERT INTO reports (community_id, reason) VALUES ($1, 'spam')", [c]);
      const publisher = await w.admin.pool.connect();
      try {
        const pid = await pidOf(publisher);
        const result = code(publisher, publishSql, [m.hash, c]);
        await kit.waitUntilBlocked(pid); // the lock is the same for every report: it waits too
        await inserter.query("COMMIT");
        expect(await result).toBeNull();
      } finally {
        publisher.release();
      }
    } finally {
      inserter.release();
    }
    expect(await status(c)).toBe("published");
  });

  it("every origin of the insertion behaves the same: the contract of the S6 intake, a bare INSERT, and a function with another owner", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const origins: [string, (client: PoolClient, id: number) => Promise<unknown>][] = [
      [
        "contract",
        async (client, id) => {
          await client.query("SET LOCAL lock_timeout = '3s'");
          await client.query("SELECT 1 FROM communities WHERE id = $1 FOR KEY SHARE", [id]);
          await client.query("INSERT INTO reports (community_id, reason) VALUES ($1, 'minors')", [
            id,
          ]);
        },
      ],
      [
        "bare",
        (client, id) =>
          client.query("INSERT INTO reports (community_id, reason) VALUES ($1, 'illegal')", [id]),
      ],
      [
        "function",
        (client, id) => client.query("SELECT t_intake($1, 'non_consensual_intimate')", [id]),
      ],
    ];
    for (const [label, insert] of origins) {
      const c = await community();
      const inserter = await owner().connect();
      const publisher = await w.admin.pool.connect();
      try {
        await inserter.query("BEGIN");
        await insert(inserter, c);
        const pid = await pidOf(publisher);
        const result = code(publisher, publishSql, [m.hash, c]);
        await kit.waitUntilBlocked(pid);
        await inserter.query("COMMIT");
        expect(await result, label).toBe("MG017");
      } finally {
        inserter.release();
        publisher.release();
      }
      expect(await status(c), label).toBe("pending");
    }
    // the public login reaches the intake only through the S6-like function
    const c = await community();
    const id = await rows(w.pub.pool, "SELECT t_intake($1, 'illegal') AS id", [c]);
    expect(Number(id[0]!.id)).toBeGreaterThan(0);
    expect(await call(publishSql, m.hash, c)).toBe("MG017");
  });

  it("stress: 200 rounds of a publisher and one or two serious-report inserters never publish over a report and never deadlock", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const allowed = new Set([null, "MG017", "55P03"]);
    const failures: string[] = [];
    let published = 0;
    let refused = 0;
    const round = async (index: number) => {
      const c = await community();
      const inserters = 1 + (index % 2);
      const committedBeforeStart: boolean[] = [];
      let publisherStarted = false;
      const insertOnce = async (delay: number) => {
        await sleep(delay);
        const client = await owner().connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL lock_timeout = '3s'");
          await client.query("SELECT 1 FROM communities WHERE id = $1 FOR KEY SHARE", [c]);
          await client.query("INSERT INTO reports (community_id, reason) VALUES ($1, 'illegal')", [
            c,
          ]);
          await sleep(Math.floor(Math.random() * 15));
          await client.query("COMMIT");
          committedBeforeStart.push(!publisherStarted);
          return null;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          return (error as { code?: string }).code ?? "unknown";
        } finally {
          client.release();
        }
      };
      const publish = async (delay: number) => {
        await sleep(delay);
        const client = await w.admin.pool.connect();
        try {
          await client.query("BEGIN");
          publisherStarted = true;
          await client.query(publishSql, [m.hash, c]);
          // SAME connection and transaction as the publisher, still holding the lock: no serious report may be visible
          const seen = (await client.query("SELECT t_serious_count($1) AS n", [c])).rows[0]!
            .n as number;
          if (seen !== 0)
            failures.push(
              `round ${index}: ${seen} serious report(s) visible at the commit of a publication`,
            );
          await client.query("COMMIT");
          return null;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          return (error as { code?: string }).code ?? "unknown";
        } finally {
          client.release();
        }
      };
      const results = await Promise.all([
        publish(Math.floor(Math.random() * 12)),
        ...Array.from({ length: inserters }, () => insertOnce(Math.floor(Math.random() * 12))),
      ]);
      for (const outcome of results) {
        if (!allowed.has(outcome))
          failures.push(`round ${index}: unexpected outcome ${String(outcome)}`);
      }
      const publishOutcome = results[0];
      if (publishOutcome === null) published++;
      else refused++;
      // a report committed before the publisher even started must have refused the publication
      if (committedBeforeStart.some(Boolean) && publishOutcome === null) {
        failures.push(`round ${index}: published although a serious report was committed first`);
      }
      const final = await status(c);
      if ((publishOutcome === null) !== (final === "published"))
        failures.push(`round ${index}: status ${final} after ${String(publishOutcome)}`);
      if (publishOutcome === "MG017" && (await events(c)).length !== 0)
        failures.push(`round ${index}: an event of a refused publication`);
    };
    for (let index = 0; index < 200; index++) await round(index);
    expect(failures).toEqual([]);
    expect(published + refused).toBe(200);
    expect(await verifyChain(owner())).toEqual([]);
    expect(await kit.pendingCount()).toBe(0);
  }, 240_000);

  it("the commit-time trigger is a second line, not the protocol: a decision that skipped the locks is stopped at COMMIT", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const forced = await w.admin.pool.connect();
    const inserter = await owner().connect();
    try {
      await forced.query("BEGIN");
      await forced.query("SELECT t_force_publish($1, $2)", [m.hash, c]); // no FOR UPDATE, no check
      // the plain UPDATE only holds FOR NO KEY UPDATE: the report enters without waiting (no protocol here)
      await inserter.query("BEGIN");
      await inserter.query(graveInsert, [c]);
      await inserter.query("COMMIT");
      const outcome = await forced.query("COMMIT").then(
        () => null,
        (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`,
      );
      expect(outcome).toBe("23514:communities_publish_prerequisites");
    } finally {
      forced.release();
      inserter.release();
    }
    expect(await status(c)).toBe("pending");
    expect(await events(c)).toEqual([]);
  });

  it("the trigger does not touch structural changes (fixtures, operators) and reevaluates the other prerequisites", async (context) => {
    if (!enabled) return context.skip();
    const c = await community();
    await report(c, { reason: "illegal" });
    // a structural publication is not a human decision: no authorization, so the trigger stays out of it
    const outcome = await kit.tx(
      [
        ["UPDATE communities SET status = 'published', published_at = now() WHERE id = $1", [c]],
        [
          "INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind) VALUES ($1, 'approve', 'pending', 'published', 'structural')",
          [c],
        ],
      ].map(([sql, params]) => [sql as string, params === undefined ? [c] : [c]]) as [
        string,
        unknown[],
      ][],
    );
    expect(outcome).toBeNull();
    expect(await status(c)).toBe("published");
  });
});

// ---- structural writes during a human decision (outside the human flows) ----------------------------------

describe("structural writes concurrent with a decision: the locks serialise them, the commit checks are the last line", () => {
  async function inFlight(hash: Buffer, id: number) {
    const publisher = await w.admin.pool.connect();
    await publisher.query("BEGIN");
    await publisher.query(publishSql, [hash, id]);
    return publisher;
  }

  it("a structural write of the community row waits for the publication, and one in flight is waited for", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const writes: [string, string][] = [
      [
        "verification",
        "UPDATE communities SET verification_status = 'invalid', last_verified_at = now() WHERE id = $1",
      ],
      ["age confirmation", "UPDATE communities SET age_rating_reviewed_at = NULL WHERE id = $1"],
      ["title", "UPDATE communities SET title = 'outro titulo' WHERE id = $1"],
    ];
    for (const [label, sql] of writes) {
      // (a) the publication holds the row: the structural write waits for it (and fails or applies after)
      const c = await community();
      const publisher = await inFlight(m.hash, c);
      const writer = await owner().connect();
      try {
        await writer.query("BEGIN");
        const pid = await pidOf(writer);
        const done = writer.query(sql, [c]).then(
          () => "written",
          (e: { code?: string }) => e.code ?? "unknown",
        );
        await kit.waitUntilBlocked(pid);
        await publisher.query("COMMIT");
        const written = await done;
        if (label === "age confirmation") expect(written).toBe("23514");
        else expect(written).toBe("written");
        await writer.query("ROLLBACK");
      } finally {
        publisher.release();
        writer.release();
      }
      expect(await status(c), label).toBe("published");
      // (b) a write in flight is waited for, and the publication then sees it
      if (label === "title") continue;
      const d = await community();
      const open = await owner().connect();
      const decider = await w.admin.pool.connect();
      try {
        await open.query("BEGIN");
        await open.query(sql, [d]);
        const pid = await pidOf(decider);
        const result = code(decider, publishSql, [m.hash, d]);
        await kit.waitUntilBlocked(pid);
        await open.query("COMMIT");
        expect(await result, label).toBe(label === "verification" ? "MG015" : "MG014");
      } finally {
        open.release();
        decider.release();
      }
      expect(await status(d), label).toBe("pending");
    }
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("a structural removal of the primary category cannot commit over a publication in flight (the S1 check recounts after waiting)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const publisher = await inFlight(m.hash, c);
    const remover = await owner().connect();
    try {
      await remover.query("BEGIN");
      await remover.query("DELETE FROM community_categories WHERE community_id = $1", [c]);
      const pid = await pidOf(remover);
      const committing = remover.query("COMMIT").then(
        () => null,
        (error: { code?: string }) => error.code ?? "unknown",
      );
      await kit.waitUntilBlocked(pid);
      await publisher.query("COMMIT");
      expect(await committing).toBe("23514");
    } finally {
      publisher.release();
      remover.release();
    }
    expect(await status(c)).toBe("published");
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM community_categories WHERE community_id = $1 AND is_primary",
          [c],
        )
      )[0]!.n,
    ).toBe(1);
  });

  it("a category link removed before the lock is seen as MG010, and one changed during the wait aborts with MG016 (no lock out of order)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const gone = await community();
    await owner().query("DELETE FROM community_categories WHERE community_id = $1", [gone]);
    expect(await call(publishSql, m.hash, gone)).toBe("MG010");
    // the set of categories changes while the decision waits for the community row
    const c = await community();
    const holder = await owner().connect();
    const decider = await w.admin.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM communities WHERE id = $1 FOR UPDATE", [c]);
      const pid = await pidOf(decider);
      const result = code(decider, publishSql, [m.hash, c]);
      await kit.waitUntilBlocked(pid);
      const extra = await holder.query(
        "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general') RETURNING id",
        [`cat-${kit.unique()}`],
      );
      await holder.query(
        "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', false)",
        [c, (extra.rows[0] as { id: string }).id],
      );
      await holder.query("COMMIT");
      expect(await result).toBe("MG016");
    } finally {
      holder.release();
      decider.release();
    }
    expect(await status(c)).toBe("pending");
    expect(await events(c)).toEqual([]);
    // repeating the operation works (the typed error is retryable)
    expect(await call(publishSql, m.hash, c)).toBeNull();
    const asService = await publishCommunityAs(w.admin.pool, await community(), m.session);
    expect(asService.ok).toBe(true);
  });

  it("the categories stay general until the commit: a structural change of one waits for the decision (FOR SHARE) and one in flight is waited for", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const catId = Number(
      (
        await rows(
          owner(),
          "SELECT category_id FROM community_categories WHERE community_id = $1",
          [c],
        )
      )[0]!.category_id,
    );
    const publisher = await inFlight(m.hash, c);
    const changer = await owner().connect();
    try {
      await changer.query("BEGIN");
      await changer.query("SET LOCAL lock_timeout = '400ms'");
      expect(
        await code(changer, "UPDATE categories SET name = 'renomeada' WHERE id = $1", [catId]),
      ).toBe("55P03");
      await changer.query("ROLLBACK");
      await publisher.query("COMMIT");
    } finally {
      publisher.release();
      changer.release();
    }
    // in flight: the decision waits for the category change and then proceeds
    const d = await community();
    const dCat = Number(
      (
        await rows(
          owner(),
          "SELECT category_id FROM community_categories WHERE community_id = $1",
          [d],
        )
      )[0]!.category_id,
    );
    const open = await owner().connect();
    const decider = await w.admin.pool.connect();
    try {
      await open.query("BEGIN");
      await open.query("UPDATE categories SET name = 'em andamento' WHERE id = $1", [dCat]);
      const pid = await pidOf(decider);
      const result = code(decider, publishSql, [m.hash, d]);
      await kit.waitUntilBlocked(pid);
      await open.query("COMMIT");
      expect(await result).toBeNull();
    } finally {
      open.release();
      decider.release();
    }
    expect(await status(d)).toBe("published");
  });

  it("a structural change of a report to serious, between the check and the commit, is stopped by the commit trigger (documented limit)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const c = await community();
    const rid = await report(c, { reason: "spam" });
    const publisher = await inFlight(m.hash, c);
    try {
      // no lock of the community row is needed to change a report row: this commits at once
      await owner().query(
        "UPDATE reports SET reason = 'illegal', legal_hold = true WHERE id = $1",
        [rid],
      );
      const outcome = await publisher.query("COMMIT").then(
        () => null,
        (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`,
      );
      expect(outcome).toBe("23514:communities_publish_prerequisites");
    } finally {
      publisher.release();
    }
    expect(await status(c)).toBe("pending");
  });

  it("no deadlock among six moderators on shared communities, categories and reports, with audit reads in between", async (context) => {
    if (!enabled) return context.skip();
    const mods = await Promise.all(Array.from({ length: 6 }, () => moderator()));
    const reader = await people.person("auditor", "global");
    const shared = await community({ status: "published", categories: 2 });
    const targets = await Promise.all(Array.from({ length: 12 }, () => community()));
    const reports = await Promise.all(
      Array.from({ length: 6 }, () => report(shared, { reason: "spam" })),
    );
    const unexpected: string[] = [];
    const record = (label: string, outcome: string | null, ok: string[]) => {
      if (outcome !== null && !ok.includes(outcome)) unexpected.push(`${label}: ${outcome}`);
    };
    const tasks: Promise<void>[] = [];
    mods.forEach((mod, index) => {
      tasks.push(
        (async () => {
          const target = targets[index]!;
          record("publish", await call(publishSql, mod.hash, target), ["55P03"]);
          record(
            "verify",
            await call(verifySql, mod.hash, shared, index % 2 ? "active" : "unknown", null),
            ["55P03"],
          );
          record("resolve", await call(resolveSql, mod.hash, reports[index]!, "dismissed", null), [
            "MG002",
            "55P03",
          ]);
          record("suspend", await call(suspendSql, mod.hash, targets[index]!, "spam"), [
            "55P03",
            "MG012",
          ]);
        })(),
        (async () => {
          const other = targets[(index + 6) % 12]!;
          record("publish2", await call(publishSql, mod.hash, other), ["MG012", "55P03"]);
          await code(w.admin.pool, "SELECT * FROM moderation_audit_events($1, 0, 50)", [
            reader.hash,
          ]);
        })(),
      );
    });
    await Promise.all(tasks);
    expect(unexpected).toEqual([]);
    expect(await verifyChain(owner())).toEqual([]);
    expect(await kit.pendingCount()).toBe(0);
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM moderation_authorizations WHERE NOT consumed",
        )
      )[0]!.n,
    ).toBe(0);
  });
});

// ---- chain version 3 ---------------------------------------------------------------------------------------

describe("chain version 3", () => {
  const sample = (version: number): ChainEvent => ({
    chainSeq: "7",
    chainVersion: version,
    id: "70",
    communityId: "12",
    categoryId: null,
    action: "report_dismiss",
    fromValue: "open",
    toValue: "dismissed",
    reasonCode: null,
    actorKind: "human",
    actorId: "5",
    actorRole: "moderator_general",
    permission: "report.resolve",
    secondActorId: null,
    authorizationId: "9",
    createdUs: "1790000000123456",
    submissionId: null,
    reportId: "33",
  });

  it("SQL and TypeScript agree on the canonical bytes of versions 1, 2 and 3, and the report id is part of the hash", async (context) => {
    if (!enabled) return context.skip();
    const base = `7::bigint, 70::bigint, 12::bigint, NULL::bigint, 'report_dismiss', 'open', 'dismissed', NULL::text, 'human', 5::bigint, 'moderator_general', 'report.resolve', NULL::bigint, 9::bigint, to_timestamp(1790000000.123456)`;
    const v1 = (
      await rows(owner(), `SELECT moderation_event_canonical(1::smallint, ${base}) AS c`)
    )[0]!.c as Buffer;
    const v2 = (
      await rows(
        owner(),
        `SELECT moderation_event_canonical_v2(2::smallint, ${base}, NULL::bigint) AS c`,
      )
    )[0]!.c as Buffer;
    const v3 = (
      await rows(
        owner(),
        `SELECT moderation_event_canonical_v3(3::smallint, ${base}, NULL::bigint, 33::bigint) AS c`,
      )
    )[0]!.c as Buffer;
    expect(Buffer.from(v1).equals(canonicalEvent(sample(1)))).toBe(true);
    expect(Buffer.from(v2).equals(canonicalEvent(sample(2)))).toBe(true);
    expect(Buffer.from(v3).equals(canonicalEvent(sample(3)))).toBe(true);
    // v3 = v2 bytes (with the version byte of v3) followed by the report id
    expect(canonicalEvent(sample(3)).length).toBeGreaterThan(canonicalEvent(sample(2)).length);
    const prev = randomBytes(32);
    const hash = computeRowHash(prev, sample(3));
    expect(computeRowHash(prev, { ...sample(3), reportId: "34" }).equals(hash)).toBe(false);
    expect(computeRowHash(prev, { ...sample(3), reportId: null }).equals(hash)).toBe(false);
    expect(computeRowHash(prev, { ...sample(2), reportId: "33" }).equals(hash)).toBe(false);
    expect(computeRowHash(prev, { ...sample(1) }).equals(computeRowHash(prev, sample(2)))).toBe(
      false,
    );
    // fixed vectors, so an accidental change of the encoding fails the build
    expect(computeRowHash(Buffer.alloc(32), sample(1)).toString("hex")).toMatch(/^[0-9a-f]{64}$/);
    expect(computeRowHash(Buffer.alloc(32), sample(3)).toString("hex")).toBe(VECTOR_V3);
    expect(computeRowHash(Buffer.alloc(32), sample(2)).toString("hex")).toBe(VECTOR_V2);
    expect(computeRowHash(Buffer.alloc(32), sample(1)).toString("hex")).toBe(VECTOR_V1);
  });

  it("every new event is version 3 and the verifier reads the three versions of a migrated chain", async (context) => {
    if (!enabled) return context.skip();
    const head = (
      await rows(owner(), "SELECT length, v2_from, v3_from FROM moderation_chain_head")
    )[0]!;
    expect(Number(head.v3_from)).toBeGreaterThanOrEqual(Number(head.v2_from));
    const page = await readEventPage(owner(), "0");
    expect(page.length).toBeGreaterThan(10);
    expect(page.every((p) => p.event.chainVersion === 3)).toBe(true);
    expect(page.some((p) => p.event.reportId !== null && p.event.reportId !== undefined)).toBe(
      true,
    );
    for (const { event, prevHash, rowHash } of page)
      expect(computeRowHash(prevHash, event).equals(rowHash)).toBe(true);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the head records v3_from once and nothing can move it; the CHECKs keep versions and report ids together", async (context) => {
    if (!enabled) return context.skip();
    expect(await code(owner(), "UPDATE moderation_chain_head SET v3_from = v3_from + 1")).toBe(
      "23514",
    );
    expect(await code(owner(), "UPDATE moderation_chain_head SET v3_from = 0")).not.toBeNull();
    expect(await code(w.admin.pool, "UPDATE moderation_chain_head SET v3_from = 1")).toBe("42501");
    const c = await community({ status: "published" });
    const r = await report(c);
    // a report id on a non-report action, a report action without its report, and a community id missing
    for (const sql of [
      `INSERT INTO moderation_events (community_id, report_id, action, actor_kind) VALUES (${c}, ${r}, 'suspend', 'structural')`,
      `INSERT INTO moderation_events (community_id, action, actor_kind) VALUES (${c}, 'report_dismiss', 'human')`,
      `INSERT INTO moderation_events (report_id, action, actor_kind) VALUES (${r}, 'report_dismiss', 'human')`,
      `INSERT INTO moderation_events (community_id, report_id, category_id, action, actor_kind) VALUES (${c}, ${r}, 1, 'report_dismiss', 'human')`,
      `INSERT INTO moderation_events (community_id, report_id, action, actor_kind) VALUES (${c}, ${r}, 'report_dismiss', 'structural')`,
      `INSERT INTO moderation_events (community_id, report_id, action, chain_version, actor_kind) VALUES (${c}, ${r}, 'report_action', 2, 'human')`,
    ]) {
      expect(await code(owner(), sql), sql).not.toBeNull();
    }
  });

  it("a database migrated over a chain with version 1 and 2 events keeps verifying, and starts version 3 at the recorded position", async (context) => {
    if (!enabled) return context.skip();
    const { mkdtemp, mkdir, copyFile, readFile, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { migrationsFolder } = await import("../../src/db/migrate.ts");
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
    ) as {
      entries: { tag: string }[];
    };
    const folders: string[] = [];
    const upTo = async (tag: string) => {
      const dir = await mkdtemp(join(tmpdir(), "mg-mig-"));
      folders.push(dir);
      await mkdir(join(dir, "meta"));
      const last = journal.entries.findIndex((e) => e.tag === tag);
      const kept = journal.entries.slice(0, last + 1);
      for (const entry of kept)
        await copyFile(join(migrationsFolder, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
      await writeFile(
        join(dir, "meta", "_journal.json"),
        JSON.stringify({
          ...JSON.parse(await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8")),
          entries: kept,
        }),
      );
      return dir;
    };
    const stepped = await createDisposableDatabase();
    try {
      await migrate(stepped.db, { migrationsFolder: await upTo("0009_s4_authorship_chain") });
      const comm = await rows(
        stepped.pool,
        "INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic) VALUES ('group', 'mig-a', 'Migracao', 'user_mig_a', 'https://t.me/user_mig_a', true) RETURNING id",
      );
      const id = Number(comm[0]!.id);
      await stepped.pool
        .query(
          "INSERT INTO moderation_events (community_id, action, from_value, to_value, actor_kind) VALUES ($1, 'archive', NULL, NULL, 'structural')",
          [id],
        )
        .catch(() => undefined);
      await stepped.pool.query(
        "INSERT INTO moderation_events (community_id, action, reason_code, actor_kind) VALUES ($1, 'change_slug', 'other', 'structural')",
        [id],
      );
      await migrate(stepped.db, { migrationsFolder: await upTo("0010_s4_submissions_audit") });
      await stepped.pool.query(
        "INSERT INTO moderation_events (community_id, action, reason_code, actor_kind) VALUES ($1, 'change_slug', 'other', 'structural')",
        [id],
      );
      await migrate(stepped.db, { migrationsFolder });
      await stepped.pool.query(
        "INSERT INTO moderation_events (community_id, action, reason_code, actor_kind) VALUES ($1, 'change_slug', 'other', 'structural')",
        [id],
      );
      expect(await verifyChain(stepped.pool)).toEqual([]);
      const versions = (
        await rows(
          stepped.pool,
          "SELECT chain_seq, chain_version FROM moderation_events WHERE chain_seq IS NOT NULL ORDER BY chain_seq",
        )
      ).map((r) => Number(r.chain_version));
      expect(versions).toEqual([1, 2, 3]);
      const head = (
        await rows(stepped.pool, "SELECT length, v2_from, v3_from FROM moderation_chain_head")
      )[0]!;
      expect([Number(head.length), Number(head.v2_from), Number(head.v3_from)]).toEqual([3, 2, 3]);
      // a tampered boundary is reported
      await stepped.pool.query(
        "ALTER TABLE moderation_chain_head DISABLE TRIGGER moderation_chain_head_guard",
      );
      await stepped.pool.query("UPDATE moderation_chain_head SET v3_from = 4");
      expect((await verifyChain(stepped.pool)).join("\n")).toMatch(
        /position 3 has version 3, expected 2/,
      );
    } finally {
      for (const dir of folders) await rm(dir, { recursive: true, force: true });
      await stepped.drop();
    }
  }, 120_000);
});

// ---- services ----------------------------------------------------------------------------------------------

describe("services (src/services/catalog-moderation.ts)", () => {
  it("refuse bad sessions and bad input before touching the database, and translate the typed errors", async (context) => {
    if (!enabled) return context.skip();
    const bad = { tokenHash: Buffer.alloc(3) };
    let queries = 0;
    const counting = {
      query: () => {
        queries++;
        return Promise.reject(new Error("must not be reached"));
      },
    } as unknown as Pool;
    for (const result of [
      await publishCommunityAs(counting, 1, bad),
      await restoreCommunityAs(counting, 1, bad),
      await suspendCommunityAs(counting, { communityId: 1, reason: "spam" }, bad),
      await archiveCommunityAs(counting, { communityId: 1, reason: "other" }, bad),
      await recordVerificationAs(counting, { communityId: 1, outcome: "active" }, bad),
      await resolveReportAs(counting, { reportId: 1, outcome: "dismissed" }, bad),
      await listReportsForReview(counting, bad),
      await getReportForReview(counting, bad, 1),
    ]) {
      expect(result.ok === false && result.error.code).toBe("forbidden");
    }
    const m = await moderator();
    const invalid = [
      await publishCommunityAs(counting, -1, m.session),
      await suspendCommunityAs(counting, { communityId: 1, reason: "nope" as "spam" }, m.session),
      await archiveCommunityAs(counting, { communityId: 1, reason: "spam" as "other" }, m.session),
      await recordVerificationAs(
        counting,
        { communityId: 1, outcome: "error" as "active" },
        m.session,
      ),
      await recordVerificationAs(
        counting,
        { communityId: 1, outcome: "active", evidence: "x".repeat(281) },
        m.session,
      ),
      await resolveReportAs(
        counting,
        { reportId: 1, outcome: "reviewing" as "actioned" },
        m.session,
      ),
      await resolveReportAs(
        counting,
        { reportId: 1, outcome: "actioned", note: "x".repeat(501) },
        m.session,
      ),
      await getReportForReview(counting, m.session, 0),
    ];
    for (const result of invalid) expect(result.ok).toBe(false);
    expect(queries).toBe(0);
    const typed = [
      [await publishCommunityAs(w.admin.pool, 2_000_000_000, m.session), "community_not_found"],
      [
        await publishCommunityAs(w.admin.pool, await community({ synthetic: true }), m.session),
        "synthetic_community",
      ],
      [
        await publishCommunityAs(
          w.admin.pool,
          await community({ verification: "invalid" }),
          m.session,
        ),
        "verification_invalid",
      ],
      [
        await publishCommunityAs(w.admin.pool, await community({ categories: 0 }), m.session),
        "invalid_categories",
      ],
      [await restoreCommunityAs(w.admin.pool, await community(), m.session), "invalid_transition"],
      [
        await publishCommunityAs(
          w.admin.pool,
          await (async () => {
            const c = await community();
            await report(c, { reason: "minors" });
            return c;
          })(),
          m.session,
        ),
        "serious_report_open",
      ],
      [
        await publishCommunityAs(
          w.admin.pool,
          Number((await kit.community({ rating: "adult", synthetic: true })).id),
          m.session,
        ),
        "adult_not_supported",
      ],
    ] as const;
    for (const [result, expected] of typed)
      expect(result.ok === false && result.error.code, expected).toBe(expected);
    const client = await w.admin.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const pooled = { query: client.query.bind(client) } as unknown as Pool;
      const refused = await publishCommunityAs(pooled, await community(), m.session);
      expect(refused.ok === false && refused.error.code).toBe("isolation_required");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("no module of src/ writes the tables of this phase outside the database functions", async (context) => {
    if (!enabled) return context.skip();
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const files: [string, string][] = [];
    async function walk(dir: string) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push([full, await readFile(full, "utf8")]);
      }
    }
    await walk(join(process.cwd(), "src"));
    const writers = files
      .filter(([, text]) =>
        /(UPDATE|INSERT INTO|DELETE FROM)\s+(report_change_pending|moderation_authorizations|moderation_chain_head)\b/i.test(
          text,
        ),
      )
      .map(([file]) => file);
    expect(writers).toEqual([]);
    const catalog = files.find(([file]) => file.endsWith("catalog-moderation.ts"))![1];
    expect(catalog).not.toMatch(/\b(UPDATE|INSERT INTO|DELETE FROM)\b/);
    expect(catalog).not.toMatch(/actor_|\bpermission\s*[:=]|\brole\s*[:=]|\bscope\s*[:=]/i);
  });
});

// Pinned: SQL and TypeScript agreed on the bytes when these were recorded (see the test above): the hash of the sample event for versions 1, 2, 3.
const VECTOR_V1 = "35f0f49b19ce765de7a3d50520d8a4d9c452ec17b6dc2e75acd1317562e3022a";
const VECTOR_V2 = "5a107727dfbbf454f5d0741b01ff09ca2bed03df81767fe48bf16d91af2761bf";
const VECTOR_V3 = "30017fd6c7bc884fec081c7366f75d7b642e125f384c01e927af0e632f7bf706";

// Keep the unused helper types referenced (the generator of fresh tokens is used by sibling suites).
void generateToken;
void hashToken;
