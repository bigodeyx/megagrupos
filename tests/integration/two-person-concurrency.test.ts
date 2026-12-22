import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { verifyChain } from "../../src/db/chain.ts";
import { revokeRoleAssignment } from "../../src/auth/role-operator.ts";
import {
  CANCEL_SQL,
  CONFIRM_SQL,
  OPEN_SQL,
  PUBLISH_SQL,
  RELEASE_SQL,
  RESOLVE_GRAVE_SQL,
  createTwoPersonWorld,
  rows,
} from "./two-person-kit.ts";

// Stage S4, phase 0012, proposal section 8.6 and 8.5: the ten concurrency cases, each with COMMIT and
// with ROLLBACK of the side in flight, real connections and real roles, waitUntilBlocked (never a guessed
// sleep), and 200 stress rounds. No 40P01 anywhere. Everything is synthetic.

const t = createTwoPersonWorld("s43");
const owner = () => t.owner();
const admin = () => t.w.admin.pool;

beforeAll(async () => {
  await t.setup();
}, 180_000);
afterAll(async () => {
  await t.teardown();
});

interface Flight {
  client: PoolClient;
  pid: number;
}
const live = new Set<Flight>();
async function begin(pool: Pool): Promise<Flight> {
  const client = await pool.connect();
  await client.query("BEGIN");
  const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
  const flight = { client, pid };
  live.add(flight);
  return flight;
}
// a failed assertion must never leak a connection into the next test
afterEach(async () => {
  for (const f of live) {
    await f.client.query("ROLLBACK").catch(() => undefined);
    f.client.release();
  }
  live.clear();
});
/** Runs a statement on an open transaction; resolves with its error code (null when it works). */
function fire(f: Flight, sql: string, params: unknown[] = []): Promise<string | null> {
  return f.client.query(sql, params).then(
    () => null,
    (error: { code?: string }) => error.code ?? "unknown",
  );
}
async function finish(f: Flight, how: "commit" | "rollback"): Promise<string | null> {
  if (!live.has(f)) return null;
  live.delete(f);
  try {
    await f.client.query(how === "commit" ? "COMMIT" : "ROLLBACK");
    return null;
  } catch (error) {
    await f.client.query("ROLLBACK").catch(() => undefined);
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    f.client.release();
  }
}
async function blocked(pid: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const r = await owner().query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [pid],
    );
    if ((r.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`backend ${pid} never blocked on a lock`);
}
const ENDINGS = ["commit", "rollback"] as const;
const NO_DEADLOCK = (codes: (string | null)[]) => expect(codes).not.toContain("40P01");

async function operatorInsert(
  f: Flight,
  kind: "order" | "review",
  reportId: number,
  communityId: number,
  outcome = "preserve_required",
) {
  const op1 = await t.people.makeOperator();
  const op2 = await t.people.makeOperator();
  if (kind === "order") {
    return fire(
      f,
      `INSERT INTO legal_preservation_orders (scope, target_id, document_digest, custody_slot, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
       VALUES ('community', $1, sha256('o'::bytea), 'owner_vault', $2, $3, $4, $5)`,
      [communityId, op1.id, op2.id, Buffer.from(op1.token), Buffer.from(op2.token)],
    );
  }
  return fire(
    f,
    `INSERT INTO legal_review_records (report_id, outcome, document_digest, custody_slot, valid_until, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
     VALUES ($1, $2, sha256('r'::bytea), 'counsel_vault', now() + interval '1 day', $3, $4, $5, $6)`,
    [reportId, outcome, op1.id, op2.id, Buffer.from(op1.token), Buffer.from(op2.token)],
  );
}

const openCount = async (permission: string, target: number) =>
  Number(
    (
      await rows(
        owner(),
        "SELECT count(*)::int AS n FROM moderation_approval_requests WHERE permission = $1 AND target_id = $2 AND status = 'open'",
        [permission, target],
      )
    )[0]!.n,
  );

describe("8.6 cases 1 to 5: openings and cancellations", () => {
  for (const ending of ENDINGS) {
    it(`1. two simultaneous openings of the same target: the second waits, then MG026 (commit) or opens (rollback) [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const c = await t.community();
      const first = await begin(admin());
      expect(await fire(first, OPEN_SQL, [a.hash, "age.confirm", c, null, null])).toBeNull();
      const second = await begin(admin());
      const pending = fire(second, OPEN_SQL, [a2.hash, "age.confirm", c, null, null]);
      await blocked(second.pid);
      const endFirst = await finish(first, ending);
      const result = await pending;
      const endSecond = await finish(second, "commit");
      NO_DEADLOCK([endFirst, result, endSecond]);
      expect(endFirst).toBeNull();
      expect(result).toBe(ending === "commit" ? "MG026" : null);
      expect(await openCount("age.confirm", c)).toBe(1);
    });

    it(`2. two openings of legal_hold.release with the SAME record: the second waits on the record [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const x = await t.terminalGrave("illegal");
      const rv = await t.review(x.reportId);
      const first = await begin(admin());
      expect(
        await fire(first, OPEN_SQL, [
          a.hash,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          rv.ref,
        ]),
      ).toBeNull();
      const second = await begin(admin());
      const pending = fire(second, OPEN_SQL, [
        a2.hash,
        "legal_hold.release",
        x.reportId,
        "legal_review_completed",
        rv.ref,
      ]);
      await blocked(second.pid);
      const endFirst = await finish(first, ending);
      const result = await pending;
      const endSecond = await finish(second, "commit");
      NO_DEADLOCK([endFirst, result, endSecond]);
      if (ending === "commit") expect(["MG026", "MG028"]).toContain(result);
      else expect(result).toBeNull();
      expect(await openCount("legal_hold.release", x.reportId)).toBe(1);
    });

    it(`3. two openings for the SAME report with different records: one opens, the other MG026, the loser's record stays free [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const x = await t.terminalGrave("minors");
      const r1 = await t.review(x.reportId);
      const r2 = await t.review(x.reportId);
      const first = await begin(admin());
      expect(
        await fire(first, OPEN_SQL, [
          a.hash,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          r1.ref,
        ]),
      ).toBeNull();
      const second = await begin(admin());
      const pending = fire(second, OPEN_SQL, [
        a2.hash,
        "legal_hold.release",
        x.reportId,
        "legal_review_completed",
        r2.ref,
      ]);
      await blocked(second.pid);
      const endFirst = await finish(first, ending);
      const result = await pending;
      const endSecond = await finish(second, "commit");
      NO_DEADLOCK([endFirst, result, endSecond]);
      expect(result).toBe(ending === "commit" ? "MG026" : null);
      expect(await openCount("legal_hold.release", x.reportId)).toBe(1);
      const bound = await rows(
        owner(),
        "SELECT id, bound_request_id FROM legal_review_records WHERE id = ANY($1)",
        [[r1.id, r2.id]],
      );
      expect(bound.filter((r) => r.bound_request_id !== null)).toHaveLength(1);
      expect(await verifyChain(owner())).toEqual([]);
    });

    it(`4a. cancellation in flight of the current request: the opening waits; commit => it opens, rollback => MG026 [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const c = await t.community();
      const r1 = await t.openOk(a, "age.confirm", c);
      const cancel = await begin(admin());
      expect(await fire(cancel, CANCEL_SQL, [a.hash, r1])).toBeNull();
      const opening = await begin(admin());
      const pending = fire(opening, OPEN_SQL, [a2.hash, "age.confirm", c, null, null]);
      await blocked(opening.pid);
      const endCancel = await finish(cancel, ending);
      const result = await pending;
      const endOpening = await finish(opening, "commit");
      NO_DEADLOCK([endCancel, result, endOpening]);
      expect(result).toBe(ending === "commit" ? null : "MG026");
      expect(await openCount("age.confirm", c)).toBe(1);
    });

    it(`4b. an opening in flight holds the old request: the cancellation of it is busy (55P03) [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const c = await t.community();
      const r1 = await t.openOk(a, "age.confirm", c);
      // the old request is past its deadline: the opening materialises it and opens the new one
      await owner().query(
        "ALTER TABLE moderation_approval_requests DISABLE TRIGGER moderation_approval_requests_guard",
      );
      await owner().query(
        "UPDATE moderation_approval_requests SET expires_at = opened_at + interval '1 millisecond' WHERE id = $1",
        [r1],
      );
      await owner().query(
        "ALTER TABLE moderation_approval_requests ENABLE TRIGGER moderation_approval_requests_guard",
      );
      const opening = await begin(admin());
      expect(await fire(opening, OPEN_SQL, [a2.hash, "age.confirm", c, null, null])).toBeNull();
      const cancel = await begin(admin());
      expect(await fire(cancel, CANCEL_SQL, [a.hash, r1])).toBe("55P03");
      await finish(cancel, "rollback");
      const endOpening = await finish(opening, ending);
      NO_DEADLOCK([endOpening]);
      expect(endOpening).toBeNull();
      // rollback: the old request stays stored as open (its expiry is only an effective state)
      expect(await openCount("age.confirm", c)).toBe(1);
    });

    it(`5. an opening and a cancellation on different targets are independent [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const a2 = await t.trust();
      const c1 = await t.community();
      const c2 = await t.community();
      const r1 = await t.openOk(a, "age.confirm", c1);
      const cancel = await begin(admin());
      const opening = await begin(admin());
      expect(await fire(cancel, CANCEL_SQL, [a.hash, r1])).toBeNull();
      expect(await fire(opening, OPEN_SQL, [a2.hash, "age.confirm", c2, null, null])).toBeNull(); // returns, never waits
      const codes = [await finish(cancel, ending), await finish(opening, ending)];
      NO_DEADLOCK(codes);
      expect(codes).toEqual([null, null]);
    });
  }
});

describe("8.6 cases 6 to 9: the preservation protocol against opening and completion", () => {
  for (const ending of ENDINGS) {
    for (const kind of ["order", "review"] as const) {
      const name =
        kind === "order" ? "preservation order (MG029)" : "preserve_required review (MG028)";
      const code = kind === "order" ? "MG029" : "MG028";
      it(`6/8. ${name} IN FLIGHT first, then an opening: it waits [${ending}]`, async (context) => {
        if (!t.enabled) return context.skip();
        const a = await t.trust();
        const x = await t.terminalGrave("illegal");
        const rv = await t.review(x.reportId);
        const operator = await begin(owner());
        expect(await operatorInsert(operator, kind, x.reportId, x.communityId)).toBeNull();
        const opening = await begin(admin());
        const pending = fire(opening, OPEN_SQL, [
          a.hash,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          rv.ref,
        ]);
        await blocked(opening.pid);
        const endOperator = await finish(operator, ending);
        const result = await pending;
        const endOpening = await finish(opening, "commit");
        NO_DEADLOCK([endOperator, result, endOpening]);
        expect(endOperator).toBeNull();
        expect(result).toBe(ending === "commit" ? code : null);
      });

      it(`7/8. opening IN FLIGHT first, then the ${name}: the operator waits; the request is valid but unusable [${ending}]`, async (context) => {
        if (!t.enabled) return context.skip();
        const a = await t.trust();
        const b = await t.trust();
        const x = await t.terminalGrave("illegal");
        const rv = await t.review(x.reportId);
        const opening = await begin(admin());
        expect(
          await fire(opening, OPEN_SQL, [
            a.hash,
            "legal_hold.release",
            x.reportId,
            "legal_review_completed",
            rv.ref,
          ]),
        ).toBeNull();
        const operator = await begin(owner());
        const pending = operatorInsert(operator, kind, x.reportId, x.communityId);
        await blocked(operator.pid);
        const endOpening = await finish(opening, ending);
        expect(await pending).toBeNull();
        const endOperator = await finish(operator, "commit");
        NO_DEADLOCK([endOpening, endOperator]);
        expect(endOpening).toBeNull();
        if (ending === "commit") {
          const request = Number(
            (
              await rows(
                owner(),
                "SELECT id FROM moderation_approval_requests WHERE target_id = $1 AND status = 'open'",
                [x.reportId],
              )
            )[0]!.id,
          );
          const before = await t.totals();
          expect(await t.call(RELEASE_SQL, b.hash, request)).toBe(code);
          expect(await t.totals()).toEqual(before);
          expect((await t.reportRow(x.reportId)).legal_hold).toBe(true);
        } else {
          expect(
            await t.openCode(a, "legal_hold.release", x.reportId, "legal_review_completed", rv.ref),
          ).toBe(code);
        }
      });

      it(`9. ${name} against a COMPLETION, in both directions [${ending}]`, async (context) => {
        if (!t.enabled) return context.skip();
        const a = await t.trust();
        const b = await t.trust();
        // completion first in flight: the operator waits
        const x = await t.terminalGrave("illegal");
        const rv = await t.review(x.reportId);
        const request = await t.openOk(
          a,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          rv.ref,
        );
        const completion = await begin(admin());
        expect(await fire(completion, RELEASE_SQL, [b.hash, request])).toBeNull();
        const operator = await begin(owner());
        const pending = operatorInsert(operator, kind, x.reportId, x.communityId);
        await blocked(operator.pid);
        const endCompletion = await finish(completion, ending);
        expect(await pending).toBeNull();
        const endOperator = await finish(operator, "commit");
        NO_DEADLOCK([endCompletion, endOperator]);
        expect((await t.reportRow(x.reportId)).legal_hold).toBe(ending === "commit" ? false : true);
        // operator first in flight: the completion waits, then MG029/MG028 (commit) or releases (rollback)
        const y = await t.terminalGrave("illegal");
        const ry = await t.review(y.reportId);
        const request2 = await t.openOk(
          a,
          "legal_hold.release",
          y.reportId,
          "legal_review_completed",
          ry.ref,
        );
        const op2 = await begin(owner());
        expect(await operatorInsert(op2, kind, y.reportId, y.communityId)).toBeNull();
        const completion2 = await begin(admin());
        const pending2 = fire(completion2, RELEASE_SQL, [b.hash, request2]);
        await blocked(completion2.pid);
        const endOp2 = await finish(op2, ending);
        const result2 = await pending2;
        const endCompletion2 = await finish(completion2, "commit");
        NO_DEADLOCK([endOp2, result2, endCompletion2]);
        expect(result2).toBe(ending === "commit" ? code : null);
        expect((await t.reportRow(y.reportId)).legal_hold).toBe(ending === "commit" ? true : false);
        expect(await verifyChain(owner())).toEqual([]);
      });
    }
  }
});

describe("8.6 case 10 and 8.5: openings and completions against the decisions of 0011", () => {
  for (const ending of ENDINGS) {
    it(`age.confirm x publication, both directions [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const b = await t.trust();
      const m = await t.moderator();
      // confirmation in flight: the publication waits; commit => publishes, rollback => MG014
      const c = await t.community();
      const request = await t.openOk(a, "age.confirm", c);
      const confirm = await begin(admin());
      expect(await fire(confirm, CONFIRM_SQL, [b.hash, request])).toBeNull();
      const publish = await begin(admin());
      const pending = fire(publish, PUBLISH_SQL, [m.hash, c]);
      await blocked(publish.pid);
      const endConfirm = await finish(confirm, ending);
      const result = await pending;
      const endPublish = await finish(publish, "commit");
      NO_DEADLOCK([endConfirm, result, endPublish]);
      expect(result).toBe(ending === "commit" ? null : "MG014");
      // publication first in flight (refused with MG014): the confirmation does not wait
      const c2 = await t.community();
      const request2 = await t.openOk(a, "age.confirm", c2);
      const publish2 = await begin(admin());
      expect(await fire(publish2, PUBLISH_SQL, [m.hash, c2])).toBe("MG014");
      const confirm2 = await begin(admin());
      const pending2 = fire(confirm2, CONFIRM_SQL, [b.hash, request2]);
      // the refused publication (MG014) takes no lock that the confirmation needs: it does not wait
      await finish(publish2, "rollback");
      expect(await pending2).toBeNull();
      expect(await finish(confirm2, ending)).toBeNull();
      expect(await verifyChain(owner())).toEqual([]);
    });

    it(`opening x serious resolution of the same report, and opening x suspension of the same community [${ending}]`, async (context) => {
      if (!t.enabled) return context.skip();
      const a = await t.trust();
      const p = await t.trust();
      const m = await t.moderator();
      // an opening of legal_hold.release on a report being resolved is refused (not terminal) or waits
      const c = await t.community();
      const r = await t.report(c, { reason: "illegal" });
      const review = await t.review(r); // registered before: the operator would wait for the report lock
      const resolving = await begin(admin());
      expect(
        await fire(resolving, RESOLVE_GRAVE_SQL, [p.hash, r, "actioned", "confirmed", null]),
      ).toBeNull();
      const opening = await begin(admin());
      const pending = fire(opening, OPEN_SQL, [
        a.hash,
        "legal_hold.release",
        r,
        "legal_review_completed",
        review.ref,
      ]);
      await blocked(opening.pid);
      const endResolving = await finish(resolving, ending);
      const result = await pending;
      const endOpening = await finish(opening, "commit");
      NO_DEADLOCK([endResolving, result, endOpening]);
      expect(result).toBe(ending === "commit" ? null : "MG025");
      // age.confirm opening against a suspension of the same community
      const c2 = await t.community({ status: "published", reviewed: true });
      const suspend = await begin(admin());
      expect(
        await fire(suspend, "SELECT * FROM moderation_suspend_community($1, $2, $3)", [
          m.hash,
          c2,
          "policy_violation",
        ]),
      ).toBeNull();
      const opening2 = await begin(admin());
      const pending2 = fire(opening2, OPEN_SQL, [a.hash, "age.confirm", c2, null, null]);
      await Promise.race([blocked(opening2.pid).catch(() => undefined), pending2]);
      const endSuspend = await finish(suspend, ending);
      const result2 = await pending2;
      const endOpening2 = await finish(opening2, "commit");
      NO_DEADLOCK([endSuspend, result2, endOpening2]);
      expect(["MG024", "MG025"]).toContain(result2); // already confirmed or not confirmable: never a wait cycle
    });
  }
});

describe("8.5 stress: 200 rounds with no deadlock and every invariant counted", () => {
  it("mixes openings, cancellations, completions, orders, reviews and revocations with random commit and rollback", async (context) => {
    if (!t.enabled) return context.skip();
    const allowed = new Set([
      null,
      "MG019",
      "MG020",
      "MG021",
      "MG022",
      "MG023",
      "MG024",
      "MG025",
      "MG026",
      "MG028",
      "MG029",
      "42501",
      "55P03",
    ]);
    const people = [await t.trust(), await t.trust(), await t.trust(), await t.trust()];
    const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)]!;
    const coin = () => (Math.random() < 0.5 ? "commit" : "rollback") as "commit" | "rollback";
    const seen = new Map<string, number>();
    const note = (code: string | null) => seen.set(String(code), (seen.get(String(code)) ?? 0) + 1);
    const settle = async (flight: Flight, sql: string, params: unknown[]) => {
      let outcome = await fire(flight, sql, params);
      const end = await finish(flight, outcome === null ? coin() : "rollback");
      outcome ??= end;
      note(outcome);
      return outcome;
    };
    const op = async (pool: Pool, sql: string, params: unknown[]) =>
      settle(await begin(pool), sql, params);

    for (let round = 0; round < 200; round++) {
      const [a, b] = [pick(people), pick(people)];
      const kind = round % 4;
      const results: (string | null)[] = [];
      if (kind === 0) {
        // two openings of one target, one of them rolled back at random
        const c = await t.community();
        results.push(
          ...(await Promise.all([
            op(admin(), OPEN_SQL, [a.hash, "age.confirm", c, null, null]),
            op(admin(), OPEN_SQL, [b.hash, "age.confirm", c, null, null]),
          ])),
        );
      } else if (kind === 1) {
        // a completion against a cancellation of the same request
        const c = await t.community();
        const opener = await t.trust();
        const request = await t.openOk(opener, "age.confirm", c);
        results.push(
          ...(await Promise.all([
            op(admin(), CONFIRM_SQL, [a.hash, request]),
            op(admin(), CANCEL_SQL, [opener.hash, request]),
            op(admin(), CONFIRM_SQL, [b.hash, request]),
          ])),
        );
      } else if (kind === 2) {
        // the legal release against an order, a review and a second opening
        const x = await t.terminalGrave(pick(["illegal", "minors"]));
        const rv = await t.review(x.reportId);
        const opener = await t.trust();
        const request = await t.openOk(
          opener,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          rv.ref,
        );
        const flight = await begin(owner());
        const operator = (async () => {
          const outcome = await operatorInsert(
            flight,
            pick(["order", "review"]),
            x.reportId,
            x.communityId,
          );
          const end = await finish(flight, outcome === null ? coin() : "rollback");
          note(outcome ?? end);
          return outcome ?? end;
        })();
        results.push(
          ...(await Promise.all([
            op(admin(), RELEASE_SQL, [a.hash, request]),
            operator,
            op(admin(), OPEN_SQL, [
              b.hash,
              "legal_hold.release",
              x.reportId,
              "legal_review_completed",
              rv.ref,
            ]),
          ])),
        );
      } else {
        // the revocation of the opener against the completion, then a reopening
        const c = await t.community();
        const opener = await t.trust();
        const request = await t.openOk(opener, "age.confirm", c);
        const revoke = revokeRoleAssignment(
          owner(),
          opener.assignment,
          await t.people.makeOperator(),
          "estresse",
        ).then(
          () => null as string | null,
          (error: { code?: string }) => error.code ?? "unknown",
        );
        results.push(
          ...(await Promise.all([
            op(admin(), CONFIRM_SQL, [a.hash, request]),
            revoke,
            op(admin(), OPEN_SQL, [b.hash, "age.confirm", c, null, null]),
          ])),
        );
      }
      NO_DEADLOCK(results);
      for (const code of results) {
        expect(allowed.has(code), `round ${round}: ${code}`).toBe(true);
      }
      // the invariants, counted on one connection
      const bad = await rows(
        owner(),
        `SELECT
           (SELECT count(*) FROM (SELECT permission, target_id FROM moderation_approval_requests WHERE status = 'open'
                                   GROUP BY 1, 2 HAVING count(*) > 1) d)::int AS two_open,
           (SELECT count(*) FROM legal_review_records l WHERE l.bound_request_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM moderation_approval_requests q WHERE q.id = l.bound_request_id))::int AS orphan_bound,
           (SELECT count(*) FROM legal_review_records l WHERE l.used_authorization_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM moderation_events e WHERE e.authorization_id = l.used_authorization_id))::int AS used_without_event,
           (SELECT count(*) FROM moderation_approval_requests q WHERE q.status = 'completed'
               AND (SELECT count(*) FROM moderation_events e WHERE e.authorization_id = q.completed_authorization_id
                       AND e.second_actor_id = q.opened_by) <> 1)::int AS completed_without_event,
           (SELECT count(*) FROM moderation_events e JOIN moderation_authorizations a ON a.id = e.authorization_id
              JOIN moderation_approval_requests q ON q.id = a.approval_request_id WHERE q.status <> 'completed')::int AS event_without_completed,
           (SELECT count(*) FROM moderation_authorizations a WHERE NOT EXISTS (SELECT 1 FROM moderation_events e WHERE e.authorization_id = a.id))::int AS auth_without_event`,
      );
      expect(bad[0], `round ${round}`).toEqual({
        two_open: 0,
        orphan_bound: 0,
        used_without_event: 0,
        completed_without_event: 0,
        event_without_completed: 0,
        auth_without_event: 0,
      });
      if (round % 50 === 49) expect(await verifyChain(owner())).toEqual([]);
    }
    expect(await verifyChain(owner())).toEqual([]);
    expect(seen.has("40P01")).toBe(false);
    console.log("stress outcomes", JSON.stringify([...seen.entries()]));
  }, 900_000);
});
