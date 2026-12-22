import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import {
  liftPreservationOrder,
  registerLegalReview,
  registerPreservationOrder,
} from "../../src/auth/legal-operator.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";
import { createModerationKit } from "./moderation-kit.ts";
import { createKit } from "./workflow-kit.ts";

/**
 * Shared world of the phase 0012 tests: a throwaway database migrated to 0012, the two real login
 * roles, synthetic people (users, sessions, role assignments written by the operator tooling) and
 * fixtures. NOTHING here grants a privilege to the definer or to anybody: the functions run with
 * exactly what the migration gave them. The only extras are test functions owned by the definer that
 * BREAK the contract on purpose, to prove the database stops them (like the 0010/0011 tests).
 */

export interface World {
  disposable: DisposableDatabase;
  admin: LoginRole;
  pub: LoginRole;
}

export const code = async (pool: Pool | PoolClient, sql: string, params: unknown[] = []) => {
  try {
    await pool.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
};
export const codeAndConstraint = async (
  pool: Pool | PoolClient,
  sql: string,
  params: unknown[] = [],
) => {
  try {
    await pool.query(sql, params);
    return null;
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    return `${e.code ?? "unknown"}:${e.constraint ?? ""}`;
  }
};
export const rows = async (pool: Pool | PoolClient, sql: string, params: unknown[] = []) =>
  (await pool.query(sql, params)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any

export const OPEN_SQL = "SELECT * FROM moderation_open_approval($1, $2, $3, $4, $5)";
export const CANCEL_SQL = "SELECT * FROM moderation_cancel_approval($1, $2)";
export const CONFIRM_SQL = "SELECT * FROM moderation_confirm_age_rating($1, $2)";
export const RELEASE_SQL = "SELECT * FROM moderation_release_legal_hold($1, $2)";
export const DISMISS_SQL = "SELECT * FROM moderation_dismiss_grave_report($1, $2)";
export const RESOLVE_GRAVE_SQL =
  "SELECT * FROM moderation_resolve_grave_report($1, $2, $3, $4, $5)";
export const PUBLISH_SQL = "SELECT * FROM moderation_publish_community($1, $2)";

// Test-only definer functions that break the contract on purpose; each must be stopped by the database.
export const TEST_FUNCTIONS = `
CREATE FUNCTION t_decision_auth(p_hash bytea, p_perm text, p_kind text, p_target bigint, p_action text,
  p_from text, p_to text, p_reason text, p_request bigint) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN moderation_open_decision_authorization(p_hash, p_perm, p_kind, p_target, p_action,
    moderation_event_payload_hash(p_from, p_to, p_reason), p_request);
END $$;
ALTER FUNCTION t_decision_auth(bytea, text, text, bigint, text, text, text, text, bigint) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_decision_auth(bytea, text, text, bigint, text, text, text, text, bigint) TO megagrupos_app_admin;

CREATE FUNCTION t_old_auth(p_hash bytea, p_perm text, p_kind text, p_target bigint, p_action text,
  p_from text, p_to text, p_reason text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN moderation_open_authorization(p_hash, p_perm, p_kind, p_target, p_action,
    moderation_event_payload_hash(p_from, p_to, p_reason));
END $$;
ALTER FUNCTION t_old_auth(bytea, text, text, bigint, text, text, text, text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_old_auth(bytea, text, text, bigint, text, text, text, text) TO megagrupos_app_admin;

-- A forged authorization written straight into the table (it skips layer 2 of the proposal) followed
-- by the real transition and its event: only the tracker (layer 4) can stop a dismissal that needs two people.
CREATE FUNCTION t_forge_report(p_hash bytea, p_perm text, p_report bigint, p_action text, p_from text,
  p_to text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE d record; v_community bigint;
BEGIN
  SELECT * INTO d FROM auth_authorize_detail(p_hash, p_perm, 'general', 0);
  SELECT community_id INTO v_community FROM reports WHERE id = p_report;
  INSERT INTO moderation_authorizations (user_id, role, permission, scope, session_id, role_assignment_id,
    event_table, target_kind, target_id, action, payload_hash, valid_until)
  VALUES (d.out_user_id, d.out_role, p_perm, d.out_scope, d.out_session_id, d.out_role_assignment_id,
    'moderation_events', 'report', p_report, p_action, moderation_event_payload_hash(p_from, p_to, p_reason),
    clock_timestamp() + interval '10 seconds');
  UPDATE reports SET status = p_to, resolved_at = clock_timestamp(), reviewed_by = d.out_user_id WHERE id = p_report;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (v_community, p_report, p_action, p_from, p_to, p_reason, 'human');
END $$;
ALTER FUNCTION t_forge_report(bytea, text, bigint, text, text, text, text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_forge_report(bytea, text, bigint, text, text, text, text) TO megagrupos_app_admin;

-- Partial completions of an age confirmation, each breaking one link on purpose.
CREATE FUNCTION t_age(p_hash bytea, p_request bigint, p_mode text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r moderation_approval_requests; v_auth bigint;
BEGIN
  SELECT * INTO r FROM moderation_approval_requests WHERE id = p_request;
  IF p_mode = 'old_auth' THEN
    PERFORM moderation_open_authorization(p_hash, 'age.confirm', 'community', r.target_id, 'confirm_age_rating',
      moderation_event_payload_hash('general', 'general', NULL));
    RETURN;
  END IF;
  IF p_mode = 'update_without_auth' THEN
    UPDATE communities SET age_rating_reviewed_at = clock_timestamp() WHERE id = r.target_id;
    RETURN;
  END IF;
  v_auth := moderation_open_decision_authorization(p_hash, 'age.confirm', 'community', r.target_id,
    'confirm_age_rating', r.payload_hash, r.id);
  IF p_mode = 'auth_only' THEN RETURN; END IF;
  UPDATE communities SET age_rating_reviewed_at = clock_timestamp() WHERE id = r.target_id;
  IF p_mode = 'update_no_event' THEN RETURN; END IF;
  IF p_mode = 'update_twice' THEN
    UPDATE communities SET age_rating_reviewed_at = clock_timestamp() WHERE id = r.target_id;
    RETURN;
  END IF;
  IF p_mode = 'complete_before_event' THEN
    UPDATE moderation_approval_requests SET status = 'completed', completed_authorization_id = v_auth,
      completed_at = clock_timestamp() WHERE id = r.id;
    RETURN;
  END IF;
  INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (r.target_id, 'confirm_age_rating', 'general', 'general', NULL, 'human');
  IF p_mode = 'double_event' THEN
    INSERT INTO moderation_events (community_id, action, from_value, to_value, reason_code, actor_kind)
      VALUES (r.target_id, 'confirm_age_rating', 'general', 'general', NULL, 'human');
    RETURN;
  END IF;
  IF p_mode = 'event_no_complete' THEN RETURN; END IF;
  UPDATE moderation_approval_requests SET status = 'completed', completed_authorization_id = v_auth,
    completed_at = clock_timestamp() WHERE id = r.id;
  IF p_mode = 'complete_then_savepoint_noop' THEN RETURN; END IF;
END $$;
ALTER FUNCTION t_age(bytea, bigint, text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_age(bytea, bigint, text) TO megagrupos_app_admin;

-- Direct statements as the definer, outside any moderation function.
CREATE FUNCTION t_definer_sql(p_sql text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN EXECUTE p_sql; END $$;
ALTER FUNCTION t_definer_sql(text) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_definer_sql(text) TO megagrupos_app_admin;

-- A release that skips the preservation protocol and every check of the review (only the second line,
-- the deferred trigger of reports, can stop it).
CREATE FUNCTION t_release_skip(p_hash bytea, p_request bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r moderation_approval_requests; v_auth bigint; v_community bigint;
BEGIN
  SELECT * INTO r FROM moderation_approval_requests WHERE id = p_request;
  SELECT community_id INTO v_community FROM reports WHERE id = r.target_id;
  v_auth := moderation_open_decision_authorization(p_hash, 'legal_hold.release', 'report', r.target_id,
    'legal_hold_release', r.payload_hash, r.id);
  UPDATE reports SET legal_hold = false WHERE id = r.target_id;
  INSERT INTO moderation_events (community_id, report_id, action, from_value, to_value, reason_code, actor_kind)
    VALUES (v_community, r.target_id, 'legal_hold_release', 'held', 'released', r.reason_code, 'human');
  UPDATE legal_review_records SET used_authorization_id = v_auth WHERE id = r.legal_review_id;
  UPDATE moderation_approval_requests SET status = 'completed', completed_authorization_id = v_auth,
    completed_at = clock_timestamp() WHERE id = r.id;
END $$;
ALTER FUNCTION t_release_skip(bytea, bigint) OWNER TO megagrupos_definer;
GRANT EXECUTE ON FUNCTION t_release_skip(bytea, bigint) TO megagrupos_app_admin;

CREATE FUNCTION t_intake(p_community bigint, p_reason text, p_contact text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_id bigint;
BEGIN
  INSERT INTO reports (community_id, reason, details, reporter_contact)
    VALUES (p_community, p_reason, 't_intake canary', p_contact) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION t_intake(bigint, text, text) TO megagrupos_app_public;
`;

export type Person = Awaited<ReturnType<ReturnType<typeof createModerationKit>["person"]>>;

export function createTwoPersonWorld(prefix: string) {
  let enabled = false;
  let w: World | undefined;
  const owner = () => w!.disposable.pool;
  const kit = createKit(() => w?.disposable.pool as Pool, prefix);
  const people = createModerationKit(() => w?.disposable.pool as Pool, prefix);

  async function setup(): Promise<void> {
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
  }

  async function teardown(): Promise<void> {
    if (!w) return;
    await w.admin.drop();
    await w.pub.drop();
    await w.disposable.drop();
  }

  interface CommunityOptions {
    status?: "pending" | "published" | "suspended" | "archived";
    reviewed?: boolean;
    synthetic?: boolean;
  }
  /** A REAL (non-synthetic) general community with one primary general category. */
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
                 CASE WHEN $5 THEN now() ELSE NULL END, 'unknown') RETURNING id`,
        [
          `com-${name}`,
          `user_${name}`,
          options.synthetic ?? false,
          status,
          options.reviewed ?? false,
        ],
      );
      const id = Number((created.rows[0] as { id: string }).id);
      const cat = await client.query(
        "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general') RETURNING id",
        [`cat-${kit.unique()}`],
      );
      await client.query(
        "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', true)",
        [id, (cat.rows[0] as { id: string }).id],
      );
      await client.query("COMMIT");
      return id;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function report(
    communityId: number,
    options: { reason?: string; details?: string | null; contact?: string | null } = {},
  ): Promise<number> {
    const result = await rows(
      owner(),
      "INSERT INTO reports (community_id, reason, details, reporter_contact) VALUES ($1, $2, $3, $4) RETURNING id",
      [communityId, options.reason ?? "minors", options.details ?? null, options.contact ?? null],
    );
    return Number(result[0]!.id);
  }

  const trust = () => people.person("trust_safety", "general");
  const moderator = () => people.person("moderator_general", "general");

  /** A serious report already decided (actioned by one person), still under legal hold. */
  async function terminalGrave(
    reason = "illegal",
    options: { contact?: string | null; communityId?: number } = {},
  ): Promise<{ communityId: number; reportId: number }> {
    const communityId = options.communityId ?? (await community());
    const reportId = await report(communityId, { reason, contact: options.contact ?? null });
    const decider = await trust();
    await rows(w!.admin.pool, RESOLVE_GRAVE_SQL, [
      decider.hash,
      reportId,
      "actioned",
      "confirmed",
      null,
    ]);
    return { communityId, reportId };
  }

  /** A legal review registered by two different responsible people, as the operator tooling does it. */
  async function review(
    reportId: number,
    options: { outcome?: "release_approved" | "preserve_required"; days?: number } = {},
  ): Promise<{ id: number; ref: string }> {
    return registerLegalReview(
      owner(),
      {
        reportId,
        outcome: options.outcome ?? "release_approved",
        documentDigest: createHash("sha256").update(randomBytes(16)).digest(),
        custodySlot: "counsel_vault",
        days: options.days,
      },
      await people.makeOperator(),
      await people.makeOperator(),
    );
  }

  async function order(scope: "report" | "community", targetId: number): Promise<{ id: number }> {
    return registerPreservationOrder(
      owner(),
      {
        scope,
        targetId,
        documentDigest: createHash("sha256").update(randomBytes(16)).digest(),
        custodySlot: "owner_vault",
      },
      await people.makeOperator(),
      await people.makeOperator(),
    );
  }

  /** Lifts an order with two fresh, distinct responsible operators (the only honest path). */
  async function lift(orderId: number, reviewId: number): Promise<void> {
    await liftPreservationOrder(
      owner(),
      orderId,
      reviewId,
      await people.makeOperator(),
      await people.makeOperator(),
    );
  }

  const call = (sql: string, ...params: unknown[]) => code(w!.admin.pool, sql, params);
  async function openOk(
    person: Person,
    permission: string,
    target: number,
    reason: string | null = null,
    ref: string | null = null,
  ): Promise<number> {
    const result = await rows(w!.admin.pool, OPEN_SQL, [
      person.hash,
      permission,
      target,
      reason,
      ref,
    ]);
    return Number(result[0]!.out_request_id);
  }
  const openCode = (
    person: Person,
    permission: string,
    target: number,
    reason: string | null = null,
    ref: string | null = null,
  ) => call(OPEN_SQL, person.hash, permission, target, reason, ref);

  const requestRow = async (id: number) =>
    (await rows(owner(), "SELECT * FROM moderation_approval_requests WHERE id = $1", [id]))[0]!;
  const communityRow = async (id: number) =>
    (await rows(owner(), "SELECT * FROM communities WHERE id = $1", [id]))[0]!;
  const reportRow = async (id: number) =>
    (await rows(owner(), "SELECT * FROM reports WHERE id = $1", [id]))[0]!;
  const totals = async () =>
    (
      await rows(
        owner(),
        `SELECT (SELECT count(*) FROM moderation_events)::int AS e,
                (SELECT count(*) FROM moderation_authorizations)::int AS a,
                (SELECT count(*) FROM moderation_approval_requests)::int AS q,
                (SELECT count(*) FROM report_change_pending)::int AS r,
                (SELECT count(*) FROM age_confirmation_pending)::int AS g,
                (SELECT length FROM moderation_chain_head)::int AS l`,
      )
    )[0]!;
  async function pidOf(client: PoolClient): Promise<number> {
    return Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
  }

  return {
    get enabled() {
      return enabled;
    },
    get w() {
      return w!;
    },
    owner,
    kit,
    people,
    setup,
    teardown,
    community,
    report,
    trust,
    moderator,
    terminalGrave,
    review,
    order,
    lift,
    call,
    openOk,
    openCode,
    requestRow,
    communityRow,
    reportRow,
    totals,
    pidOf,
  };
}
