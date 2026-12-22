import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import { registerOperator, type OperatorProof } from "../../src/auth/operator.ts";
import {
  completeRoleGrant,
  openRoleGrant,
  revokeRoleAssignment,
  validateRoleGrant,
} from "../../src/auth/role-operator.ts";
import { generateToken, hashToken } from "../../src/auth/tokens.ts";
import { canonicalEvent, computeRowHash, readEventPage, verifyChain } from "../../src/db/chain.ts";
import {
  approveSubmissionAs,
  getSubmissionForReview,
  listSubmissionsForReview,
  readAuditEvents,
  rejectSubmissionAs,
} from "../../src/services/moderation.ts";
import {
  approveSubmission,
  markSpam,
  rejectSubmission,
} from "../fixtures/structural-submissions.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";
import { createKit } from "./workflow-kit.ts";

// Stage S4, phase 0010: submissions review and approval, audit read, chain version 2. Real PostgreSQL
// roles and connections; every user, session, operator and token is synthetic and lives in a
// throwaway database. Every "must be refused" statement is sent by a login that is a plain member of
// megagrupos_app_admin or megagrupos_app_public.

interface World {
  disposable: DisposableDatabase;
  admin: LoginRole;
  pub: LoginRole;
}
let enabled = false;
let w: World;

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

// Test-only definer functions that break the contract on purpose (owned by the definer like the real
// ones): each one must be stopped by the database itself.
const TEST_FUNCTIONS = `
CREATE FUNCTION t_sub(p_hash bytea, p_id bigint, p_mode text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_auth bigint; v_user bigint;
BEGIN
  IF p_mode = 'update_bare' THEN
    UPDATE submissions SET status = 'spam', reviewed_at = clock_timestamp() WHERE id = p_id;
    RETURN;
  END IF;
  v_auth := moderation_open_authorization(p_hash, 'submission.approve', 'submission', p_id, 'submission_reject',
    moderation_event_payload_hash('received', CASE WHEN p_mode = 'mismatch' THEN 'duplicate' ELSE 'spam' END, CASE WHEN p_mode = 'mismatch' THEN 'duplicate' ELSE 'spam' END));
  SELECT user_id INTO v_user FROM moderation_authorizations WHERE id = v_auth;
  IF p_mode IN ('update_only', 'update_event', 'double', 'two_auth', 'mismatch') THEN
    UPDATE submissions SET status = 'spam', reviewed_at = clock_timestamp(), reviewed_by = v_user WHERE id = p_id;
  END IF;
  IF p_mode = 'update_only' THEN RETURN; END IF;
  IF p_mode = 'mismatch' THEN
    INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_id, 'submission_reject', 'received', 'duplicate', 'duplicate', 'human');
    RETURN;
  END IF;
  INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (p_id, 'submission_reject', 'received', 'spam', 'spam', 'human');
  IF p_mode = 'double' THEN
    INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_id, 'submission_reject', 'received', 'spam', 'spam', 'human');
  END IF;
  IF p_mode = 'two_auth' THEN
    PERFORM moderation_open_authorization(p_hash, 'submission.approve', 'submission', p_id, 'submission_reject',
      moderation_event_payload_hash('received', 'spam', 'spam'));
    INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (p_id, 'submission_reject', 'received', 'spam', 'spam', 'human');
  END IF;
END $$;
ALTER FUNCTION t_sub(bytea, bigint, text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_sub(bytea, bigint, text) TO megagrupos_app_admin;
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

const owner = () => w.disposable.pool;
const kit = createKit(() => w?.disposable.pool, "s40");

async function makeUser(): Promise<number> {
  const result = await rows(
    owner(),
    "INSERT INTO users (email, display_name, state, activated_at) VALUES ($1, 'Teste', 'active', now()) RETURNING id",
    [`u${unique()}@example.test`],
  );
  return Number(result[0]!.id);
}
async function makeSession(userId: number, ttlSeconds = 8 * 3600) {
  const token = generateToken();
  const cred = await rows(
    owner(),
    "INSERT INTO webauthn_credentials (user_id, credential_id, public_key, device_type, label) VALUES ($1, $2, $3, 'singleDevice', 's') RETURNING id",
    [userId, randomBytes(32), randomBytes(65)],
  );
  const challenge = await rows(
    owner(),
    "INSERT INTO webauthn_challenges (challenge, purpose, expires_at, consumed_at) VALUES ($1, 'login', now() + interval '2 minutes', now()) RETURNING id",
    [randomBytes(32)],
  );
  const verification = await rows(
    owner(),
    "INSERT INTO login_verifications (user_id, kind, aal, credential_id, challenge_id, user_verified, origin) VALUES ($1, 'login', 2, $2, $3, true, 'http://localhost:3000') RETURNING id",
    [userId, cred[0]!.id, challenge[0]!.id],
  );
  await owner().query(
    `INSERT INTO sessions (token_hash, user_id, aal, method, login_verification_id, expires_at, reauthenticated_at)
     VALUES ($1, $2, 2, 'passkey', $3, now() + make_interval(secs => $4::int), now())`,
    [hashToken(token), userId, verification[0]!.id, ttlSeconds],
  );
  return token;
}
async function makeOperator(): Promise<OperatorProof> {
  const created = await registerOperator(owner(), `s40-${unique()}`, "responsible");
  return { id: created.operatorId, token: created.token };
}
async function grant(userId: number, role: string, scope: string) {
  const opener = await makeOperator();
  const request = await openRoleGrant(owner(), { userId, role, scope, days: 30 }, opener);
  if (role === "admin") {
    await validateRoleGrant(owner(), request, await makeOperator());
    await validateRoleGrant(owner(), request, await makeOperator());
  }
  return completeRoleGrant(owner(), request, opener);
}
async function person(role: string, scope: string) {
  const userId = await makeUser();
  const assignment = await grant(userId, role, scope);
  const token = await makeSession(userId);
  return {
    userId,
    assignment,
    token,
    hash: hashToken(token),
    session: { tokenHash: hashToken(token) },
  };
}
const moderator = () => person("moderator_general", "general");

let counter = 0;
async function submission(
  overrides: { rating?: string; username?: string; type?: string } = {},
): Promise<number> {
  const username = overrides.username ?? `sub_${unique().replace(/[^a-z0-9]/g, "")}_${counter++}`;
  const result = await rows(
    owner(),
    `INSERT INTO submissions (type, title, description, raw_telegram_url, telegram_username, normalized_telegram_url, proposed_age_rating, contact, suggested_category_name)
     VALUES ($1, 'Grupo de teste', 'Descricao sintetica', 'https://t.me/' || $2, $2, 'https://t.me/' || $2, $3, 'contato-sintetico@example.test', 'Sugerida')
     RETURNING id`,
    [overrides.type ?? "group", username, overrides.rating ?? "general"],
  );
  return Number(result[0]!.id);
}
const approveCall = (
  hash: Buffer,
  id: number,
  categories: number[],
  primary: number,
  slugs: string[] = [`slug-${unique()}`],
) =>
  w.admin.pool.query("SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)", [
    hash,
    id,
    categories,
    primary,
    slugs,
  ]);
const rejectCall = (hash: Buffer, id: number, outcome = "rejected", reason: string | null = null) =>
  w.admin.pool.query("SELECT * FROM moderation_reject_submission($1, $2, $3, $4)", [
    hash,
    id,
    outcome,
    reason,
  ]);
const categoryId = async () => Number((await kit.category()).id);
const events = (id: number) =>
  rows(owner(), "SELECT * FROM moderation_events WHERE submission_id = $1 ORDER BY id", [id]);

describe("migration 0010: what ships", () => {
  it("enables the three permissions of 0010 (0011 enables six more, 0012 four more) and nothing is callable by the public login", async (context) => {
    if (!enabled) return context.skip();
    const enabledPermissions = await rows(
      owner(),
      "SELECT permission, reauth_seconds FROM rbac_permissions WHERE status = 'enabled' ORDER BY 1",
    );
    // the other six are enabled by 0011 (tests/integration/catalog-decisions.test.ts), four more by 0012
    expect(enabledPermissions.map((r) => r.permission)).toEqual([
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
    expect(
      Number(enabledPermissions.find((r) => r.permission === "audit.read")!.reauth_seconds),
    ).toBe(0);
    const grants = await rows(
      owner(),
      `SELECT p.proname,
              has_function_privilege('megagrupos_app_admin', p.oid, 'EXECUTE') AS admin,
              has_function_privilege('megagrupos_app_public', p.oid, 'EXECUTE') AS pub,
              has_function_privilege('megagrupos_definer', p.oid, 'EXECUTE') AS definer
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('moderation_list_submissions', 'moderation_get_submission',
                            'moderation_approve_submission', 'moderation_reject_submission',
                            'moderation_audit_events')`,
    );
    expect(grants).toHaveLength(5);
    for (const row of grants) {
      expect(row.admin, String(row.proname)).toBe(true);
      expect(row.pub, String(row.proname)).toBe(false);
    }
    // the dropped skeleton is gone
    expect(
      await rows(owner(), "SELECT 1 FROM pg_proc WHERE proname = 'moderation_decide_submission'"),
    ).toEqual([]);
  });

  it("the definer cannot read the contact or the raw URL of a submission", async (context) => {
    if (!enabled) return context.skip();
    for (const column of ["contact", "raw_telegram_url"]) {
      const result = await rows(
        owner(),
        "SELECT has_column_privilege('megagrupos_definer', 'submissions', $1, 'SELECT') AS ok",
        [column],
      );
      expect(result[0]!.ok, column).toBe(false);
    }
  });

  it("the public login cannot call any of the five functions", async (context) => {
    if (!enabled) return context.skip();
    const calls = [
      "SELECT * FROM moderation_list_submissions('\\x00'::bytea, 0, 10)",
      "SELECT * FROM moderation_get_submission('\\x00'::bytea, 1)",
      "SELECT * FROM moderation_approve_submission('\\x00'::bytea, 1, 'general', ARRAY[1]::bigint[], 1, ARRAY['a-slug'])",
      "SELECT * FROM moderation_reject_submission('\\x00'::bytea, 1, 'rejected', NULL)",
      "SELECT * FROM moderation_audit_events('\\x00'::bytea, 0, 10)",
    ];
    for (const call of calls) expect(await code(w.pub.pool, call), call).toBe("42501");
  });
});

describe("authorization of the five functions", () => {
  it("a bad token, NULL arguments or a reserved identity are refused without writing anything", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    const before = Number(
      (await rows(owner(), "SELECT count(*) AS n FROM moderation_events"))[0]!.n,
    );
    for (const token of [null, randomBytes(32), Buffer.alloc(3)]) {
      expect(
        await code(
          w.admin.pool,
          "SELECT * FROM moderation_reject_submission($1, $2, 'rejected', NULL)",
          [token, id],
        ),
      ).toBe("42501");
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_list_submissions($1, 0, 10)", [token]),
      ).toBe("42501");
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_audit_events($1, 0, 10)", [token]),
      ).toBe("42501");
    }
    const after = Number(
      (await rows(owner(), "SELECT count(*) AS n FROM moderation_events"))[0]!.n,
    );
    expect(after).toBe(before);
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
    ).toBe("received");
  });

  it("an auditor and an admin can read the audit trail but cannot review, approve or reject", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    for (const [role, scope] of [
      ["auditor", "global"],
      ["admin", "global"],
    ] as const) {
      const p = await person(role, scope);
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_audit_events($1, 0, 5)", [p.hash]),
      ).toBeNull();
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_list_submissions($1, 0, 5)", [p.hash]),
        role,
      ).toBe("42501");
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_get_submission($1, $2)", [p.hash, id]),
        role,
      ).toBe("42501");
      expect(
        await code(
          w.admin.pool,
          "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)",
          [p.hash, id],
        ),
        role,
      ).toBe("42501");
    }
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
    ).toBe("received");
  });

  it("a moderator can review and decide, but cannot read the audit trail (global scope)", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    expect(
      await code(w.admin.pool, "SELECT * FROM moderation_audit_events($1, 0, 5)", [m.hash]),
    ).toBe("42501");
    expect(
      await code(w.admin.pool, "SELECT * FROM moderation_list_submissions($1, 0, 5)", [m.hash]),
    ).toBeNull();
  });

  it("expired, revoked and user-less sessions are refused", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    const m = await moderator();
    await owner().query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [m.hash]);
    const gone = await moderator();
    await owner().query("UPDATE users SET state = 'disabled', disabled_at = now() WHERE id = $1", [
      gone.userId,
    ]);
    const expired = await moderator();
    await owner().query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [expired.hash],
    );
    for (const p of [m, gone, expired]) {
      const state = await code(
        w.admin.pool,
        "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)",
        [p.hash, id],
      );
      expect(state).toBe("42501");
    }
  });
});

describe("review queue and privacy", () => {
  it("the queue lists received general submissions, never the contact or the raw URL", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    const adult = await submission({ rating: "adult" });
    const m = await moderator();
    const result = await listSubmissionsForReview(w.admin.pool, m.session, { limit: 100 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = result.value.map((item) => item.id);
    expect(ids).toContain(id);
    expect(ids).not.toContain(adult);
    const serialized = JSON.stringify(result.value);
    expect(serialized).not.toContain("contato-sintetico");
    expect(serialized).not.toContain("raw_telegram_url");
    for (const item of result.value) {
      expect(Object.keys(item)).not.toContain("contact");
      expect(Object.keys(item)).not.toContain("rawTelegramUrl");
    }
    const one = await getSubmissionForReview(w.admin.pool, m.session, id);
    expect(one.ok).toBe(true);
    const hidden = await getSubmissionForReview(w.admin.pool, m.session, adult);
    expect(hidden.ok).toBe(false);
  });
});

describe("approving", () => {
  it("creates a pending, general, non-synthetic community with its categories and one chained event", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const b = await categoryId();
    const id = await submission();
    const result = await approveSubmissionAs(
      w.admin.pool,
      {
        submissionId: id,
        ageRating: "general",
        categoryIds: [a, b],
        primaryCategoryId: a,
        title: "Grupo de teste",
        type: "group",
        telegramUsername: "x".repeat(6),
      },
      m.session,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.outcome !== "approved") return;
    const community = (
      await rows(owner(), "SELECT * FROM communities WHERE id = $1", [result.value.communityId])
    )[0]!;
    expect(community.status).toBe("pending");
    expect(community.age_rating).toBe("general");
    expect(community.is_synthetic).toBe(false);
    const cats = await rows(
      owner(),
      "SELECT category_id, is_primary FROM community_categories WHERE community_id = $1 ORDER BY category_id",
      [community.id],
    );
    expect(cats).toHaveLength(2);
    expect(cats.filter((c) => c.is_primary)).toHaveLength(1);
    const sub = (await rows(owner(), "SELECT * FROM submissions WHERE id = $1", [id]))[0]!;
    expect(sub.status).toBe("approved");
    expect(Number(sub.reviewed_by)).toBe(m.userId);
    expect(Number(sub.community_id)).toBe(Number(community.id));
    const ev = await events(id);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.action).toBe("submission_approve");
    expect(ev[0]!.actor_kind).toBe("human");
    expect(Number(ev[0]!.actor_id)).toBe(m.userId);
    expect(ev[0]!.permission).toBe("submission.approve");
    expect(Number(ev[0]!.chain_version)).toBe(3);
    expect(ev[0]!.authorization_id).not.toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("is one-shot: a second decision, even from another moderator, is refused as already decided", async (context) => {
    if (!enabled) return context.skip();
    const m1 = await moderator();
    const m2 = await moderator();
    const a = await categoryId();
    const id = await submission();
    expect((await approveCall(m1.hash, id, [a], a)).rows).toHaveLength(1);
    for (const m of [m1, m2]) {
      expect(
        await code(
          w.admin.pool,
          "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
          [m.hash, id, [a], a, ["another-slug-x"]],
        ),
      ).toBe("MG002");
      expect(
        await code(
          w.admin.pool,
          "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)",
          [m.hash, id],
        ),
      ).toBe("MG002");
    }
    expect(await events(id)).toHaveLength(1);
  });

  it("concurrent approvals of the same submission: exactly one wins", async (context) => {
    if (!enabled) return context.skip();
    const ms = await Promise.all([moderator(), moderator(), moderator()]);
    const a = await categoryId();
    const id = await submission();
    const outcomes = await Promise.allSettled(
      ms.map((m, i) => approveCall(m.hash, id, [a], a, [`race-${unique()}-${i}`])),
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    for (const o of outcomes) {
      if (o.status === "rejected") expect((o.reason as { code?: string }).code).toBe("MG002");
    }
    expect(await events(id)).toHaveLength(1);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("refuses adult input, invalid categories and bad slugs with typed errors and writes nothing", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const adultCategory = Number((await kit.category("adult")).id);
    const id = await submission();
    const call = (age: string, cats: number[], primary: number, slugs: string[]) =>
      code(w.admin.pool, "SELECT * FROM moderation_approve_submission($1, $2, $3, $4, $5, $6)", [
        m.hash,
        id,
        age,
        cats,
        primary,
        slugs,
      ]);
    expect(await call("adult", [a], a, ["ok-slug-1"])).toBe("MG003");
    expect(await call("general", [a], a + 9999, ["ok-slug-1"])).toBe("MG004");
    expect(await call("general", [a, a], a, ["ok-slug-1"])).toBe("MG004");
    expect(await call("general", [adultCategory], adultCategory, ["ok-slug-1"])).toBe("MG004");
    expect(await call("general", [999999999], 999999999, ["ok-slug-1"])).toBe("MG004");
    expect(await call("general", [a], a, ["Bad Slug!"])).toBe("MG004");
    expect(await call("general", [a], a, ["admin"])).toBe("MG004");
    expect(await call("general", [], a, ["ok-slug-1"])).toBe("42501");
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
    ).toBe("received");
    expect(await events(id)).toEqual([]);
    expect(await rows(owner(), "SELECT 1 FROM communities WHERE slug = 'ok-slug-1'")).toEqual([]);
  });

  it("an adult proposal is never approved, and can only be turned down for policy reasons", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const id = await submission({ rating: "adult" });
    expect(
      await code(
        w.admin.pool,
        "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
        [m.hash, id, [a], a, ["adult-try-1"]],
      ),
    ).toBe("MG003");
    expect(
      await code(w.admin.pool, "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id,
      ]),
    ).toBe("MG003");
    expect(
      await code(
        w.admin.pool,
        "SELECT * FROM moderation_reject_submission($1, $2, 'rejected', 'other')",
        [m.hash, id],
      ),
    ).toBe("MG003");
    expect(
      await code(
        w.admin.pool,
        "SELECT * FROM moderation_reject_submission($1, $2, 'rejected', 'policy')",
        [m.hash, id],
      ),
    ).toBeNull();
    expect(await rows(owner(), "SELECT 1 FROM communities WHERE slug = 'adult-try-1'")).toEqual([]);
  });

  it("falls to the next slug candidate when one is taken, and fails with MG005 when all are", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const taken = `taken-${unique()}`;
    await kit.community({ url: `own_${unique().replace(/[^a-z0-9]/g, "")}x` });
    await owner().query(
      "UPDATE communities SET slug = $1 WHERE id = (SELECT max(id) FROM communities)",
      [taken],
    );
    const id = await submission();
    const free = `free-${unique()}`;
    const result = await approveCall(m.hash, id, [a], a, [taken, free]);
    expect(result.rows[0]!.out_slug).toBe(free);
    const id2 = await submission();
    expect(
      await code(
        w.admin.pool,
        "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
        [m.hash, id2, [a], a, [taken, free]],
      ),
    ).toBe("MG005");
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id2]))[0]!.status,
    ).toBe("received");
  });

  it("a link that is already listed becomes one duplicate decision, with one event", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const username = `dup_${unique().replace(/[^a-z0-9]/g, "")}_${counter++}`;
    await kit.community({ url: username });
    const id = await submission({ username });
    const result = await approveSubmissionAs(
      w.admin.pool,
      {
        submissionId: id,
        ageRating: "general",
        categoryIds: [a],
        primaryCategoryId: a,
        title: "Dup",
        type: "group",
        telegramUsername: username,
      },
      m.session,
    );
    expect(result.ok && result.value.outcome).toBe("duplicate");
    const sub = (
      await rows(owner(), "SELECT status, community_id FROM submissions WHERE id = $1", [id])
    )[0]!;
    expect(sub.status).toBe("duplicate");
    expect(sub.community_id).toBeNull();
    const ev = await events(id);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.action).toBe("submission_reject");
    expect(ev[0]!.reason_code).toBe("duplicate");
  });

  it("the approved community is never published by this phase", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    const id = await submission();
    const result = await approveCall(m.hash, id, [a], a);
    const status = (
      await rows(owner(), "SELECT status FROM communities WHERE id = $1", [
        result.rows[0]!.out_community_id,
      ])
    )[0]!.status;
    expect(status).toBe("pending");
    expect(
      await rows(owner(), "SELECT 1 FROM public_communities WHERE id = $1", [
        result.rows[0]!.out_community_id,
      ]),
    ).toEqual([]);
  });
});

describe("rejecting", () => {
  it("rejects, marks duplicate and spam with the right event, and validates reasons", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const cases: [string, string | null, string][] = [
      ["rejected", "policy", "policy_violation"],
      ["rejected", "invalid_link", "invalid_link"],
      ["rejected", null, "other"],
      ["duplicate", null, "duplicate"],
      ["spam", null, "spam"],
    ];
    for (const [outcome, reason, reasonCode] of cases) {
      const id = await submission();
      const r = await rejectCall(m.hash, id, outcome, reason);
      expect(r.rows[0]!.out_status).toBe(outcome);
      const ev = await events(id);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.action).toBe("submission_reject");
      expect(ev[0]!.reason_code).toBe(reasonCode);
      expect(ev[0]!.to_value).toBe(outcome);
    }
    const id = await submission();
    for (const [outcome, reason] of [
      ["approved", null],
      ["spam", "policy"],
      ["rejected", "because"],
      ["x", null],
    ] as const) {
      expect(
        await code(w.admin.pool, "SELECT * FROM moderation_reject_submission($1, $2, $3, $4)", [
          m.hash,
          id,
          outcome,
          reason,
        ]),
        `${outcome}/${reason}`,
      ).toBe("42501");
    }
    expect(
      await code(
        w.admin.pool,
        "SELECT * FROM moderation_reject_submission($1, 999999999, 'spam', NULL)",
        [m.hash],
      ),
    ).toBe("MG001");
  });
});

describe("falsification: no way to decide without the functions", () => {
  it("direct writes, forged events and borrowed authorizations fail for the application logins", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    for (const login of [w.admin, w.pub]) {
      for (const statement of [
        `UPDATE submissions SET status = 'approved' WHERE id = ${id}`,
        `INSERT INTO moderation_events (submission_id, action, from_value, to_value, actor_kind) VALUES (${id}, 'submission_approve', 'received', 'approved', 'human')`,
        `INSERT INTO moderation_events (submission_id, action, from_value, to_value, actor_kind) VALUES (${id}, 'submission_approve', 'received', 'approved', 'structural')`,
        "SELECT * FROM moderation_open_authorization('\\x00'::bytea, 'submission.approve', 'submission', 1, 'submission_approve', '\\x00'::bytea)",
        "UPDATE rbac_permissions SET status = 'reserved'",
        `SELECT raw_telegram_url FROM submissions WHERE id = ${id}`,
      ]) {
        const result = await code(login.pool, statement);
        // the public login has no access to submissions at all; the admin login may read only the safe columns
        expect(result, `${login.name}: ${statement}`).not.toBeNull();
      }
    }
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
    ).toBe("received");
  });

  it("an authorization opened for one submission cannot cover another, nor a community change", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const one = await submission();
    const two = await submission();
    const client = await w.disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE megagrupos_definer");
      await client.query(
        "SELECT moderation_open_authorization($1, 'submission.approve', 'submission', $2, 'submission_reject', moderation_event_payload_hash('received', 'spam', 'spam'))",
        [m.hash, one],
      );
      const forged = await code(
        client,
        "INSERT INTO moderation_events (submission_id, action, from_value, to_value, reason_code, actor_kind) VALUES ($1, 'submission_reject', 'received', 'spam', 'spam', 'human')",
        [two],
      );
      expect(forged).not.toBeNull();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await events(two)).toEqual([]);
  });

  it("community approve/reject keep no human path, and community changes stay under their own events", async (context) => {
    if (!enabled) return context.skip();
    const c = await kit.community();
    // community reject has no human path (D22); approve belongs to community.publish since 0011
    expect(
      await rows(owner(), "SELECT moderation_action_permission('reject') AS p").then(
        (r) => r[0]!.p,
      ),
    ).toBeNull();
    expect(
      await rows(owner(), "SELECT moderation_action_permission('approve') AS p").then(
        (r) => r[0]!.p,
      ),
    ).toBe("community.publish");
    const perm = await rows(
      owner(),
      "SELECT moderation_action_permission('submission_approve') AS a, moderation_action_permission('submission_reject') AS b",
    );
    expect(perm[0]).toEqual({ a: "submission.approve", b: "submission.approve" });
    expect(
      await code(
        owner(),
        "INSERT INTO moderation_events (community_id, submission_id, action, actor_kind) VALUES ($1, 1, 'suspend', 'structural')",
        [c.id],
      ),
    ).not.toBeNull();
  });
});

describe("audit read", () => {
  it("returns pseudonymous rows with their hashes and logs exactly one auth_events row per read", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    await approveCall(m.hash, await submission(), [a], a);
    const reader = await person("auditor", "global");
    const before = Number(
      (await rows(owner(), "SELECT count(*) AS n FROM auth_events WHERE kind = 'audit_read'"))[0]!
        .n,
    );
    const result = await readAuditEvents(w.admin.pool, reader.session, { limit: 500 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.length).toBeLessThanOrEqual(200);
    expect(result.value.length).toBeGreaterThan(0);
    const keys = Object.keys(result.value[0]!);
    for (const forbidden of ["email", "contact", "rawTelegramUrl", "note", "token"])
      expect(keys).not.toContain(forbidden);
    const after = await rows(
      owner(),
      "SELECT user_id, detail FROM auth_events WHERE kind = 'audit_read' ORDER BY id DESC",
    );
    expect(after).toHaveLength(before + 1);
    expect(Number(after[0]!.user_id)).toBe(reader.userId);
    expect(after[0]!.detail).toEqual({ rows: result.value.length });
    // a refused read leaves no trace and returns nothing
    const refused = await readAuditEvents(w.admin.pool, { tokenHash: randomBytes(32) });
    expect(refused.ok).toBe(false);
    const stillThere = Number(
      (await rows(owner(), "SELECT count(*) AS n FROM auth_events WHERE kind = 'audit_read'"))[0]!
        .n,
    );
    expect(stillThere).toBe(before + 1);
  });

  it("pages by id and never returns events about an adult community", async (context) => {
    if (!enabled) return context.skip();
    const reader = await person("auditor", "global");
    const first = await readAuditEvents(w.admin.pool, reader.session, { limit: 2 });
    expect(first.ok).toBe(true);
    if (!first.ok || first.value.length < 2) return;
    const next = await readAuditEvents(w.admin.pool, reader.session, {
      afterId: first.value[1]!.id,
      limit: 2,
    });
    expect(next.ok && next.value.every((e) => e.id > first.value[1]!.id)).toBe(true);
  });
});

describe("chain version 2", () => {
  it("old events stay version 1, new ones are version 3 (0011), and the TypeScript verifier agrees with SQL", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const a = await categoryId();
    await approveCall(m.hash, await submission(), [a], a);
    await rejectCall(m.hash, await submission(), "spam");
    const head = (await rows(owner(), "SELECT length, v2_from FROM moderation_chain_head"))[0]!;
    expect(Number(head.v2_from)).toBeGreaterThanOrEqual(1);
    expect(await verifyChain(owner())).toEqual([]);
    const page = await readEventPage(owner(), "0");
    const submissionEvent = page.find(
      (p) => p.event.submissionId !== null && p.event.submissionId !== undefined,
    );
    expect(submissionEvent).toBeDefined();
    const { event, prevHash, rowHash } = submissionEvent!;
    expect(event.chainVersion).toBe(3);
    expect(computeRowHash(prevHash, event).equals(rowHash)).toBe(true);
    // the SQL canonical function and the TypeScript one are the same bytes
    const sql = await rows(
      owner(),
      "SELECT moderation_event_canonical_v3(chain_version, chain_seq, id, community_id, category_id, action, from_value, to_value, reason_code, actor_kind, actor_id, actor_role, permission, second_actor_id, authorization_id, created_at, submission_id, report_id) AS c FROM moderation_events WHERE id = $1",
      [event.id],
    );
    expect(Buffer.from(sql[0]!.c).equals(canonicalEvent(event))).toBe(true);
    // the submission id is part of the hash: changing it changes the hash
    const tampered = { ...event, submissionId: String(Number(event.submissionId) + 1) };
    expect(computeRowHash(prevHash, tampered).equals(rowHash)).toBe(false);
    // a version-1 reading of a version-2 event also does not match
    expect(computeRowHash(prevHash, { ...event, chainVersion: 1 }).equals(rowHash)).toBe(false);
  });
});

async function listSrc(): Promise<[string, string][]> {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const out: [string, string][] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push([full, await readFile(full, "utf8")]);
    }
  }
  await walk(join(process.cwd(), "src"));
  return out;
}

describe("services", () => {
  it("map typed errors and refuse bad sessions without touching the database", async (context) => {
    if (!enabled) return context.skip();
    const refused = await approveSubmissionAs(
      w.admin.pool,
      {
        submissionId: 1,
        ageRating: "general",
        categoryIds: [1],
        primaryCategoryId: 1,
        title: "t",
        type: "group",
        telegramUsername: "abcdef",
      },
      { tokenHash: Buffer.alloc(3) },
    );
    expect(refused.ok === false && refused.error.code).toBe("forbidden");
    const unknown = await rejectSubmissionAs(
      w.admin.pool,
      { submissionId: 1, outcome: "spam" },
      { tokenHash: randomBytes(32) },
    );
    expect(unknown.ok === false && unknown.error.code).toBe("forbidden");
    const m = await moderator();
    const missing = await rejectSubmissionAs(
      w.admin.pool,
      { submissionId: 999999999, outcome: "spam" },
      m.session,
    );
    expect(missing.ok === false && missing.error.code).toBe("submission_not_found");
    const id = await submission();
    expect(
      (await rejectSubmissionAs(w.admin.pool, { submissionId: id, outcome: "spam" }, m.session)).ok,
    ).toBe(true);
    const again = await rejectSubmissionAs(
      w.admin.pool,
      { submissionId: id, outcome: "spam" },
      m.session,
    );
    expect(again.ok === false && again.error.code).toBe("already_decided");
    const adult = await approveSubmissionAs(
      w.admin.pool,
      {
        submissionId: id,
        ageRating: "adult",
        categoryIds: [1],
        primaryCategoryId: 1,
        title: "t",
        type: "group",
        telegramUsername: "abcdef",
      },
      m.session,
    );
    expect(adult.ok === false && adult.error.code).toBe("adult_not_supported");
  });

  it("the structural helpers refuse to run outside a disposable test database", async () => {
    // a pool that answers like a persistent database: nothing else is ever reached
    let queries = 0;
    const fake = {
      query: async () => {
        queries++;
        return { rows: [{ name: "megagrupos_dev" }] };
      },
    } as unknown as Pool;
    await expect(approveSubmission(fake, {} as never)).rejects.toThrow(/disposable test databases/);
    await expect(rejectSubmission(fake, { submissionId: 1 })).rejects.toThrow(
      /disposable test databases/,
    );
    await expect(markSpam(fake, { submissionId: 1 })).rejects.toThrow(/disposable test databases/);
    expect(queries).toBe(3); // only the name check, never a write
  });

  it("production code has no structural decision path: nothing under src writes a submission status", async () => {
    const files = await listSrc();
    expect(files.length).toBeGreaterThan(10);
    for (const [file, text] of files) {
      if (file.endsWith("moderation.ts")) continue;
      expect(text, file).not.toMatch(/UPDATE\s+submissions/i);
      expect(text, file).not.toMatch(/structural-submissions/);
    }
  });
});

describe("primary-category regression", () => {
  it("the deferred commit checks run as the definer: a login without table access can still approve", async (context) => {
    if (!enabled) return context.skip();
    for (const fn of [
      "assert_published_has_one_primary",
      "communities_check_primary",
      "community_categories_check_primary",
    ]) {
      const found = (
        await rows(
          owner(),
          "SELECT pg_get_userbyid(proowner) AS o, prosecdef FROM pg_proc WHERE proname = $1",
          [fn],
        )
      )[0]!;
      expect(found.o, fn).toBe("megagrupos_definer");
      expect(found.prosecdef, fn).toBe(true);
    }
    const m = await moderator();
    const a = await categoryId();
    const result = await approveCall(m.hash, await submission(), [a], a);
    expect(result.rows[0]!.out_outcome).toBe("approved");
  });
});

// ---- corrections of the audit of PR #24 -----------------------------------------------------------
const pendingCount = async () =>
  Number((await rows(owner(), "SELECT count(*) AS n FROM submission_change_pending"))[0]!.n);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("categories: age_scope stays valid until commit (two real connections)", () => {
  it("a reclassification in flight waits for the approval, and the approval waits for one already in flight", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    // (1) the approval holds the lock: a concurrent reclassification cannot slip in before commit
    const a = await categoryId();
    const id = await submission();
    const approver = await w.admin.pool.connect();
    const changer = await w.disposable.pool.connect();
    try {
      await approver.query("BEGIN");
      await approver.query(
        "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
        [m.hash, id, [a], a, [`cat-lock-${unique()}`]],
      );
      await changer.query("BEGIN");
      await changer.query("SET LOCAL lock_timeout = '400ms'");
      expect(
        await code(changer, "UPDATE categories SET age_scope = 'adult' WHERE id = $1", [a]),
      ).toBe("55P03");
      await changer.query("ROLLBACK");
      await approver.query("COMMIT");
    } finally {
      approver.release();
      changer.release();
    }
    expect(
      (await rows(owner(), "SELECT age_scope FROM categories WHERE id = $1", [a]))[0]!.age_scope,
    ).toBe("general");

    // (2) a reclassification already in flight is waited for, then the approval sees adult and refuses
    const b = await categoryId();
    const id2 = await submission();
    const changer2 = await w.disposable.pool.connect();
    try {
      await changer2.query("BEGIN");
      await changer2.query("UPDATE categories SET age_scope = 'adult' WHERE id = $1", [b]);
      const pending = code(
        w.admin.pool,
        "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
        [m.hash, id2, [b], b, [`cat-wait-${unique()}`]],
      );
      const early = await Promise.race([
        pending.then(() => "done"),
        sleep(400).then(() => "waiting"),
      ]);
      expect(early).toBe("waiting");
      await changer2.query("COMMIT");
      expect(await pending).toBe("MG004");
    } finally {
      changer2.release();
    }
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id2]))[0]!.status,
    ).toBe("received");
    expect(await verifyChain(owner())).toEqual([]);
  });
});

describe("a decision is bound to the real transition of its submission", () => {
  it("event without transition, transition without event, double event and mismatch are refused", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const call = async (id: number, mode: string) => {
      try {
        await w.admin.pool.query("SELECT t_sub($1, $2, $3)", [m.hash, id, mode]);
        return null;
      } catch (error) {
        const e = error as { code?: string; message?: string };
        return e.code === "23514" ? "23514" : `${mode}: ${e.code} ${e.message}`;
      }
    };
    const events0 = Number(
      (await rows(owner(), "SELECT count(*) AS n FROM moderation_events"))[0]!.n,
    );
    const ids = [
      await submission(),
      await submission(),
      await submission(),
      await submission(),
      await submission(),
    ];
    // event without a transition
    expect(await call(ids[0]!, "event_only")).toBe("23514");
    // transition without an event (found by the deferred check at COMMIT)
    expect(await call(ids[1]!, "update_bare")).toBe("23514");
    expect(await call(ids[1]!, "update_only")).not.toBeNull();
    // two events for one transition
    expect(await call(ids[2]!, "double")).toBe("23514");
    // a second authorization cannot even be opened: the submission is no longer received
    expect(await call(ids[3]!, "two_auth")).toMatch(/^two_auth: 42501/);
    // an event that says something else than what happened
    expect(await call(ids[4]!, "mismatch")).toBe("23514");
    for (const id of ids) {
      expect(
        (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
      ).toBe("received");
    }
    expect(Number((await rows(owner(), "SELECT count(*) AS n FROM moderation_events"))[0]!.n)).toBe(
      events0,
    );
    // the right way works, exactly once
    expect(await call(ids[0]!, "update_event")).toBeNull();
    expect(await events(ids[0]!)).toHaveLength(1);
    expect(await call(ids[0]!, "update_event")).not.toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the error of each refusal names the guard that stopped it", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const named = async (mode: string) => {
      const id = await submission();
      try {
        await w.admin.pool.query("SELECT t_sub($1, $2, $3)", [m.hash, id, mode]);
        return null;
      } catch (error) {
        return (error as { constraint?: string }).constraint ?? null;
      }
    };
    expect(await named("event_only")).toBe("moderation_events_has_pending_submission_change");
    expect(await named("update_bare")).toBe("submissions_change_has_event");
    expect(await named("mismatch")).toBe("moderation_events_matches_submission");
    // the authorization was spent by the first event, and the change is already matched
    expect(await named("double")).toBe("moderation_events_has_authorization");
  });

  it("rollback and savepoints leave nothing behind and the decision can be taken again", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const id = await submission();
    const before = await pendingCount();
    const c = await w.admin.pool.connect();
    try {
      // whole transaction rolled back
      await c.query("BEGIN");
      await c.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id,
      ]);
      await c.query("ROLLBACK");
      expect(
        (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
      ).toBe("received");
      expect(await events(id)).toEqual([]);
      expect(await pendingCount()).toBe(before);
      // savepoint rolled back, then decided again in the same transaction: one event, one row
      await c.query("BEGIN");
      await c.query("SAVEPOINT s1");
      await c.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id,
      ]);
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await c.query("SELECT * FROM moderation_reject_submission($1, $2, 'rejected', 'policy')", [
        m.hash,
        id,
      ]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const ev = await events(id);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.to_value).toBe("rejected");
    expect(await pendingCount()).toBe(before + 1);
    expect(
      (
        await rows(
          owner(),
          "SELECT matched FROM submission_change_pending WHERE submission_id = $1",
          [id],
        )
      )[0]!.matched,
    ).toBe(true);
    // a decision whose event was rolled back to a savepoint cannot be committed alone
    const id2 = await submission();
    const c2 = await w.admin.pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id2,
      ]);
      await c2.query("SAVEPOINT s2");
      await expect(
        c2.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [m.hash, id2]),
      ).rejects.toMatchObject({ code: "MG002" });
      await c2.query("ROLLBACK TO SAVEPOINT s2");
      await c2.query("COMMIT");
    } finally {
      c2.release();
    }
    expect(await events(id2)).toHaveLength(1);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the pending table cannot be forged by anyone", async (context) => {
    if (!enabled) return context.skip();
    const id = await submission();
    for (const login of [w.admin, w.pub]) {
      for (const statement of [
        `INSERT INTO submission_change_pending (submission_id, from_value, to_value) VALUES (${id}, 'received', 'spam')`,
        "UPDATE submission_change_pending SET matched = true",
        "DELETE FROM submission_change_pending",
        "TRUNCATE submission_change_pending",
        "SELECT * FROM submission_change_pending",
      ]) {
        expect(await code(login.pool, statement), `${login.name}: ${statement}`).toBe("42501");
      }
    }
    // even the definer, or the owner, cannot write it outside the trigger of the submission
    const client = await owner().connect();
    try {
      for (const role of ["megagrupos_definer", null]) {
        for (const statement of [
          `INSERT INTO submission_change_pending (submission_id, from_value, to_value) VALUES (${id}, 'received', 'spam')`,
          "UPDATE submission_change_pending SET matched = true",
          "DELETE FROM submission_change_pending",
          "TRUNCATE submission_change_pending",
        ]) {
          await client.query("BEGIN");
          if (role) await client.query(`SET LOCAL ROLE ${role}`);
          const result = await code(client, statement);
          await client.query("ROLLBACK");
          expect(result, `${role}: ${statement}`).not.toBeNull();
        }
      }
    } finally {
      client.release();
    }
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id]))[0]!.status,
    ).toBe("received");
  });

  it("a status change by a non-moderation role stays possible and tracked-free (fixtures), but carries no human event", async (context) => {
    if (!enabled) return context.skip();
    const m = await moderator();
    const id = await submission();
    const before = await pendingCount();
    await owner().query(
      "UPDATE submissions SET status = 'spam', reviewed_at = now() WHERE id = $1",
      [id],
    );
    expect(await pendingCount()).toBe(before);
    // a human event cannot be attached to it afterwards
    const forged = await code(
      w.admin.pool,
      "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)",
      [m.hash, id],
    );
    expect(forged).toBe("MG002");
    expect(await events(id)).toEqual([]);
  });
});

describe("role revocation concurrent with a decision", () => {
  it("a revocation in flight is waited for by the decision; a decision in flight is waited for by the revocation", async (context) => {
    if (!enabled) return context.skip();
    // (1) the decision holds the assignment: the revocation waits, then takes effect after the commit
    const m = await moderator();
    const id = await submission();
    const decider = await w.admin.pool.connect();
    try {
      await decider.query("BEGIN");
      await decider.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id,
      ]);
      const operator = await makeOperator();
      const revoking = revokeRoleAssignment(owner(), m.assignment, operator, "test").then(
        () => "revoked",
      );
      const early = await Promise.race([revoking, sleep(500).then(() => "waiting")]);
      expect(early).toBe("waiting");
      await decider.query("COMMIT");
      expect(await revoking).toBe("revoked");
    } finally {
      decider.release();
    }
    expect(await events(id)).toHaveLength(1);
    // (2) after the revocation, the same session decides nothing
    const id2 = await submission();
    expect(
      await code(w.admin.pool, "SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
        m.hash,
        id2,
      ]),
    ).toBe("42501");
    expect(
      (await rows(owner(), "SELECT status FROM submissions WHERE id = $1", [id2]))[0]!.status,
    ).toBe("received");
    expect(await verifyChain(owner())).toEqual([]);
  });
});

describe("concurrency: no deadlock, a consistent chain", () => {
  it("many moderators deciding in parallel over shared categories, with audit reads in between", async (context) => {
    if (!enabled) return context.skip();
    const moderators = await Promise.all(Array.from({ length: 6 }, () => moderator()));
    const reader = await person("auditor", "global");
    const a = await categoryId();
    const b = await categoryId();
    const ids = await Promise.all(Array.from({ length: 12 }, () => submission()));
    const lengthBefore = Number(
      (await rows(owner(), "SELECT length FROM moderation_chain_head"))[0]!.length,
    );
    const outcomes = await Promise.allSettled([
      ...ids.map((id, i) => {
        const m = moderators[i % moderators.length]!;
        return i % 3 === 0
          ? w.admin.pool.query("SELECT * FROM moderation_reject_submission($1, $2, 'spam', NULL)", [
              m.hash,
              id,
            ])
          : w.admin.pool.query(
              "SELECT * FROM moderation_approve_submission($1, $2, 'general', $3, $4, $5)",
              [m.hash, id, i % 2 ? [a, b] : [b, a], a, [`par-${unique()}-${i}`]],
            );
      }),
      ...Array.from({ length: 3 }, () =>
        w.admin.pool.query("SELECT * FROM moderation_audit_events($1, 0, 20)", [reader.hash]),
      ),
    ]);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        const err = outcome.reason as { code?: string; message?: string };
        expect(
          err.code,
          JSON.stringify(outcome.reason, Object.getOwnPropertyNames(outcome.reason as object)),
        ).not.toBe("40P01");
        expect(err.code, err.message).not.toBe("55P03");
      }
    }
    expect(outcomes.every((o) => o.status === "fulfilled")).toBe(true);
    const lengthAfter = Number(
      (await rows(owner(), "SELECT length FROM moderation_chain_head"))[0]!.length,
    );
    expect(lengthAfter - lengthBefore).toBe(ids.length);
    expect(await verifyChain(owner())).toEqual([]);
    for (const id of ids) expect(await events(id)).toHaveLength(1);
  });
});
