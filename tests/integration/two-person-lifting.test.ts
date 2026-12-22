import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { registerOperator, revokeOperator } from "../../src/auth/operator.ts";
import { liftPreservationOrder } from "../../src/auth/legal-operator.ts";
import { verifyChain } from "../../src/db/chain.ts";
import { createLoginRole, type LoginRole } from "./roles-kit.ts";
import {
  PUBLISH_SQL,
  CONFIRM_SQL,
  OPEN_SQL,
  RELEASE_SQL,
  code,
  codeAndConstraint,
  createTwoPersonWorld,
  rows,
} from "./two-person-kit.ts";

// Audit of PR #28: (1) lifting a preservation order needs two NEW proofs of two distinct responsible
// operators, verified by the database in the very statement that lifts, recorded as ids only, with the
// mutual exclusion against the legal hold release preserved; (2) the age confirmation of a real community
// cannot be written, from any non-superuser role, outside the two-person flow. Real roles, synthetic data.

const t = createTwoPersonWorld("s44");
const owner = () => t.owner();
const admin = () => t.w.admin.pool;
let ops: LoginRole; // a non-superuser login with every DML privilege (stronger than the real migrator)

beforeAll(async () => {
  await t.setup();
  if (!t.enabled) return;
  ops = await createLoginRole(owner(), t.w.disposable.name, null);
  await owner().query(`GRANT USAGE ON SCHEMA public TO "${ops.name}"`);
  await owner().query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${ops.name}"`);
  await owner().query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO "${ops.name}"`);
  await owner().query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${ops.name}"`);
}, 180_000);
afterAll(async () => {
  if (t.enabled) {
    await owner().query(`DROP OWNED BY "${ops.name}"`);
    await ops.drop();
  }
  await t.teardown();
});

const held: PoolClient[] = [];
afterEach(async () => {
  for (const c of held.splice(0)) {
    await c.query("ROLLBACK").catch(() => undefined);
    c.release();
  }
});

const LIFT_SQL = `UPDATE legal_preservation_orders
    SET lifted_at = now(), lifted_review_id = $2, lifted_by_operator = $3, lift_countersigned_by_operator = $4,
        lift_registrar_proof = $5, lift_countersigner_proof = $6
  WHERE id = $1`;
type Op = { id: number; token: string };
const lift = (
  order: number,
  review: number,
  a: Op | null,
  b: Op | null,
  pa?: string,
  pb?: string,
) =>
  codeAndConstraint(owner(), LIFT_SQL, [
    order,
    review,
    a?.id ?? null,
    b?.id ?? null,
    pa === undefined ? (a ? Buffer.from(a.token) : null) : Buffer.from(pa),
    pb === undefined ? (b ? Buffer.from(b.token) : null) : Buffer.from(pb),
  ]);
const orderRow = async (id: number) =>
  (await rows(owner(), "SELECT * FROM legal_preservation_orders WHERE id = $1", [id]))[0]!;

/** An order in force plus a NEWER release_approved review of its report, ready to lift. */
async function ready(scope: "report" | "community" = "report") {
  const x = await t.terminalGrave("illegal");
  const ord = await t.order(scope, scope === "report" ? x.reportId : x.communityId);
  const rv = await t.review(x.reportId);
  return { x, ord, rv };
}

describe("lifting a preservation order: two proofs, bound to the act", () => {
  it("two valid distinct responsible operators lift it: ids recorded, proofs never stored", async (context) => {
    if (!t.enabled) return context.skip();
    for (const scope of ["report", "community"] as const) {
      const { x, ord, rv } = await ready(scope);
      const a = await t.people.makeOperator();
      const b = await t.people.makeOperator();
      expect(await lift(ord.id, rv.id, a, b)).toBeNull();
      const row = await orderRow(ord.id);
      expect(row.lifted_at).not.toBeNull();
      expect(Number(row.lifted_review_id)).toBe(rv.id);
      expect(Number(row.lifted_by_operator)).toBe(a.id);
      expect(Number(row.lift_countersigned_by_operator)).toBe(b.id);
      expect(row.lift_registrar_proof).toBeNull();
      expect(row.lift_countersigner_proof).toBeNull();
      // nothing in the row carries a token
      expect(JSON.stringify(row)).not.toContain(a.token);
      expect(JSON.stringify(row)).not.toContain(b.token);
      // the exclusion is gone only now: a release can be opened
      const p = await t.trust();
      const other = await t.review(x.reportId);
      expect(
        await t.openCode(p, "legal_hold.release", x.reportId, "legal_review_completed", other.ref),
        scope,
      ).toBeNull();
    }
  });

  it("missing, wrong, repeated, revoked and non-responsible proofs refuse the lifting, leaving the order in force", async (context) => {
    if (!t.enabled) return context.skip();
    const { ord, rv } = await ready();
    const a = await t.people.makeOperator();
    const b = await t.people.makeOperator();
    const stays = async (label: string) => {
      const row = await orderRow(ord.id);
      expect(row.lifted_at, label).toBeNull();
      expect(row.lifted_review_id, label).toBeNull();
      expect(row.lifted_by_operator, label).toBeNull();
    };
    const refused = "23514:legal_records_operators";
    expect(await lift(ord.id, rv.id, null, null), "no operators").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(await lift(ord.id, rv.id, a, null), "one operator").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    // the old form of the audit finding: only order and review
    expect(
      await codeAndConstraint(
        owner(),
        "UPDATE legal_preservation_orders SET lifted_at = now(), lifted_review_id = $2 WHERE id = $1",
        [ord.id, rv.id],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    expect(await lift(ord.id, rv.id, a, b, "wrong-token-for-a"), "wrong proof of the first").toBe(
      refused,
    );
    expect(
      await lift(ord.id, rv.id, a, b, undefined, "wrong-token-for-b"),
      "wrong proof of the second",
    ).toBe(refused);
    // proofs swapped between the two people
    expect(await lift(ord.id, rv.id, a, b, b.token, a.token), "swapped").toBe(refused);
    // the same person twice (same id, same token)
    expect(await lift(ord.id, rv.id, a, a), "same operator twice").toMatch(
      /^23514:(legal_records_operators|legal_preservation_orders_lift_two_operators)$/,
    );
    // two ids with the same token
    expect(await lift(ord.id, rv.id, a, { id: b.id, token: a.token }), "same token twice").toBe(
      refused,
    );
    // an emergency authorizer is not a responsible person
    const emergency = await registerOperator(owner(), "s44-emergency", "emergency_authorizer");
    expect(
      await lift(ord.id, rv.id, a, { id: emergency.operatorId, token: emergency.token }),
      "not responsible",
    ).toBe(refused);
    // a revoked operator
    const gone = await t.people.makeOperator();
    await revokeOperator(owner(), gone.id);
    expect(await lift(ord.id, rv.id, a, gone), "revoked").toBe(refused);
    // an operator that does not exist
    expect(await lift(ord.id, rv.id, a, { id: 999_999_999, token: "x" }), "unknown").toMatch(
      /^23(514|503):/,
    );
    await stays("after every refusal");
    // the honest call still works afterwards
    expect(await lift(ord.id, rv.id, a, b)).toBeNull();
  });

  it("the review is part of the act: wrong report, wrong outcome, older than the order, expired, other community", async (context) => {
    if (!t.enabled) return context.skip();
    const x = await t.terminalGrave("illegal");
    const ord = await t.order("report", x.reportId);
    const a = await t.people.makeOperator();
    const b = await t.people.makeOperator();
    const older = await t.review(x.reportId); // registered AFTER the order: fine
    const preserve = await t.review(x.reportId, { outcome: "preserve_required" });
    expect(await lift(ord.id, preserve.id, a, b), "preserve_required").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    const elsewhere = await t.terminalGrave("minors");
    const foreign = await t.review(elsewhere.reportId);
    expect(await lift(ord.id, foreign.id, a, b), "review of another report").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(await lift(ord.id, 999_999_999, a, b), "missing review").toMatch(/^23(514|503):/);
    // a community order accepts a review of any report of that community, and only of that community
    const sibling = await t.report(x.communityId, { reason: "minors" });
    await t.terminalGrave("minors", { communityId: x.communityId }); // keep the sibling count honest
    const stale = await t.review(x.reportId); // older than the community order registered next
    const cOrd = await t.order("community", x.communityId);
    const siblingReview = await t.review(sibling);
    expect(await lift(cOrd.id, foreign.id, a, b), "other community").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    // a review older than the order cannot lift it
    expect(await lift(cOrd.id, stale.id, a, b), "older than the order").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(
      await lift(cOrd.id, siblingReview.id, a, b),
      "sibling review of the community",
    ).toBeNull();
    // an expired review
    const op1 = await t.people.makeOperator();
    const op2 = await t.people.makeOperator();
    const dying = (
      await rows(
        owner(),
        `INSERT INTO legal_review_records (report_id, outcome, document_digest, custody_slot, valid_until, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
         VALUES ($1, 'release_approved', sha256('x'::bytea), 'counsel_vault', clock_timestamp() + interval '1200 milliseconds', $2, $3, $4, $5) RETURNING id`,
        [x.reportId, op1.id, op2.id, Buffer.from(op1.token), Buffer.from(op2.token)],
      )
    )[0]!;
    await new Promise((resolve) => setTimeout(resolve, 1400));
    expect(await lift(ord.id, Number(dying.id), a, b), "expired review").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(await lift(ord.id, older.id, a, b)).toBeNull();
  });

  it("INSERT and UPDATE straight into the table, once, never again, and no login role at all", async (context) => {
    if (!t.enabled) return context.skip();
    const { x, ord, rv } = await ready();
    const a = await t.people.makeOperator();
    const b = await t.people.makeOperator();
    const born = (extra: string) =>
      `INSERT INTO legal_preservation_orders (scope, target_id, document_digest, custody_slot, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof${extra})`;
    // an order cannot be born lifted nor with lifting columns
    expect(
      await codeAndConstraint(
        owner(),
        `${born(", lifted_by_operator")} VALUES ('report', ${x.reportId}, sha256('o'::bytea), 'owner_vault', $1, $2, $3, $4, $1)`,
        [a.id, b.id, Buffer.from(a.token), Buffer.from(b.token)],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    expect(
      await codeAndConstraint(
        owner(),
        `${born(", lift_registrar_proof")} VALUES ('report', ${x.reportId}, sha256('o'::bytea), 'owner_vault', $1, $2, $3, $4, $3)`,
        [a.id, b.id, Buffer.from(a.token), Buffer.from(b.token)],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    // any other column changes together with the lifting: refused
    expect(
      await codeAndConstraint(
        owner(),
        `UPDATE legal_preservation_orders SET lifted_at = now(), lifted_review_id = $2, lifted_by_operator = $3, lift_countersigned_by_operator = $4, lift_registrar_proof = $5, lift_countersigner_proof = $6, scope = 'community' WHERE id = $1`,
        [ord.id, rv.id, a.id, b.id, Buffer.from(a.token), Buffer.from(b.token)],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    // the operator columns alone, with no review, and clearing proofs
    expect(
      await codeAndConstraint(
        owner(),
        "UPDATE legal_preservation_orders SET lifted_by_operator = $2, lift_countersigned_by_operator = $3 WHERE id = $1",
        [ord.id, a.id, b.id],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    // the honest lifting, then never again (not by the same, not by other operators, not cleared)
    expect(await lift(ord.id, rv.id, a, b)).toBeNull();
    const c = await t.people.makeOperator();
    const d = await t.people.makeOperator();
    expect(await lift(ord.id, rv.id, c, d), "second lifting").toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(
      await codeAndConstraint(
        owner(),
        "UPDATE legal_preservation_orders SET lifted_at = NULL, lifted_review_id = NULL, lifted_by_operator = NULL, lift_countersigned_by_operator = NULL WHERE id = $1",
        [ord.id],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    expect(
      await codeAndConstraint(
        owner(),
        "UPDATE legal_preservation_orders SET lifted_by_operator = $2 WHERE id = $1",
        [ord.id, c.id],
      ),
    ).toBe("23514:legal_preservation_orders_immutable");
    // no login of the application touches the table; the definer cannot write it either
    for (const pool of [admin(), t.w.pub.pool]) {
      expect(await code(pool, LIFT_SQL, [ord.id, rv.id, a.id, b.id, null, null])).toBe("42501");
    }
    expect(
      await code(admin(), "SELECT t_definer_sql($1)", [
        `UPDATE legal_preservation_orders SET lifted_at = now() WHERE id = ${ord.id}`,
      ]),
    ).toBe("42501");
    for (const column of [
      "lifted_at",
      "lifted_review_id",
      "lifted_by_operator",
      "lift_countersigned_by_operator",
      "lift_registrar_proof",
      "lift_countersigner_proof",
      "document_digest",
    ]) {
      const secret = [
        "lift_registrar_proof",
        "lift_countersigner_proof",
        "document_digest",
      ].includes(column);
      const r = await rows(
        owner(),
        `SELECT has_column_privilege('megagrupos_definer', 'legal_preservation_orders', $1, 'UPDATE') OR (${secret} AND has_column_privilege('megagrupos_definer', 'legal_preservation_orders', $1, 'SELECT')) AS any`,
        [column],
      );
      expect(r[0]!.any, column).toBe(false);
    }
    // the stored proofs of every order are NULL
    const stored = await rows(
      owner(),
      "SELECT count(*)::int AS n FROM legal_preservation_orders WHERE lift_registrar_proof IS NOT NULL OR lift_countersigner_proof IS NOT NULL OR registrar_proof IS NOT NULL OR countersigner_proof IS NOT NULL",
    );
    expect(stored[0]!.n).toBe(0);
  });

  it("the service wrapper needs both operators and sends nothing else", async (context) => {
    if (!t.enabled) return context.skip();
    const { ord, rv } = await ready();
    const a = await t.people.makeOperator();
    await expect(
      liftPreservationOrder(owner(), ord.id, rv.id, a, { id: a.id, token: a.token }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      liftPreservationOrder(owner(), ord.id, rv.id, a, { id: a.id + 1, token: "nope" }),
    ).rejects.toThrow();
    expect((await orderRow(ord.id)).lifted_at).toBeNull();
    await t.lift(ord.id, rv.id);
    expect((await orderRow(ord.id)).lifted_at).not.toBeNull();
  });
});

describe("lifting and the legal hold release exclude each other through the community lock", () => {
  async function begin(pool: typeof admin extends () => infer P ? P : never) {
    const client = await pool.connect();
    held.push(client);
    await client.query("BEGIN");
    const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
    return { client, pid };
  }
  async function blocked(pid: number) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const r = await owner().query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [pid],
      );
      if ((r.rowCount ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("never blocked");
  }
  const fire = (c: PoolClient, sql: string, params: unknown[] = []) =>
    c.query(sql, params).then(
      () => null as string | null,
      (e: { code?: string }) => e.code ?? "unknown",
    );
  const end = async (f: { client: PoolClient }, how: "COMMIT" | "ROLLBACK") => {
    try {
      await f.client.query(how);
      return null;
    } catch (e) {
      await f.client.query("ROLLBACK").catch(() => undefined);
      return (e as { code?: string }).code ?? "unknown";
    }
  };

  for (const ending of ["COMMIT", "ROLLBACK"] as const) {
    it(`a lifting in flight makes an opening of the same community wait [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const p = await t.trust();
      const { x, ord, rv } = await ready("report");
      const a = await t.people.makeOperator();
      const b = await t.people.makeOperator();
      const release = await t.review(x.reportId);
      const lifting = await begin(owner());
      expect(
        await fire(lifting.client, LIFT_SQL, [
          ord.id,
          rv.id,
          a.id,
          b.id,
          Buffer.from(a.token),
          Buffer.from(b.token),
        ]),
      ).toBeNull();
      const opening = await begin(admin());
      const pending = fire(opening.client, OPEN_SQL, [
        p.hash,
        "legal_hold.release",
        x.reportId,
        "legal_review_completed",
        release.ref,
      ]);
      await blocked(opening.pid);
      const endLift = await end(lifting, ending);
      const result = await pending;
      const endOpen = await end(opening, "COMMIT");
      expect([endLift, result, endOpen]).not.toContain("40P01");
      expect(endLift).toBeNull();
      expect(result).toBe(ending === "COMMIT" ? null : "MG029");
    });

    it(`an opening in flight makes the lifting of an order of the same community wait; a completion after it is still sound [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const p = await t.trust();
      const q = await t.trust();
      // report X (the release) and report Y (the order) share a community
      const x = await t.terminalGrave("illegal");
      const y = await t.terminalGrave("minors", { communityId: x.communityId });
      const ord = await t.order("report", y.reportId);
      const lifter = await t.review(y.reportId);
      const release = await t.review(x.reportId);
      const a = await t.people.makeOperator();
      const b = await t.people.makeOperator();
      const opening = await begin(admin());
      expect(
        await fire(opening.client, OPEN_SQL, [
          p.hash,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          release.ref,
        ]),
      ).toBeNull();
      const lifting = await begin(owner());
      const pending = fire(lifting.client, LIFT_SQL, [
        ord.id,
        lifter.id,
        a.id,
        b.id,
        Buffer.from(a.token),
        Buffer.from(b.token),
      ]);
      await blocked(lifting.pid);
      const endOpen = await end(opening, ending);
      expect(await pending).toBeNull();
      const endLift = await end(lifting, "COMMIT");
      expect([endOpen, endLift]).not.toContain("40P01");
      if (ending === "COMMIT") {
        const request = Number(
          (
            await rows(
              owner(),
              "SELECT id FROM moderation_approval_requests WHERE target_id = $1 AND status = 'open'",
              [x.reportId],
            )
          )[0]!.id,
        );
        expect(await t.call(RELEASE_SQL, q.hash, request)).toBeNull();
        expect((await t.reportRow(x.reportId)).legal_hold).toBe(false);
      }
      expect(await verifyChain(owner())).toEqual([]);
    });
  }
});

describe("age confirmation: no write outside the two-person flow reaches a public community", () => {
  const as = async (sql: string, params: unknown[] = []) =>
    codeAndConstraint(ops.pool, sql, params);
  const insertSql = (reviewed: boolean, synthetic: boolean, status = "pending") =>
    `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status, published_at, age_rating_reviewed_at, verification_status)
     VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, ${synthetic}, '${status}',
             ${status === "pending" ? "NULL" : "now()"}, ${reviewed ? "now()" : "NULL"}, 'unknown') RETURNING id`;
  const names = () => {
    const n = t.kit.unique();
    return [`com-${n}`, `user_${n}`];
  };
  const GUARD = "23514:communities_age_review_guard";

  it("the non-superuser operator role is refused on every route that would confirm a real community", async (context) => {
    if (!t.enabled) return context.skip();
    expect(
      (await rows(owner(), "SELECT rolsuper FROM pg_roles WHERE rolname = $1", [ops.name]))[0]!
        .rolsuper,
    ).toBe(false);
    // it cannot disable the guard either
    expect(
      await as("ALTER TABLE communities DISABLE TRIGGER communities_age_review_guard"),
    ).toMatch(/^42501:/);
    expect(
      await as("SELECT set_config('session_' || 'replication_role', 'replica', false)"),
    ).toMatch(/^42501:/);
    // INSERT: a real community is never born confirmed, public or not
    expect(await as(insertSql(true, false), names())).toBe(GUARD);
    expect(await as(insertSql(true, false, "published"), names())).toBe(GUARD);
    // a real, unconfirmed one: the mark cannot be written, alone or with publication
    const real = Number((await rows(ops.pool, insertSql(false, false), names()))[0]!.id);
    expect(
      await as(`UPDATE communities SET age_rating_reviewed_at = now() WHERE id = ${real}`),
    ).toBe(GUARD);
    expect(
      await as(
        `UPDATE communities SET status = 'published', published_at = now(), age_rating_reviewed_at = now() WHERE id = ${real}`,
      ),
    ).toBe(GUARD);
    expect(
      await as(
        `UPDATE communities SET status = 'published', published_at = now() WHERE id = ${real}`,
      ),
    ).toBe("23514:communities_published_has_reviewed_age_rating");
    // via a synthetic row: carries the mark, but can never become real
    const synth = Number((await rows(ops.pool, insertSql(true, true), names()))[0]!.id);
    expect(await as(`UPDATE communities SET is_synthetic = false WHERE id = ${synth}`)).toBe(GUARD);
    expect(
      await as(
        `UPDATE communities SET is_synthetic = false, status = 'published', published_at = now() WHERE id = ${synth}`,
      ),
    ).toBe(GUARD);
    // a synthetic row without the mark that gets mark and realness in one statement
    const synth2 = Number((await rows(ops.pool, insertSql(false, true), names()))[0]!.id);
    expect(
      await as(
        `UPDATE communities SET is_synthetic = false, age_rating_reviewed_at = now() WHERE id = ${synth2}`,
      ),
    ).toBe(GUARD);
    // a delete and re-insert is the INSERT route again
    expect(await as(`DELETE FROM communities WHERE id = ${real}`)).toBeNull();
    expect(await as(insertSql(true, false), names())).toBe(GUARD);
    // the state at the end: nothing real is confirmed, nothing real is public
    const leak = await rows(
      owner(),
      "SELECT count(*)::int AS n FROM communities WHERE NOT is_synthetic AND (age_rating_reviewed_at IS NOT NULL OR status = 'published')",
    );
    expect(leak[0]!.n).toBe(0);
  });

  it("a confirmed community: the mark never changes, never clears, by any role, definer outside the flow included", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    await rows(admin(), CONFIRM_SQL, [b.hash, await t.openOk(a, "age.confirm", c)]);
    expect(await as(`UPDATE communities SET age_rating_reviewed_at = NULL WHERE id = ${c}`)).toBe(
      GUARD,
    );
    expect(
      await as(
        `UPDATE communities SET age_rating_reviewed_at = now() - interval '1 day' WHERE id = ${c}`,
      ),
    ).toBe(GUARD);

    for (const sql of [
      `UPDATE communities SET age_rating_reviewed_at = NULL WHERE id = ${c}`,
      `UPDATE communities SET age_rating_reviewed_at = now() WHERE id = ${c}`,
    ]) {
      expect(await code(admin(), "SELECT t_definer_sql($1)", [sql])).toBe("23514");
    }
    // an unconfirmed real community: the definer outside the flow is refused too
    const d = await t.community();
    expect(
      await code(admin(), "SELECT t_definer_sql($1)", [
        `UPDATE communities SET age_rating_reviewed_at = now() WHERE id = ${d}`,
      ]),
    ).toBe("23514");
    expect((await t.communityRow(d)).age_rating_reviewed_at).toBeNull();
  });

  it("end to end: the only way to a public real community is the flow, and it still works", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const m = await t.moderator();
    const c = await t.community();
    expect(await t.call(PUBLISH_SQL, m.hash, c)).toBe("MG014");
    expect((await t.communityRow(c)).status).toBe("pending");
    await rows(admin(), CONFIRM_SQL, [b.hash, await t.openOk(a, "age.confirm", c)]);
    expect(await t.call(PUBLISH_SQL, m.hash, c)).toBeNull();
    const row = await t.communityRow(c);
    expect(row.status).toBe("published");
    const events = await rows(
      owner(),
      "SELECT action FROM moderation_events WHERE community_id = $1 ORDER BY id",
      [c],
    );
    expect(events.map((e) => e.action)).toEqual(["confirm_age_rating", "approve"]);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the documented exemption: a superuser (who can bypass any trigger anyway) is the only role let through, and the integrity check refuses superuser application roles", async (context) => {
    if (!t.enabled) return context.skip();
    const sup = (
      await rows(owner(), "SELECT rolsuper FROM pg_roles WHERE rolname = session_user")
    )[0]!.rolsuper;
    expect(sup).toBe(true);
    const id = Number((await rows(owner(), insertSql(true, false), names()))[0]!.id);
    expect(id).toBeGreaterThan(0);
    // none of the real roles of the project is a superuser
    const supers = await rows(
      owner(),
      "SELECT rolname FROM pg_roles WHERE rolname LIKE 'megagrupos\\_%' AND rolname NOT LIKE 'megagrupos\\_t\\_%' AND rolsuper",
    );
    expect(supers).toEqual([]);
  });
});

// Audit of PR #28, final round: the identities of the two signers are locked FOR SHARE (ascending id, before
// the community) so that a revocation cannot slip between the validation and the act, for the registration of
// a review, the registration of an order and the lifting of an order.
describe("operator revocation against the legal acts (both directions, COMMIT and ROLLBACK)", () => {
  type Kind = "review" | "order" | "lift";
  const KINDS: Kind[] = ["review", "order", "lift"];
  const fire = (c: PoolClient, sql: string, params: unknown[] = []) =>
    c.query(sql, params).then(
      () => null as string | null,
      (e: { code?: string }) => e.code ?? "unknown",
    );
  async function begin() {
    const client = await owner().connect();
    held.push(client);
    await client.query("BEGIN");
    const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
    return { client, pid };
  }
  async function blocked(pid: number) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const r = await owner().query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [pid],
      );
      if ((r.rowCount ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("never blocked");
  }
  const end = async (f: { client: PoolClient }, how: "COMMIT" | "ROLLBACK") => {
    try {
      await f.client.query(how);
      return null;
    } catch (e) {
      await f.client.query("ROLLBACK").catch(() => undefined);
      return (e as { code?: string }).code ?? "unknown";
    }
  };
  const REVOKE =
    "UPDATE operator_identities SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL";
  const revokedAt = async (id: number) =>
    (await rows(owner(), "SELECT revoked_at FROM operator_identities WHERE id = $1", [id]))[0]!
      .revoked_at;

  /** Prepares one act and returns its statement (to run on a given connection). */
  async function prepare(kind: Kind, a: Op, b: Op) {
    const x = await t.terminalGrave("illegal");
    const pa = Buffer.from(a.token);
    const pb = Buffer.from(b.token);
    if (kind === "review") {
      return {
        sql: `INSERT INTO legal_review_records (report_id, outcome, document_digest, custody_slot, valid_until, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
              VALUES ($1, 'release_approved', sha256('r'::bytea), 'counsel_vault', now() + interval '1 day', $2, $3, $4, $5)`,
        params: [x.reportId, a.id, b.id, pa, pb],
        done: async () =>
          (
            await rows(
              owner(),
              "SELECT count(*)::int AS n FROM legal_review_records WHERE report_id = $1",
              [x.reportId],
            )
          )[0]!.n === 1,
      };
    }
    if (kind === "order") {
      return {
        sql: `INSERT INTO legal_preservation_orders (scope, target_id, document_digest, custody_slot, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
              VALUES ('report', $1, sha256('o'::bytea), 'owner_vault', $2, $3, $4, $5)`,
        params: [x.reportId, a.id, b.id, pa, pb],
        done: async () =>
          (
            await rows(
              owner(),
              "SELECT count(*)::int AS n FROM legal_preservation_orders WHERE target_id = $1",
              [x.reportId],
            )
          )[0]!.n === 1,
      };
    }
    const ord = await t.order("report", x.reportId);
    const rv = await t.review(x.reportId);
    return {
      sql: LIFT_SQL,
      params: [ord.id, rv.id, a.id, b.id, pa, pb],
      done: async () => (await orderRow(ord.id)).lifted_at !== null,
    };
  }

  for (const kind of KINDS) {
    for (const ending of ["COMMIT", "ROLLBACK"] as const) {
      it(`${kind}: a revocation in flight first makes the act wait; ${ending === "COMMIT" ? "confirmed, the act is refused" : "undone, the act proceeds"}`, async (context) => {
        if (!t.enabled) return context.skip();
        const a = await t.people.makeOperator();
        const b = await t.people.makeOperator();
        const act = await prepare(kind, a, b);
        const revoking = await begin();
        expect(await fire(revoking.client, REVOKE, [a.id])).toBeNull();
        const acting = await begin();
        const pending = fire(acting.client, act.sql, act.params);
        await blocked(acting.pid);
        const endRevoke = await end(revoking, ending);
        const result = await pending;
        const endAct = await end(acting, "COMMIT");
        expect([endRevoke, result, endAct]).not.toContain("40P01");
        expect(endRevoke).toBeNull();
        if (ending === "COMMIT") {
          expect(result).toBe("23514");
          expect(await act.done()).toBe(false);
          expect(await revokedAt(a.id)).not.toBeNull();
        } else {
          expect(result).toBeNull();
          expect(endAct).toBeNull();
          expect(await act.done()).toBe(true);
          expect(await revokedAt(a.id)).toBeNull();
        }
      });

      it(`${kind}: an act in flight first makes the revocation wait for its ${ending}`, async (context) => {
        if (!t.enabled) return context.skip();
        const a = await t.people.makeOperator();
        const b = await t.people.makeOperator();
        const act = await prepare(kind, a, b);
        const acting = await begin();
        expect(await fire(acting.client, act.sql, act.params)).toBeNull();
        const revoking = await begin();
        const pending = fire(revoking.client, REVOKE, [a.id]);
        await blocked(revoking.pid);
        // the second signer is not blocked by the first one's revocation
        expect(await revokedAt(a.id)).toBeNull();
        const endAct = await end(acting, ending);
        const result = await pending;
        const endRevoke = await end(revoking, "COMMIT");
        expect([endAct, result, endRevoke]).not.toContain("40P01");
        expect([endAct, result, endRevoke]).toEqual([null, null, null]);
        expect(await act.done()).toBe(ending === "COMMIT");
        expect(await revokedAt(a.id)).not.toBeNull();
      });
    }

    it(`${kind}: a revocation confirmed BEFORE the validation refuses the act; the second signer revoked instead behaves the same`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.people.makeOperator();
      const b = await t.people.makeOperator();
      const act = await prepare(kind, a, b);
      await owner().query(REVOKE, [b.id]);
      expect(await code(owner(), act.sql, act.params)).toBe("23514");
      expect(await act.done()).toBe(false);
    });
  }

  it("two acts sharing signers in opposite order of arguments never deadlock (ascending id locks)", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.people.makeOperator();
    const b = await t.people.makeOperator();
    const results: (string | null)[] = [];
    for (let round = 0; round < 15; round++) {
      const first = await prepare("order", a, b);
      const second = await prepare("order", b, a); // the signers swapped
      const [c1, c2] = [await begin(), await begin()];
      const out = await Promise.all([
        fire(c1.client, first.sql, first.params),
        fire(c2.client, second.sql, second.params),
      ]);
      results.push(...out, await end(c1, "COMMIT"), await end(c2, "COMMIT"));
      for (const c of [c1, c2]) {
        held.splice(held.indexOf(c.client), 1);
        c.client.release();
      }
    }
    expect(results).not.toContain("40P01");
    expect(results.every((r) => r === null)).toBe(true);
  });

  it("liftPreservationOrder reports an unknown order instead of declaring success", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.people.makeOperator();
    const b = await t.people.makeOperator();
    await expect(liftPreservationOrder(owner(), 999_999_999, 1, a, b)).rejects.toThrow(/not found/);
  });
});
