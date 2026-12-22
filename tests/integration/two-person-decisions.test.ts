import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeRoleAssignment } from "../../src/auth/role-operator.ts";
import { canonicalEvent, computeRowHash, readEventPage, verifyChain } from "../../src/db/chain.ts";
import { publishCommunityAs } from "../../src/services/catalog-moderation.ts";
import { readAuditEvents } from "../../src/services/moderation.ts";
import {
  cancelApprovalAs,
  confirmAgeRatingAs,
  dismissGraveReportAs,
  getApprovalAs,
  getGraveReportForReview,
  listApprovalsAs,
  listGraveReportsForReview,
  openApprovalAs,
  releaseLegalHoldAs,
  resolveGraveReportAs,
} from "../../src/services/two-person-decisions.ts";
import {
  CANCEL_SQL,
  CONFIRM_SQL,
  DISMISS_SQL,
  OPEN_SQL,
  PUBLISH_SQL,
  RELEASE_SQL,
  RESOLVE_GRAVE_SQL,
  code,
  codeAndConstraint,
  createTwoPersonWorld,
  rows,
} from "./two-person-kit.ts";

// Stage S4, phase 0012: the decisions of two people (age.confirm, legal_hold.release,
// report.dismiss.grave), the serious-report resolution of one person, the legal review and preservation
// records, and the links between request, authorization, resource, real transition, event and chain.
// Real PostgreSQL roles and connections; every user, session, operator, token and report is synthetic
// and lives in a throwaway database. NOTHING here grants a privilege to the definer or to anybody.

const t = createTwoPersonWorld("s42");
const owner = () => t.owner();
const admin = () => t.w.admin.pool;

beforeAll(async () => {
  await t.setup();
}, 180_000);
afterAll(async () => {
  await t.teardown();
});

// ---- what ships --------------------------------------------------------------------------------------------

describe("migration 0012: what ships", () => {
  it("enables exactly the thirteen permissions; report.dismiss.grave is new, sensitive, two people, trust_safety only", async (context) => {
    if (!t.enabled) return context.skip();
    const enabledNow = await rows(
      owner(),
      "SELECT permission FROM rbac_permissions WHERE status = 'enabled' ORDER BY 1",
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
    const dismiss = (
      await rows(
        owner(),
        "SELECT * FROM rbac_permissions WHERE permission = 'report.dismiss.grave'",
      )
    )[0]!;
    expect(dismiss.sensitive).toBe(true);
    expect(dismiss.needs_two_people).toBe(true);
    expect(Number(dismiss.reauth_seconds)).toBe(600);
    expect(dismiss.global_ok).toBe(false);
    expect(
      (
        await rows(
          owner(),
          "SELECT role FROM rbac_role_permissions WHERE permission = 'report.dismiss.grave'",
        )
      ).map((r) => r.role),
    ).toEqual(["trust_safety"]);
    for (const permission of ["age.confirm", "legal_hold.release"]) {
      const row = (
        await rows(owner(), "SELECT * FROM rbac_permissions WHERE permission = $1", [permission])
      )[0]!;
      expect(row.needs_two_people, permission).toBe(true);
      expect(Number(row.reauth_seconds), permission).toBe(600);
    }
    // D30: still reserved
    expect(
      (
        await rows(
          owner(),
          "SELECT permission FROM rbac_permissions WHERE status = 'reserved' AND permission NOT LIKE 'adult.%' ORDER BY 1",
        )
      ).map((r) => r.permission),
    ).toEqual(expect.arrayContaining(["age.reclassify", "recovery.approve"]));
  });

  it("the eleven operations are callable only by the admin login; the helpers by nobody", async (context) => {
    if (!t.enabled) return context.skip();
    const operations = [
      "moderation_open_approval",
      "moderation_cancel_approval",
      "moderation_get_approval",
      "moderation_list_approvals",
      "moderation_confirm_age_rating",
      "moderation_release_legal_hold",
      "moderation_dismiss_grave_report",
      "moderation_list_grave_reports",
      "moderation_get_grave_report",
      "moderation_resolve_grave_report",
      "moderation_audit_events",
    ];
    const helpers = [
      "moderation_open_decision_authorization",
      "moderation_opener_enabled",
      "moderation_review_problem",
      "moderation_raise_approval_error",
      "moderation_approval_effective_state",
      "moderation_complete_approval",
    ];
    const grants = await rows(
      owner(),
      `SELECT p.proname,
              has_function_privilege('megagrupos_app_admin', p.oid, 'EXECUTE') AS admin,
              has_function_privilege('megagrupos_app_public', p.oid, 'EXECUTE') AS pub,
              pg_get_userbyid(p.proowner) AS owner, p.prosecdef
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY ($1)`,
      [[...operations, ...helpers]],
    );
    for (const name of operations) {
      const row = grants.find((g) => g.proname === name)!;
      expect(row.admin, name).toBe(true);
      expect(row.pub, name).toBe(false);
      expect(row.owner, name).toBe("megagrupos_definer");
      expect(row.prosecdef, name).toBe(true);
    }
    for (const name of helpers) {
      const row = grants.find((g) => g.proname === name)!;
      expect(row.admin, name).toBe(false);
      expect(row.pub, name).toBe(false);
      expect(row.owner, name).toBe("megagrupos_definer");
    }
    // the public login cannot even call them
    const m = await t.moderator();
    expect(await code(t.w.pub.pool, OPEN_SQL, [m.hash, "age.confirm", 1, null, null])).toBe(
      "42501",
    );
    // the 0011 functions are still there, untouched by this phase (D32)
    for (const name of ["moderation_publish_community", "moderation_restore_community"]) {
      expect(
        (await rows(owner(), "SELECT 1 FROM pg_proc WHERE proname = $1", [name])).length,
        name,
      ).toBe(1);
    }
  });

  it("the privilege matrix of the definer, column by column, with no fixture grant", async (context) => {
    if (!t.enabled) return context.skip();
    const priv = async (table: string, column: string, kind: string) =>
      (
        await rows(owner(), "SELECT has_column_privilege('megagrupos_definer', $1, $2, $3) AS ok", [
          table,
          column,
          kind,
        ])
      )[0]!.ok as boolean;
    const tablePriv = async (table: string, kind: string) =>
      (
        await rows(owner(), "SELECT has_table_privilege('megagrupos_definer', $1, $2) AS ok", [
          table,
          kind,
        ])
      )[0]!.ok as boolean;
    // the contact, the reason and the details of a report are never written nor read by the definer
    expect(await priv("reports", "reporter_contact", "SELECT")).toBe(false);
    expect(await priv("reports", "reporter_contact", "UPDATE")).toBe(false);
    expect(await priv("reports", "reporter_contact_purged_at", "SELECT")).toBe(false);
    expect(await priv("reports", "reason", "UPDATE")).toBe(false);
    expect(await priv("reports", "details", "UPDATE")).toBe(false);
    expect(await priv("reports", "community_id", "UPDATE")).toBe(false);
    expect(await priv("reports", "legal_hold", "UPDATE")).toBe(true);
    expect(await priv("reports", "legal_hold_released_at", "UPDATE")).toBe(true);
    expect(await priv("reports", "legal_hold_released_at", "SELECT")).toBe(true);
    // communities: the age confirmation yes, the rating, the slug and the synthetic flag never
    expect(await priv("communities", "age_rating_reviewed_at", "UPDATE")).toBe(true);
    for (const column of ["age_rating", "slug", "is_synthetic", "index_policy"]) {
      expect(await priv("communities", column, "UPDATE"), column).toBe(false);
    }
    // the legal tables: no digest, no insert, no delete for the definer
    expect(await priv("legal_review_records", "document_digest", "SELECT")).toBe(false);
    expect(await priv("legal_preservation_orders", "document_digest", "SELECT")).toBe(false);
    expect(await priv("legal_review_records", "registrar_proof", "SELECT")).toBe(false);
    expect(await tablePriv("legal_review_records", "INSERT")).toBe(false);
    expect(await tablePriv("legal_preservation_orders", "INSERT")).toBe(false);
    expect(await tablePriv("legal_preservation_orders", "UPDATE")).toBe(false);
    for (const table of [
      "legal_review_records",
      "legal_preservation_orders",
      "moderation_approval_requests",
      "age_confirmation_pending",
    ]) {
      expect(await tablePriv(table, "DELETE"), table).toBe(false);
      expect(await tablePriv(table, "TRUNCATE"), table).toBe(false);
    }
    expect(await priv("legal_review_records", "valid_until", "UPDATE")).toBe(false);
    expect(await priv("legal_review_records", "bound_request_id", "UPDATE")).toBe(true);
    expect(await priv("legal_review_records", "used_authorization_id", "UPDATE")).toBe(true);
    expect(await priv("moderation_approval_requests", "status", "UPDATE")).toBe(true);
    expect(await priv("moderation_approval_requests", "expires_at", "UPDATE")).toBe(false);
    expect(await priv("moderation_approval_requests", "opened_by", "UPDATE")).toBe(false);
    expect(await priv("moderation_approval_requests", "status", "INSERT")).toBe(false);
    // no login role touches any of the new tables
    for (const login of ["megagrupos_app_admin", "megagrupos_app_public"]) {
      for (const table of [
        "moderation_approval_requests",
        "legal_review_records",
        "legal_preservation_orders",
        "age_confirmation_pending",
      ]) {
        const result = await rows(
          owner(),
          `SELECT has_table_privilege($1, $2, 'SELECT') OR has_table_privilege($1, $2, 'INSERT')
                  OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE') AS any`,
          [login, table],
        );
        expect(result[0]!.any, `${login} ${table}`).toBe(false);
      }
    }
  });

  it("the BEFORE INSERT triggers of moderation_events are the same three, in the same order; the new guards exist", async (context) => {
    if (!t.enabled) return context.skip();
    const triggers = await rows(
      owner(),
      `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'moderation_events' AND NOT t.tgisinternal
          AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 1) = 1 ORDER BY t.tgname`,
    );
    expect(triggers.map((r) => r.tgname)).toEqual([
      "moderation_events_consume_change",
      "moderation_events_z1_authorization",
      "moderation_events_z2_chain",
    ]);
    const named = async (table: string) =>
      (
        await rows(
          owner(),
          `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            WHERE c.relname = $1 AND NOT t.tgisinternal ORDER BY t.tgname`,
          [table],
        )
      ).map((r) => r.tgname as string);
    expect(await named("moderation_approval_requests")).toEqual([
      "moderation_approval_requests_guard",
      "moderation_approval_requests_no_truncate",
      "moderation_approval_requests_settle",
    ]);
    expect(await named("legal_review_records")).toEqual([
      "legal_review_records_before_insert",
      "legal_review_records_guard",
      "legal_review_records_no_truncate",
    ]);
    expect(await named("legal_preservation_orders")).toEqual([
      "legal_preservation_orders_before",
      "legal_preservation_orders_no_delete",
      "legal_preservation_orders_no_truncate",
    ]);
    expect(await named("age_confirmation_pending")).toEqual([
      "age_confirmation_pending_guard",
      "age_confirmation_pending_no_truncate",
      "age_confirmation_pending_settle",
    ]);
    expect(await named("reports")).toEqual(
      expect.arrayContaining([
        "reports_guard_update",
        "reports_legal_hold_release_final",
        "reports_zz_track_decision",
        "reports_zz_track_legal_hold",
      ]),
    );
    expect(await named("communities")).toEqual(
      expect.arrayContaining(["communities_age_review_guard"]),
    );
    // the guard of the authorizations runs before the two-person check (alphabetical order)
    const auth = await named("moderation_authorizations");
    expect(auth.indexOf("moderation_authorizations_guard")).toBeLessThan(
      auth.indexOf("moderation_authorizations_zz_two_person"),
    );
    // the guard of reports runs before the trackers
    const reportsTriggers = await named("reports");
    expect(reportsTriggers.indexOf("reports_guard_update")).toBeLessThan(
      reportsTriggers.indexOf("reports_zz_track_decision"),
    );
    // nothing is scheduled: no routine purges anything by itself
    expect(
      (
        await rows(owner(), "SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'pg_cron'")
      )[0]!.n,
    ).toBe(0);
  });
});

// ---- age.confirm -------------------------------------------------------------------------------------------

describe("age.confirm: two people, once, only general (D27, D32)", () => {
  it("A opens, B completes: the mark is written once, the event names both, the chain verifies, publishing then works", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const m = await t.moderator();
    // before: the 0011 publication still refuses (MG014)
    expect(await t.call(PUBLISH_SQL, m.hash, c)).toBe("MG014");
    const request = await t.openOk(a, "age.confirm", c);
    // opening decides nothing
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    const opened = await t.requestRow(request);
    expect(opened.status).toBe("open");
    expect(Number(opened.opened_by)).toBe(a.userId);
    expect(Date.parse(opened.expires_at) - Date.parse(opened.opened_at)).toBeLessThanOrEqual(
      24 * 3600 * 1000,
    );
    const before = await t.totals();
    const result = await rows(admin(), CONFIRM_SQL, [b.hash, request]);
    expect(result[0]!.out_status).toBe("completed");
    const after = await t.totals();
    expect(after.e).toBe(before.e + 1);
    expect(after.a).toBe(before.a + 1);
    expect(after.l).toBe(before.l + 1);
    expect((await t.communityRow(c)).age_rating_reviewed_at).not.toBeNull();
    const done = await t.requestRow(request);
    expect(done.status).toBe("completed");
    expect(done.completed_authorization_id).not.toBeNull();
    const events = await rows(owner(), "SELECT * FROM moderation_events WHERE community_id = $1", [
      c,
    ]);
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.action).toBe("confirm_age_rating");
    expect(event.permission).toBe("age.confirm");
    expect(Number(event.actor_id)).toBe(b.userId);
    expect(Number(event.second_actor_id)).toBe(a.userId);
    expect(Number(event.chain_version)).toBe(3);
    expect(event.from_value).toBe("general");
    expect(event.to_value).toBe("general");
    expect(event.reason_code).toBeNull();
    // the authorization is the one of the request and links back to it (vínculos 1 e 5)
    const auth = (
      await rows(owner(), "SELECT * FROM moderation_authorizations WHERE id = $1", [
        event.authorization_id,
      ])
    )[0]!;
    expect(Number(auth.approval_request_id)).toBe(request);
    expect(Number(auth.second_actor_id)).toBe(a.userId);
    expect(Number(auth.user_id)).toBe(b.userId);
    expect(Number(done.completed_authorization_id)).toBe(Number(auth.id));
    expect(await verifyChain(owner())).toEqual([]);
    // the audit read carries the second actor (a pseudonym)
    const auditor = await t.people.person("auditor", "global");
    const audit = await readAuditEvents(admin(), auditor.session, { limit: 200 });
    expect(audit.ok).toBe(true);
    if (audit.ok) {
      const mine = audit.value.find((e) => e.action === "confirm_age_rating")!;
      expect(mine).toBeDefined();
      expect(JSON.stringify(mine)).toContain(String(a.userId));
    }
    // D32: end to end, with the functions of 0011 untouched
    expect(await t.call(PUBLISH_SQL, m.hash, c)).toBeNull();
    expect((await t.communityRow(c)).status).toBe("published");
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the same person cannot complete (user, session or assignment), nor can anyone without the permission or with a stale reauthentication", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const c = await t.community();
    const request = await t.openOk(a, "age.confirm", c);
    const before = await t.totals();
    expect(await t.call(CONFIRM_SQL, a.hash, request)).toBe("MG021");
    // the same user in another session is still the same person
    const otherSession = await t.people.makeSession(a.userId);
    const { hashToken } = await import("../../src/auth/tokens.ts");
    expect(await t.call(CONFIRM_SQL, hashToken(otherSession), request)).toBe("MG021");
    const noPermission = await t.moderator();
    expect(await t.call(CONFIRM_SQL, noPermission.hash, request)).toBe("42501");
    const stale = await t.people.person("trust_safety", "general", undefined, 700);
    expect(await t.call(CONFIRM_SQL, stale.hash, request)).toBe("42501");
    expect(await t.call(CONFIRM_SQL, Buffer.alloc(32), request)).toBe("42501");
    expect(await t.call(CONFIRM_SQL, null, request)).toBe("42501");
    expect(await t.call(CONFIRM_SQL, a.hash, 99_999_999)).toBe("MG019");
    expect(await t.totals()).toEqual(before);
    expect((await t.requestRow(request)).status).toBe("open");
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    // a request of one permission is invisible to the function of another
    const b = await t.trust();
    expect(await t.call(RELEASE_SQL, b.hash, request)).toBe("MG019");
    expect(await t.call(DISMISS_SQL, b.hash, request)).toBe("MG019");
  });

  it("opening: conditions, one open request per target, no second confirmation, adult and missing are alike", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    expect(await t.openCode(a, "age.confirm", 99_999_999)).toBe("MG001");
    expect(await t.openCode(a, "age.confirm", c, "policy_violation")).toBe("42501");
    expect(await t.openCode(a, "age.confirm", c, null, "LR-0123456789ABCDEF0123")).toBe("42501");
    expect(await t.openCode(a, "report.resolve", c)).toBe("42501");
    expect(await t.openCode(await t.moderator(), "age.confirm", c)).toBe("42501");
    const request = await t.openOk(a, "age.confirm", c);
    // one open request per (permission, target), whoever asks
    expect(await t.openCode(a, "age.confirm", c)).toBe("MG026");
    expect(await t.openCode(b, "age.confirm", c)).toBe("MG026");
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM moderation_approval_requests WHERE target_id = $1 AND status = 'open' AND permission = 'age.confirm'",
          [c],
        )
      )[0]!.n,
    ).toBe(1);
    await rows(admin(), CONFIRM_SQL, [b.hash, request]);
    // already confirmed, published, synthetic, archived: refused without a request
    expect(await t.openCode(a, "age.confirm", c)).toBe("MG024");
    expect(await t.openCode(a, "age.confirm", await t.community({ reviewed: true }))).toBe("MG024");
    expect(await t.openCode(a, "age.confirm", await t.community({ synthetic: true }))).toBe(
      "MG025",
    );
    expect(await t.openCode(a, "age.confirm", await t.community({ status: "archived" }))).toBe(
      "MG025",
    );
    // a suspended community can be confirmed (D27); then it may come back with the 0011 restore
    const suspended = await t.community({ status: "suspended" });
    const sr = await t.openOk(a, "age.confirm", suspended);
    await rows(admin(), CONFIRM_SQL, [b.hash, sr]);
    expect((await t.communityRow(suspended)).age_rating_reviewed_at).not.toBeNull();
    // an adult community is "not found", exactly like a missing one (D9)
    const adult = Number((await t.kit.community({ rating: "adult", synthetic: true })).id);
    expect(await t.openCode(a, "age.confirm", adult)).toBe("MG001");
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("cancelling: only the opener, only while open; a cancelled or completed request completes nothing", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const request = await t.openOk(a, "age.confirm", c);
    // B cannot cancel A's request
    expect(await t.call(CANCEL_SQL, b.hash, request)).toBe("42501");
    expect(await t.call(CANCEL_SQL, (await t.moderator()).hash, request)).toBe("42501");
    expect(await t.call(CANCEL_SQL, a.hash, 99_999_999)).toBe("MG019");
    expect((await rows(admin(), CANCEL_SQL, [a.hash, request]))[0]!.out_status).toBe("cancelled");
    const row = await t.requestRow(request);
    expect(row.status).toBe("cancelled");
    expect(row.cancelled_at).not.toBeNull();
    expect(await t.call(CANCEL_SQL, a.hash, request)).toBe("MG020");
    expect(await t.call(CONFIRM_SQL, b.hash, request)).toBe("MG020");
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    // after the cancellation a new request can be opened for the same target
    const second = await t.openOk(b, "age.confirm", c);
    expect(second).not.toBe(request);
    await rows(admin(), CONFIRM_SQL, [a.hash, second]);
    // a completed request cannot be cancelled nor completed again
    expect(await t.call(CANCEL_SQL, b.hash, second)).toBe("MG020");
    expect(await t.call(CONFIRM_SQL, a.hash, second)).toBe("MG020");
    expect(await t.call(CONFIRM_SQL, (await t.trust()).hash, second)).toBe("MG020");
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("expiry and invalidation are effective states: an expired or invalidated request completes nothing and is materialised by the next opening", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    // expiry: the deadline is the only column an operator-level fixture shortens (guard disabled in a transaction)
    const c1 = await t.community();
    const r1 = await t.openOk(a, "age.confirm", c1);
    const client = await owner().connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE moderation_approval_requests DISABLE TRIGGER moderation_approval_requests_guard",
      );
      await client.query(
        "UPDATE moderation_approval_requests SET expires_at = opened_at + interval '1 millisecond' WHERE id = $1",
        [r1],
      );
      await client.query(
        "ALTER TABLE moderation_approval_requests ENABLE TRIGGER moderation_approval_requests_guard",
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await t.call(CONFIRM_SQL, b.hash, r1)).toBe("MG020");
    const view = await getApprovalAs(admin(), r1, a.session);
    expect(view.ok && view.value.state).toBe("expired");
    const r1b = await t.openOk(b, "age.confirm", c1);
    expect((await t.requestRow(r1)).status).toBe("expired");
    expect((await t.requestRow(r1b)).status).toBe("open");
    // invalidation: the opener's assignment is revoked
    const a2 = await t.trust();
    const c2 = await t.community();
    const r2 = await t.openOk(a2, "age.confirm", c2);
    await revokeRoleAssignment(owner(), a2.assignment, await t.people.makeOperator(), "teste");
    expect(await t.call(CONFIRM_SQL, b.hash, r2)).toBe("MG022");
    expect((await t.communityRow(c2)).age_rating_reviewed_at).toBeNull();
    expect((await t.requestRow(r2)).status).toBe("open"); // a failed call writes nothing (not even invalidated)
    const r2b = await t.openOk(b, "age.confirm", c2);
    expect((await t.requestRow(r2)).status).toBe("invalidated");
    expect(r2b).not.toBe(r2);
    // the logout of the opener's SESSION has no effect: it is a historical act
    const a3 = await t.trust();
    const c3 = await t.community();
    const r3 = await t.openOk(a3, "age.confirm", c3);
    await owner().query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1", [a3.userId]);
    await rows(admin(), CONFIRM_SQL, [b.hash, r3]);
    expect((await t.communityRow(c3)).age_rating_reviewed_at).not.toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("a state that changed between opening and completion is MG023, without any write", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const request = await t.openOk(a, "age.confirm", c);
    await owner().query("UPDATE communities SET is_synthetic = true WHERE id = $1", [c]);
    const before = await t.totals();
    expect(await t.call(CONFIRM_SQL, b.hash, request)).toBe("MG023");
    expect(await t.totals()).toEqual(before);
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    // already confirmed by the operator path in the meantime: MG024
    const c2 = await t.community();
    const r2 = await t.openOk(a, "age.confirm", c2);
    await owner().query("UPDATE communities SET age_rating_reviewed_at = now() WHERE id = $1", [
      c2,
    ]);
    expect(await t.call(CONFIRM_SQL, b.hash, r2)).toBe("MG024");
  });

  it("the guard of the mark: only the definer, only NULL -> now(), with an open two-person authorization", async (context) => {
    if (!t.enabled) return context.skip();
    const c = await t.community();
    const definerSql = (sql: string) => code(admin(), "SELECT t_definer_sql($1)", [sql]);
    // the definer outside the function: refused by the guard (never cleared nor written without authorization)
    expect(
      await definerSql(`UPDATE communities SET age_rating_reviewed_at = now() WHERE id = ${c}`),
    ).toBe("23514");
    const reviewed = await t.community({ reviewed: true });
    expect(
      await definerSql(
        `UPDATE communities SET age_rating_reviewed_at = NULL WHERE id = ${reviewed}`,
      ),
    ).toBe("23514");
    expect(await definerSql(`UPDATE communities SET age_rating = 'adult' WHERE id = ${c}`)).toBe(
      "42501",
    );
    expect(await definerSql(`UPDATE communities SET slug = 'x-${c}' WHERE id = ${c}`)).toBe(
      "42501",
    );
    // the login roles cannot write it at all
    for (const pool of [admin(), t.w.pub.pool]) {
      expect(
        await code(pool, `UPDATE communities SET age_rating_reviewed_at = now() WHERE id = ${c}`),
      ).toBe("42501");
    }
  });

  it("falsification with owner-side test functions: every broken link stops at the database, with nothing left behind", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const cases: [string, string][] = [
      ["old_auth", "42501"],
      ["update_without_auth", "23514"],
      ["auth_only", "23514"],
      ["update_no_event", "23514"],
      ["update_twice", "23514"],
      ["complete_before_event", "23514"],
      ["double_event", "23514"],
      ["event_no_complete", "23514"],
    ];
    for (const [mode, expected] of cases) {
      const c = await t.community();
      const request = await t.openOk(a, "age.confirm", c);
      const before = await t.totals();
      expect(await code(admin(), "SELECT t_age($1, $2, $3)", [b.hash, request, mode]), mode).toBe(
        expected,
      );
      const after = await t.totals();
      expect(after.e, mode).toBe(before.e);
      expect(after.a, mode).toBe(before.a);
      expect(after.g, mode).toBe(before.g);
      expect(after.l, mode).toBe(before.l);
      expect((await t.communityRow(c)).age_rating_reviewed_at, mode).toBeNull();
      expect((await t.requestRow(request)).status, mode).toBe("open");
      // and the honest path still works afterwards
      await rows(admin(), CONFIRM_SQL, [b.hash, request]);
    }
    expect(await verifyChain(owner())).toEqual([]);
    // INSERT forged into the tables of the mechanism, by every role that could try
    const c = await t.community();
    const forged = `INSERT INTO moderation_approval_requests (permission, target_kind, target_id, action, from_value, to_value, payload_hash, binding_hash, opened_by, opened_session_id, opened_role_assignment_id, opened_reauth_at, expires_at)
                    VALUES ('age.confirm', 'community', ${c}, 'confirm_age_rating', 'general', 'general', '\\x${"00".repeat(32)}', '\\x${"00".repeat(32)}', ${a.userId}, 1, 1, now(), now() + interval '1 hour')`;
    expect(await code(admin(), forged)).toBe("42501");
    expect(await code(owner(), forged)).toBe("23514");
    expect(
      await code(
        owner(),
        "UPDATE moderation_approval_requests SET expires_at = expires_at + interval '1 hour'",
      ),
    ).toBe("23514");
    expect(await code(owner(), "DELETE FROM moderation_approval_requests")).toBe("23514");
    expect(await code(owner(), "TRUNCATE moderation_approval_requests CASCADE")).toBe("23514");
    expect(
      await code(
        owner(),
        "UPDATE moderation_approval_requests SET status = 'completed' WHERE status = 'open'",
      ),
    ).toBe("23514");
    // a request forged by definer-owned code (inside the trust of the definer) is born open and unused, and the
    // completion still revalidates the opener's real assignment against the stored binding (MG022)
    expect(await code(admin(), "SELECT t_definer_sql($1)", [forged])).toBeNull();
    const forgedRow = (
      await rows(
        owner(),
        "SELECT id FROM moderation_approval_requests WHERE target_id = $1 AND status = 'open'",
        [c],
      )
    )[0]!;
    expect(await t.call(CONFIRM_SQL, b.hash, Number(forgedRow.id))).toMatch(/^MG02[23]$/);
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    // an authorization of a two-person permission never exists without its request
    const direct = (
      await rows(
        owner(),
        "SELECT id, session_id, role_assignment_id FROM moderation_authorizations ORDER BY id DESC LIMIT 1",
      )
    )[0]!;
    expect(direct).toBeDefined();
    expect(
      await code(
        owner(),
        `INSERT INTO moderation_authorizations (user_id, role, permission, scope, session_id, role_assignment_id, event_table, target_kind, target_id, action, payload_hash, valid_until)
         VALUES (${b.userId}, 'trust_safety', 'age.confirm', 'general', ${direct.session_id}, ${direct.role_assignment_id}, 'moderation_events', 'community', ${c}, 'confirm_age_rating', '\\x${"11".repeat(32)}', now() + interval '10 seconds')`,
      ),
    ).toBe("23514");
  });

  it("savepoints and rollback leave nothing behind, and a second attempt in the same transaction completes", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const request = await t.openOk(a, "age.confirm", c);
    const before = await t.totals();
    // total rollback after completing
    let client = await admin().connect();
    try {
      await client.query("BEGIN");
      await client.query(CONFIRM_SQL, [b.hash, request]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await t.totals()).toEqual(before);
    expect((await t.requestRow(request)).status).toBe("open");
    expect((await t.communityRow(c)).age_rating_reviewed_at).toBeNull();
    // ROLLBACK TO SAVEPOINT undoes request, authorization, tracker, event and mark together
    client = await admin().connect();
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT s");
      await client.query(CONFIRM_SQL, [b.hash, request]);
      await client.query("ROLLBACK TO SAVEPOINT s");
      // the mechanism tables are not readable by the login: ask the owner from outside (the rollback is real)
      expect((await t.requestRow(request)).status).toBe("open");
      await client.query(CONFIRM_SQL, [b.hash, request]); // the second attempt concludes normally
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const after = await t.totals();
    expect(after.e).toBe(before.e + 1);
    expect(after.a).toBe(before.a + 1);
    expect((await t.requestRow(request)).status).toBe("completed");
    // opening, rolled back, leaves no request and does not burn the target
    const c2 = await t.community();
    client = await admin().connect();
    try {
      await client.query("BEGIN");
      await client.query(OPEN_SQL, [a.hash, "age.confirm", c2, null, null]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM moderation_approval_requests WHERE target_id = $1",
          [c2],
        )
      )[0]!.n,
    ).toBe(0);
    await t.openOk(b, "age.confirm", c2);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the service layer: the same results, typed errors, no identity parameter", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const bad = await openApprovalAs(
      admin(),
      { permission: "age.confirm", communityId: -1 },
      a.session,
    );
    expect(bad.ok === false && bad.error.code).toBe("validation_failed");
    expect(
      (
        await openApprovalAs(
          admin(),
          { permission: "age.confirm", communityId: c },
          { tokenHash: Buffer.alloc(3) },
        )
      ).ok,
    ).toBe(false);
    const opened = await openApprovalAs(
      admin(),
      { permission: "age.confirm", communityId: c },
      a.session,
    );
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const again = await openApprovalAs(
      admin(),
      { permission: "age.confirm", communityId: c },
      b.session,
    );
    expect(again.ok === false && again.error.code).toBe("approval_already_open");
    const listed = await listApprovalsAs(admin(), b.session);
    expect(listed.ok && listed.value.some((r) => r.id === opened.value.requestId && !r.mine)).toBe(
      true,
    );
    const mine = await getApprovalAs(admin(), opened.value.requestId, a.session);
    expect(mine.ok && mine.value.mine && mine.value.state).toBe("open");
    const same = await confirmAgeRatingAs(admin(), opened.value.requestId, a.session);
    expect(same.ok === false && same.error.code).toBe("same_person");
    const done = await confirmAgeRatingAs(admin(), opened.value.requestId, b.session);
    expect(done.ok && done.value.status).toBe("completed");
    const repeat = await confirmAgeRatingAs(admin(), opened.value.requestId, b.session);
    expect(repeat.ok === false && repeat.error.code).toBe("approval_not_open");
    const cancelled = await cancelApprovalAs(admin(), opened.value.requestId, a.session);
    expect(cancelled.ok === false && cancelled.error.code).toBe("approval_not_open");
    const published = await publishCommunityAs(admin(), c, (await t.moderator()).session);
    expect(published.ok).toBe(true);
  });
});

// ---- serious reports: one person, and the two-person dismissal (D29, D33) ------------------------------------

describe("serious reports: the one-person resolution and report.dismiss.grave", () => {
  it("one person actions any serious report and dismisses an illegal one; the legal hold is never released by a resolution", async (context) => {
    if (!t.enabled) return context.skip();
    const p = await t.trust();
    const c = await t.community();
    for (const reason of ["illegal", "minors", "non_consensual_intimate"]) {
      const r = await t.report(c, { reason, contact: "denunciante@example.test" });
      expect((await t.reportRow(r)).legal_hold).toBe(true);
      const result = await rows(admin(), RESOLVE_GRAVE_SQL, [
        p.hash,
        r,
        "actioned",
        "referred",
        "nota",
      ]);
      expect(result[0]!.out_status).toBe("actioned");
      const row = await t.reportRow(r);
      expect(row.status).toBe("actioned");
      expect(row.legal_hold).toBe(true);
      expect(row.legal_hold_released_at).toBeNull();
      expect(row.reporter_contact).toBe("denunciante@example.test"); // the contact is kept under hold
      const event = (
        await rows(owner(), "SELECT * FROM moderation_events WHERE report_id = $1", [r])
      )[0]!;
      expect(event.action).toBe("report_grave_action");
      expect(event.reason_code).toBe("referred");
      expect(event.second_actor_id).toBeNull();
      expect(event.permission).toBe("report.resolve.grave");
    }
    const illegal = await t.report(c, { reason: "illegal" });
    expect(
      (
        await rows(admin(), RESOLVE_GRAVE_SQL, [p.hash, illegal, "dismissed", "no_violation", null])
      )[0]!.out_status,
    ).toBe("dismissed");
    const event = (
      await rows(owner(), "SELECT * FROM moderation_events WHERE report_id = $1", [illegal])
    )[0]!;
    expect(event.action).toBe("report_grave_dismiss");
    expect((await t.reportRow(illegal)).legal_hold).toBe(true);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("D33: dismissing minors / non_consensual_intimate by one person is refused (MG027); the only path is report.dismiss.grave with two", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    for (const reason of ["minors", "non_consensual_intimate"]) {
      const r = await t.report(c, { reason, contact: "x@example.test" });
      const before = await t.totals();
      expect(await t.call(RESOLVE_GRAVE_SQL, a.hash, r, "dismissed", "no_violation", null)).toBe(
        "MG027",
      );
      expect(await t.totals()).toEqual(before);
      expect((await t.reportRow(r)).status).toBe("open");
      // report.dismiss.grave only fits these two reasons and its own reason list
      expect(await t.openCode(a, "report.dismiss.grave", r, "confirmed")).toBe("42501");
      expect(await t.openCode(a, "report.dismiss.grave", r, null)).toBe("42501");
      expect(
        await t.openCode(a, "report.dismiss.grave", r, "no_violation", "LR-0123456789ABCDEF0123"),
      ).toBe("42501");
      const request = await t.openOk(a, "report.dismiss.grave", r, "no_violation");
      expect(await t.call(DISMISS_SQL, a.hash, request)).toBe("MG021");
      expect(await t.call(DISMISS_SQL, (await t.moderator()).hash, request)).toBe("42501");
      expect((await rows(admin(), DISMISS_SQL, [b.hash, request]))[0]!.out_status).toBe(
        "completed",
      );
      const row = await t.reportRow(r);
      expect(row.status).toBe("dismissed");
      expect(row.legal_hold).toBe(true); // a dismissal never releases the hold
      expect(row.reviewed_by).not.toBeNull();
      expect(Number(row.reviewed_by)).toBe(b.userId);
      const event = (
        await rows(owner(), "SELECT * FROM moderation_events WHERE report_id = $1", [r])
      )[0]!;
      expect(event.action).toBe("report_grave_dismiss_2p");
      expect(event.permission).toBe("report.dismiss.grave");
      expect(Number(event.actor_id)).toBe(b.userId);
      expect(Number(event.second_actor_id)).toBe(a.userId);
      expect(event.reason_code).toBe("no_violation");
      expect(await t.call(DISMISS_SQL, b.hash, request)).toBe("MG020");
    }
    // not for illegal, nor for a general report, nor for a decided one
    const illegal = await t.report(c, { reason: "illegal" });
    expect(await t.openCode(a, "report.dismiss.grave", illegal, "no_violation")).toBe("MG025");
    const spam = await t.report(c, { reason: "spam" });
    expect(await t.openCode(a, "report.dismiss.grave", spam, "no_violation")).toBe("MG025");
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("D33 cannot be bypassed: tests (a) to (g) of section 5.4, including a function that forges its own authorization", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const minors = await t.report(c, { reason: "minors" });
    const decision = (
      perm: string,
      kind: string,
      target: number,
      action: string,
      to: string,
      reason: string | null,
      request: number | null,
    ) =>
      code(admin(), "SELECT t_decision_auth($1, $2, $3, $4, $5, 'open', $6, $7, $8)", [
        b.hash,
        perm,
        kind,
        target,
        action,
        to,
        reason,
        request,
      ]);
    const before = await t.totals();
    // (a) report.resolve.grave with a dismissal action over a minors report
    expect(
      await decision(
        "report.resolve.grave",
        "report",
        minors,
        "report_grave_dismiss",
        "dismissed",
        "no_violation",
        null,
      ),
    ).toBe("42501");
    // (b) the same with the 0011 actions and their permission
    expect(
      await decision("report.resolve", "report", minors, "report_dismiss", "dismissed", null, null),
    ).toBe("42501");
    expect(
      await decision("report.resolve", "report", minors, "report_action", "actioned", null, null),
    ).toBe("42501");
    expect(
      await code(
        admin(),
        "SELECT t_old_auth($1, 'report.resolve', 'report', $2, 'report_dismiss', 'open', 'dismissed', NULL)",
        [b.hash, minors],
      ),
    ).toBe("42501");
    // (c) the two-person action with the one-person permission
    expect(
      await decision(
        "report.resolve.grave",
        "report",
        minors,
        "report_grave_dismiss_2p",
        "dismissed",
        "no_violation",
        null,
      ),
    ).toBe("42501");
    // (d) right action and permission but no request, or a request of another target / permission / state
    expect(
      await decision(
        "report.dismiss.grave",
        "report",
        minors,
        "report_grave_dismiss_2p",
        "dismissed",
        "no_violation",
        null,
      ),
    ).toBe("42501");
    const other = await t.report(c, { reason: "non_consensual_intimate" });
    const otherRequest = await t.openOk(a, "report.dismiss.grave", other, "no_violation");
    expect(
      await decision(
        "report.dismiss.grave",
        "report",
        minors,
        "report_grave_dismiss_2p",
        "dismissed",
        "no_violation",
        otherRequest,
      ),
    ).toBe("23514");
    const ageCommunity = await t.community();
    const ageRequest = await t.openOk(a, "age.confirm", ageCommunity);
    expect(
      await decision(
        "report.dismiss.grave",
        "report",
        minors,
        "report_grave_dismiss_2p",
        "dismissed",
        "no_violation",
        ageRequest,
      ),
    ).toBe("23514");
    // a one-person permission never takes a request
    expect(
      await decision(
        "report.resolve.grave",
        "report",
        minors,
        "report_grave_action",
        "actioned",
        "confirmed",
        otherRequest,
      ),
    ).toBe("42501");
    // (e) an UPDATE of status without any event, and an event of "actioned" over a real transition to "dismissed"
    expect(
      await code(admin(), "SELECT t_definer_sql($1)", [
        `UPDATE reports SET status = 'dismissed', resolved_at = now() WHERE id = ${minors}`,
      ]),
    ).toBe("23514");
    expect(
      await code(
        admin(),
        "SELECT t_forge_report($1, 'report.resolve.grave', $2, 'report_grave_action', 'open', 'dismissed', 'confirmed')",
        [b.hash, minors],
      ),
    ).toBe("23514");
    // layer 4: an authorization written straight into the table (layer 2 skipped) cannot dismiss a minors report
    for (const action of ["report_grave_dismiss", "report_dismiss"]) {
      expect(
        await codeAndConstraint(
          admin(),
          "SELECT t_forge_report($1, 'report.resolve.grave', $2, $3, 'open', 'dismissed', $4)",
          [b.hash, minors, action, action === "report_dismiss" ? null : "no_violation"],
        ),
        action,
      ).toMatch(
        /^23514:(moderation_events_matches_report|moderation_authorizations_action_permission)$/,
      );
    }
    // the two-person action forged without its request fails on the authorization itself
    expect(
      await codeAndConstraint(
        admin(),
        "SELECT t_forge_report($1, 'report.dismiss.grave', $2, 'report_grave_dismiss_2p', 'open', 'dismissed', 'no_violation')",
        [b.hash, minors],
      ),
    ).toBe("23514:moderation_authorizations_needs_two_people");
    // (f) INSERT forged straight into the mechanism tables: see the age.confirm falsification test
    // nothing was written by any attempt
    const after = await t.totals();
    expect(after.e).toBe(before.e);
    expect(after.a).toBe(before.a);
    expect((await t.reportRow(minors)).status).toBe("open");
    expect(await verifyChain(owner())).toEqual([]);
    // (g) the permitted paths still work: illegal dismissed by one, actioned of any by one, minors by two
    const p = await t.trust();
    const illegal = await t.report(c, { reason: "illegal" });
    expect(
      await t.call(RESOLVE_GRAVE_SQL, p.hash, illegal, "dismissed", "duplicate", null),
    ).toBeNull();
    expect(await t.call(RESOLVE_GRAVE_SQL, p.hash, minors, "actioned", "removed", null)).toBeNull();
    const nci = await t.report(c, { reason: "non_consensual_intimate" });
    const request = await t.openOk(a, "report.dismiss.grave", nci, "unverifiable");
    expect(await t.call(DISMISS_SQL, b.hash, request)).toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the queue and the detail of serious reports never carry the contact or more than 300 untrusted characters", async (context) => {
    if (!t.enabled) return context.skip();
    const p = await t.trust();
    const c = await t.community();
    const canary = "CONTATO-CANARIO-" + "x".repeat(10);
    const long = "A".repeat(500) + "\u202E\u0007fim";
    const r = await t.report(c, {
      reason: "minors",
      details: long,
      contact: `${canary}@example.test`,
    });
    const spam = await t.report(c, { reason: "spam" });
    const queue = await listGraveReportsForReview(admin(), p.session);
    expect(queue.ok).toBe(true);
    if (!queue.ok) return;
    expect(queue.value.some((i) => i.id === r)).toBe(true);
    expect(queue.value.some((i) => i.id === spam)).toBe(false); // a general report is not in this queue
    expect(JSON.stringify(queue.value)).not.toContain("AAAA");
    expect(JSON.stringify(queue.value)).not.toContain(canary);
    const detail = await getGraveReportForReview(admin(), p.session, r);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.value.details.text.length).toBe(300);
    expect(detail.value.details.truncated).toBe(true);
    expect(detail.value.details.text).not.toMatch(/[\u202E\u0007]/);
    expect(JSON.stringify(detail.value)).not.toContain(canary);
    // a moderator of general reports has no access to the serious queue
    const m = await t.moderator();
    const refused = await listGraveReportsForReview(admin(), m.session);
    expect(refused.ok === false && refused.error.code).toBe("forbidden");
    const missing = await getGraveReportForReview(admin(), p.session, spam);
    expect(missing.ok === false && missing.error.code).toBe("report_not_found");
    // one-person service
    const bad = await resolveGraveReportAs(
      admin(),
      { reportId: r, outcome: "dismissed", reason: "no_violation" },
      p.session,
    );
    expect(bad.ok === false && bad.error.code).toBe("second_approval_required");
    const ok = await resolveGraveReportAs(
      admin(),
      { reportId: r, outcome: "actioned", reason: "confirmed", note: "ok" },
      p.session,
    );
    expect(ok.ok).toBe(true);
    const twice = await resolveGraveReportAs(
      admin(),
      { reportId: r, outcome: "actioned", reason: "confirmed" },
      p.session,
    );
    expect(twice.ok === false && twice.error.code).toBe("already_decided");
  });
});

// ---- legal_hold.release ------------------------------------------------------------------------------------

describe("legal_hold.release: two people, a terminal report, a controlled reason, an external review (D28, D28.1)", () => {
  it("A opens with the opaque reference of a review, B completes: the hold is released once, the record is used once, the contact keeps its own clock", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const { communityId, reportId } = await t.terminalGrave("illegal", {
      contact: "queixa@example.test",
    });
    const rv = await t.review(reportId);
    expect(rv.ref).toMatch(/^LR-[0-9A-F]{20}$/);
    // the contact is kept under hold: the purge routine cannot take it
    expect(
      (await owner().query("SELECT purge_reporter_contacts('0 seconds') AS n")).rows[0]!.n,
    ).toBe(0);
    const request = await t.openOk(
      a,
      "legal_hold.release",
      reportId,
      "legal_review_completed",
      rv.ref,
    );
    const record = (
      await rows(owner(), "SELECT * FROM legal_review_records WHERE id = $1", [rv.id])
    )[0]!;
    expect(Number(record.bound_request_id)).toBe(request);
    expect(record.used_authorization_id).toBeNull();
    expect((await t.reportRow(reportId)).legal_hold).toBe(true); // opening decides nothing
    const before = await t.totals();
    expect((await rows(admin(), RELEASE_SQL, [b.hash, request]))[0]!.out_status).toBe("completed");
    const after = await t.totals();
    expect(after.e).toBe(before.e + 1);
    const row = await t.reportRow(reportId);
    expect(row.legal_hold).toBe(false);
    expect(row.legal_hold_released_at).not.toBeNull();
    expect(row.status).toBe("actioned"); // nothing else changed
    expect(row.reporter_contact).toBe("queixa@example.test"); // the release does not purge
    const event = (
      await rows(
        owner(),
        "SELECT * FROM moderation_events WHERE report_id = $1 AND action = 'legal_hold_release'",
        [reportId],
      )
    )[0]!;
    expect(event.permission).toBe("legal_hold.release");
    expect(Number(event.actor_id)).toBe(b.userId);
    expect(Number(event.second_actor_id)).toBe(a.userId);
    expect(event.from_value).toBe("held");
    expect(event.to_value).toBe("released");
    expect(event.reason_code).toBe("legal_review_completed");
    expect(Number(event.community_id)).toBe(communityId);
    const used = (
      await rows(owner(), "SELECT * FROM legal_review_records WHERE id = $1", [rv.id])
    )[0]!;
    expect(used.used_authorization_id).not.toBeNull();
    expect(Number(used.used_authorization_id)).toBe(Number(event.authorization_id));
    // no sensitive datum reached the event
    expect(JSON.stringify(event)).not.toContain("queixa");
    expect(JSON.stringify(event)).not.toContain(rv.ref);
    expect(await verifyChain(owner())).toEqual([]);
    // D28.1: the clock of the contact is max(resolved_at, legal_hold_released_at); no period is defined here
    expect((await owner().query("SELECT purge_reporter_contacts('1 hour') AS n")).rows[0]!.n).toBe(
      0,
    );
    expect((await t.reportRow(reportId)).reporter_contact).not.toBeNull();
    expect(
      (await owner().query("SELECT purge_reporter_contacts('0 seconds') AS n")).rows[0]!.n,
    ).toBe(1);
    expect((await t.reportRow(reportId)).reporter_contact).toBeNull();
    // a second release of the same report, and a second use of the record, are impossible
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "legal_review_completed", rv.ref),
    ).toBe("MG025");
    expect(await t.call(RELEASE_SQL, b.hash, request)).toBe("MG020");
  });

  it("the review is mandatory and checked on opening: absent, of another report, preserve_required, expired, already bound", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const { reportId } = await t.terminalGrave("minors");
    const other = await t.terminalGrave("illegal");
    const otherReview = await t.review(other.reportId);
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "legal_review_completed", null),
    ).toBe("42501");
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "legal_review_completed", "texto livre"),
    ).toBe("42501");
    expect(
      await t.openCode(
        a,
        "legal_hold.release",
        reportId,
        "legal_review_completed",
        "LR-FFFFFFFFFFFFFFFFFFFF",
      ),
    ).toBe("MG028");
    expect(
      await t.openCode(
        a,
        "legal_hold.release",
        reportId,
        "legal_review_completed",
        otherReview.ref,
      ),
    ).toBe("MG028");
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "no_such_reason", otherReview.ref),
    ).toBe("42501");
    const preserve = await t.review(reportId, { outcome: "preserve_required" });
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "legal_review_completed", preserve.ref),
    ).toBe("MG028");
    // a later preserve_required invalidates an earlier release_approved
    const approved = await t.review(reportId);
    expect(
      await t.openCode(a, "legal_hold.release", reportId, "order_expired", approved.ref),
    ).toBeNull();
    expect(
      await t.openCode(
        a,
        "legal_hold.release",
        other.reportId,
        "legal_review_completed",
        otherReview.ref,
      ),
    ).toBeNull();
    // the record is single use: it cannot back a second request
    expect(
      await t.openCode(
        a,
        "legal_hold.release",
        other.reportId,
        "legal_review_completed",
        otherReview.ref,
      ),
    ).toBe("MG026");
    // a report still open (not terminal) cannot be released
    const open = await t.report(await t.community(), { reason: "illegal" });
    const openReview = await t.review(open);
    expect(await t.openCode(a, "legal_hold.release", open, "misclassified", openReview.ref)).toBe(
      "MG025",
    );
    // a general report has no hold to release
    const spam = await t.report(await t.community(), { reason: "spam" });
    expect(await t.openCode(a, "legal_hold.release", spam, "misclassified", openReview.ref)).toBe(
      "MG025",
    );
  });

  it("an expired record is refused at opening and at completion; a cancelled or invalidated request burns the record", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    // expiry before opening: a record whose validity ends in one second
    const first = await t.terminalGrave("illegal");
    const op1 = await t.people.makeOperator();
    const op2 = await t.people.makeOperator();
    const short = (
      await rows(
        owner(),
        `INSERT INTO legal_review_records (report_id, outcome, document_digest, custody_slot, valid_until, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
         VALUES ($1, 'release_approved', sha256('x'::bytea), 'counsel_vault', clock_timestamp() + interval '1500 milliseconds', $2, $3, $4, $5) RETURNING ref`,
        [first.reportId, op1.id, op2.id, Buffer.from(op1.token), Buffer.from(op2.token)],
      )
    )[0]!.ref as string;
    const request = await t.openOk(a, "legal_hold.release", first.reportId, "order_expired", short);
    await new Promise((resolve) => setTimeout(resolve, 1700));
    const before = await t.totals();
    expect(await t.call(RELEASE_SQL, b.hash, request)).toBe("MG028");
    expect(await t.totals()).toEqual(before);
    expect((await t.reportRow(first.reportId)).legal_hold).toBe(true);
    expect(await t.openCode(a, "legal_hold.release", first.reportId, "order_expired", short)).toBe(
      "MG028",
    );
    // cancelled: the record stays bound to the dead request and cannot be reused (it burns)
    const second = await t.terminalGrave("minors");
    const rv = await t.review(second.reportId);
    const r2 = await t.openOk(
      a,
      "legal_hold.release",
      second.reportId,
      "legal_review_completed",
      rv.ref,
    );
    await rows(admin(), CANCEL_SQL, [a.hash, r2]);
    expect(
      await t.openCode(b, "legal_hold.release", second.reportId, "legal_review_completed", rv.ref),
    ).toBe("MG028");
    // a fresh review works
    const fresh = await t.review(second.reportId);
    const r3 = await t.openOk(
      b,
      "legal_hold.release",
      second.reportId,
      "legal_review_completed",
      fresh.ref,
    );
    await rows(admin(), RELEASE_SQL, [a.hash, r3]);
    expect((await t.reportRow(second.reportId)).legal_hold).toBe(false);
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("preservation orders (report or community) block the release at opening and at completion, until lifted by a countersigned review", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    // an order in force before opening, by report and by community
    for (const scope of ["report", "community"] as const) {
      const x = await t.terminalGrave("illegal");
      const rv = await t.review(x.reportId);
      const ord = await t.order(scope, scope === "report" ? x.reportId : x.communityId);
      expect(
        await t.openCode(a, "legal_hold.release", x.reportId, "legal_review_completed", rv.ref),
        scope,
      ).toBe("MG029");
      // lifting needs a release_approved record of the same report or community
      const wrong = await t.terminalGrave("illegal");
      const wrongReview = await t.review(wrong.reportId);
      expect(
        await code(
          owner(),
          "UPDATE legal_preservation_orders SET lifted_at = now(), lifted_review_id = $2 WHERE id = $1",
          [ord.id, wrongReview.id],
        ),
      ).toBe("23514");
      await owner().query(
        "UPDATE legal_preservation_orders SET lifted_at = now(), lifted_review_id = $2 WHERE id = $1",
        [ord.id, rv.id],
      );
      expect(
        await t.openCode(a, "legal_hold.release", x.reportId, "legal_review_completed", rv.ref),
        scope,
      ).toBeNull();
    }
    // an order registered AFTER the opening makes the request unusable (MG029), with no write
    for (const scope of ["report", "community"] as const) {
      const x = await t.terminalGrave("minors");
      const rv = await t.review(x.reportId);
      const request = await t.openOk(
        a,
        "legal_hold.release",
        x.reportId,
        "legal_review_completed",
        rv.ref,
      );
      await t.order(scope, scope === "report" ? x.reportId : x.communityId);
      const before = await t.totals();
      expect(await t.call(RELEASE_SQL, b.hash, request), scope).toBe("MG029");
      expect(await t.totals(), scope).toEqual(before);
      expect((await t.reportRow(x.reportId)).legal_hold, scope).toBe(true);
      expect(
        await t.openCode(b, "legal_hold.release", x.reportId, "legal_review_completed", rv.ref),
        scope,
      ).toBe("MG028");
    }
    // a later preserve_required invalidates the request too (MG028)
    const y = await t.terminalGrave("illegal");
    const rv = await t.review(y.reportId);
    const request = await t.openOk(
      a,
      "legal_hold.release",
      y.reportId,
      "legal_review_completed",
      rv.ref,
    );
    await t.review(y.reportId, { outcome: "preserve_required" });
    expect(await t.call(RELEASE_SQL, b.hash, request)).toBe("MG028");
    expect((await t.reportRow(y.reportId)).legal_hold).toBe(true);
    // another report of the same community is unaffected by an order on a different report
    const z = await t.terminalGrave("illegal");
    await t.order("report", y.reportId);
    const rz = await t.review(z.reportId);
    expect(
      await t.openCode(a, "legal_hold.release", z.reportId, "legal_review_completed", rz.ref),
    ).toBeNull();
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the second line: a function that skips the protocol is stopped by the deferred trigger of reports at COMMIT", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const x = await t.terminalGrave("illegal");
    const rv = await t.review(x.reportId);
    const request = await t.openOk(
      a,
      "legal_hold.release",
      x.reportId,
      "legal_review_completed",
      rv.ref,
    );
    await t.order("community", x.communityId);
    const before = await t.totals();
    expect(
      await codeAndConstraint(admin(), "SELECT t_release_skip($1, $2)", [b.hash, request]),
    ).toBe("23514:reports_release_preservation_final");
    expect(await t.totals()).toEqual(before);
    expect((await t.reportRow(x.reportId)).legal_hold).toBe(true);
    // and with nothing in force the very same function succeeds: the trigger only guards the obligation
    const y = await t.terminalGrave("illegal");
    const ry = await t.review(y.reportId);
    const r2 = await t.openOk(
      a,
      "legal_hold.release",
      y.reportId,
      "legal_review_completed",
      ry.ref,
    );
    expect(await code(admin(), "SELECT t_release_skip($1, $2)", [b.hash, r2])).toBeNull();
    expect((await t.reportRow(y.reportId)).legal_hold).toBe(false);
  });

  it("the guard of reports: only the definer, with an open authorization, changing nothing else; never held again", async (context) => {
    if (!t.enabled) return context.skip();
    const x = await t.terminalGrave("illegal", { contact: "queixa@example.test" });
    const open = await t.report(await t.community(), { reason: "illegal" });
    const constraintOf = (sql: string, pool = owner()) => codeAndConstraint(pool, sql);
    // everybody else, including the owner and a superuser: blocked
    expect(
      await constraintOf(`UPDATE reports SET legal_hold = false WHERE id = ${x.reportId}`),
    ).toBe("23514:reports_legal_hold_release_blocked");
    expect(await constraintOf(`UPDATE reports SET legal_hold = false WHERE id = ${open}`)).toBe(
      "23514:reports_legal_hold_release_blocked",
    );
    expect(
      await code(admin(), "SELECT t_definer_sql($1)", [
        `UPDATE reports SET legal_hold = false WHERE id = ${x.reportId}`,
      ]),
    ).toBe("23514");
    expect(
      await code(admin(), `UPDATE reports SET legal_hold = false WHERE id = ${x.reportId}`),
    ).toBe("42501");
    // the release mark alone, the reason of a serious report, and a new hold on a decided report
    expect(
      await constraintOf(
        `UPDATE reports SET legal_hold_released_at = now() WHERE id = ${x.reportId}`,
      ),
    ).toMatch(/^23514:/);
    expect(
      await constraintOf(`UPDATE reports SET reason = 'spam' WHERE id = ${x.reportId}`),
    ).toMatch(/^23514:/);
    expect(await constraintOf(`UPDATE reports SET reason = 'spam' WHERE id = ${open}`)).toBe(
      "23514:reports_grave_reason_immutable",
    );
    // after a real release: the hold never comes back, the mark never changes
    const a = await t.trust();
    const b = await t.trust();
    const rv = await t.review(x.reportId);
    const request = await t.openOk(
      a,
      "legal_hold.release",
      x.reportId,
      "retention_period_ended",
      rv.ref,
    );
    await rows(admin(), RELEASE_SQL, [b.hash, request]);
    expect(
      await constraintOf(`UPDATE reports SET legal_hold = true WHERE id = ${x.reportId}`),
    ).toBe("23514:reports_legal_hold_release_blocked");
    expect(
      await constraintOf(
        `UPDATE reports SET legal_hold_released_at = NULL WHERE id = ${x.reportId}`,
      ),
    ).toMatch(/^23514:/);
    expect(
      await constraintOf(
        `UPDATE reports SET legal_hold_released_at = now() WHERE id = ${x.reportId}`,
      ),
    ).toMatch(/^23514:/);
    // the constraints of consistency (a): a released report cannot also be held
    expect(
      await code(
        owner(),
        `UPDATE reports SET legal_hold = false, legal_hold_released_at = NULL WHERE id = ${open}`,
      ),
    ).toBe("23514");
    expect(await t.reportRow(x.reportId)).toMatchObject({ legal_hold: false });
    // a serious report that is neither held nor released cannot exist
    const c = await t.community();
    const born = await rows(
      owner(),
      `INSERT INTO reports (community_id, reason, legal_hold) VALUES (${c}, 'minors', false) RETURNING legal_hold`,
    );
    expect(born[0]!.legal_hold).toBe(true); // intake forces the hold for a serious reason
    expect(await constraintOf(`UPDATE reports SET legal_hold = false WHERE id = ${open}`)).toBe(
      "23514:reports_legal_hold_release_blocked",
    );
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("the records of the legal review: operator-only, immutable, single use, with no document and no free text", async (context) => {
    if (!t.enabled) return context.skip();
    const x = await t.terminalGrave("illegal");
    const rv = await t.review(x.reportId);
    const ord = await t.order("report", x.reportId);
    const constraintOf = (sql: string, params: unknown[] = []) =>
      codeAndConstraint(owner(), sql, params);
    // no login role touches them
    for (const pool of [admin(), t.w.pub.pool]) {
      for (const table of ["legal_review_records", "legal_preservation_orders"]) {
        expect(await code(pool, `SELECT 1 FROM ${table}`), table).toBe("42501");
        expect(await code(pool, `DELETE FROM ${table}`), table).toBe("42501");
      }
    }
    // immutable for every role, superuser included
    expect(
      await constraintOf(
        "UPDATE legal_review_records SET valid_until = valid_until + interval '1 day'",
      ),
    ).toBe("23514:legal_review_records_immutable");
    expect(
      await constraintOf("UPDATE legal_review_records SET outcome = 'preserve_required'"),
    ).toBe("23514:legal_review_records_immutable");
    expect(
      await constraintOf("UPDATE legal_review_records SET document_digest = sha256('y'::bytea)"),
    ).toBe("23514:legal_review_records_immutable");
    expect(await constraintOf("DELETE FROM legal_review_records")).toBe(
      "23514:legal_review_records_immutable",
    );
    expect(await code(owner(), "TRUNCATE legal_review_records CASCADE")).toBe("23514");
    expect(await constraintOf("DELETE FROM legal_preservation_orders")).toBe(
      "23514:legal_preservation_orders_immutable",
    );
    expect(await code(owner(), "TRUNCATE legal_preservation_orders CASCADE")).toBe("23514");
    expect(await constraintOf("UPDATE legal_preservation_orders SET scope = 'community'")).toBe(
      "23514:legal_preservation_orders_immutable",
    );
    // binding and use only through their own request; never cleared nor changed
    const a = await t.trust();
    const request = await t
      .openOk(a, "legal_hold.release", x.reportId, "legal_review_completed", rv.ref)
      .catch((error) => (error as { code?: string }).code);
    expect(request).toBe("MG029"); // the order in force blocks the opening
    await owner().query(
      "UPDATE legal_preservation_orders SET lifted_at = now(), lifted_review_id = $2 WHERE id = $1",
      [ord.id, rv.id],
    );
    expect(
      await constraintOf("UPDATE legal_preservation_orders SET lifted_at = now() WHERE id = $1", [
        ord.id,
      ]),
    ).toBe("23514:legal_preservation_orders_immutable");
    const open = await t.openOk(
      a,
      "legal_hold.release",
      x.reportId,
      "legal_review_completed",
      rv.ref,
    );
    expect(
      await constraintOf("UPDATE legal_review_records SET bound_request_id = NULL WHERE id = $1", [
        rv.id,
      ]),
    ).toBe("23514:legal_review_records_immutable");
    const other = await t.terminalGrave("minors");
    const otherReview = await t.review(other.reportId);
    expect(
      await constraintOf("UPDATE legal_review_records SET bound_request_id = $2 WHERE id = $1", [
        otherReview.id,
        open,
      ]),
    ).toBe("23514:legal_review_records_immutable");
    expect(
      await constraintOf(
        "UPDATE legal_review_records SET used_authorization_id = 1 WHERE id = $1",
        [rv.id],
      ),
    ).toBe("23514:legal_review_records_immutable");
    // the registration needs two DIFFERENT, authenticated responsible people
    const op = await t.people.makeOperator();
    const op2 = await t.people.makeOperator();
    const base = `INSERT INTO legal_review_records (report_id, outcome, document_digest, custody_slot, valid_until, registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof) VALUES ($1, 'release_approved', sha256('z'::bytea), 'counsel_vault', now() + interval '1 day', $2, $3, $4, $5)`;
    expect(
      await constraintOf(base, [
        x.reportId,
        op.id,
        op.id,
        Buffer.from(op.token),
        Buffer.from(op.token),
      ]),
    ).toBe("23514:legal_review_records_two_operators");
    expect(
      await constraintOf(base, [
        x.reportId,
        op.id,
        op2.id,
        Buffer.from(op.token),
        Buffer.from("wrong"),
      ]),
    ).toBe("23514:legal_records_operators");
    expect(await constraintOf(base, [x.reportId, op.id, op2.id, null, null])).toBe(
      "23514:legal_records_operators",
    );
    expect(
      await constraintOf(base.replace("now() + interval '1 day'", "now() + interval '31 days'"), [
        x.reportId,
        op.id,
        op2.id,
        Buffer.from(op.token),
        Buffer.from(op2.token),
      ]),
    ).toBe("23514:legal_review_records_validity");
    expect(
      await constraintOf(base.replace("'counsel_vault'", "'my garage'"), [
        x.reportId,
        op.id,
        op2.id,
        Buffer.from(op.token),
        Buffer.from(op2.token),
      ]),
    ).toBe("23514:legal_review_records_custody_valid");
    expect(
      await constraintOf(base.replace("sha256('z'::bytea)", "'\\x00'::bytea"), [
        x.reportId,
        op.id,
        op2.id,
        Buffer.from(op.token),
        Buffer.from(op2.token),
      ]),
    ).toBe("23514:legal_review_records_digest_length");
    await expect(
      import("../../src/auth/legal-operator.ts").then((m) =>
        m.registerLegalReview(
          owner(),
          {
            reportId: x.reportId,
            outcome: "release_approved",
            documentDigest: Buffer.alloc(5),
            custodySlot: "counsel_vault",
          },
          op,
          op2,
        ),
      ),
    ).rejects.toThrow();
    // no table keeps a proof, a name or free text: only the digest, the opaque ref and the slot
    const columns = await rows(
      owner(),
      "SELECT column_name FROM information_schema.columns WHERE table_name IN ('legal_review_records', 'legal_preservation_orders') AND data_type = 'text' ORDER BY 1",
    );
    expect(columns.map((r) => r.column_name).sort()).toEqual([
      "custody_slot",
      "custody_slot",
      "outcome",
      "ref",
      "ref",
      "scope",
    ]);
    expect(
      (
        await rows(
          owner(),
          "SELECT count(*)::int AS n FROM legal_review_records WHERE registrar_proof IS NOT NULL OR countersigner_proof IS NOT NULL",
        )
      )[0]!.n,
    ).toBe(0);
    // the service layer of the release
    const b = await t.trust();
    const done = await releaseLegalHoldAs(admin(), open, b.session);
    expect(done.ok && done.value.status).toBe("completed");
    const dismissed = await dismissGraveReportAs(admin(), open, b.session);
    expect(dismissed.ok === false && dismissed.error.code).toBe("approval_not_found");
  });
});

// ---- the chain, privacy and the order of the links ---------------------------------------------------------------

describe("the chain and the audit of the two-person events", () => {
  it("a two-person event is v3 and covers its second actor: a forged second actor breaks the hash; the verifier checks the request", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const c = await t.community();
    const request = await t.openOk(a, "age.confirm", c);
    await rows(admin(), CONFIRM_SQL, [b.hash, request]);
    const page = await readEventPage(owner(), "0");
    const entry = page.find(
      (e) => e.event.action === "confirm_age_rating" && e.event.communityId === String(c),
    )!;
    expect(entry.event.chainVersion).toBe(3);
    expect(entry.event.secondActorId).toBe(String(a.userId));
    expect(computeRowHash(entry.prevHash, entry.event).equals(entry.rowHash)).toBe(true);
    const forged = { ...entry.event, secondActorId: String(b.userId) };
    expect(computeRowHash(entry.prevHash, forged).equals(entry.rowHash)).toBe(false);
    expect(canonicalEvent(forged).equals(canonicalEvent(entry.event))).toBe(false);
    expect(await verifyChain(owner())).toEqual([]);
    // the verifier also catches a completed request that does not match its event
    await owner().query(
      "ALTER TABLE moderation_approval_requests DISABLE TRIGGER moderation_approval_requests_guard",
    );
    try {
      await owner().query(
        "UPDATE moderation_approval_requests SET target_id = target_id + 1 WHERE id = $1",
        [request],
      );
      expect((await verifyChain(owner())).some((p) => p.includes("two-person event"))).toBe(true);
    } finally {
      await owner().query(
        "UPDATE moderation_approval_requests SET target_id = target_id - 1 WHERE id = $1",
        [request],
      );
      await owner().query(
        "ALTER TABLE moderation_approval_requests ENABLE TRIGGER moderation_approval_requests_guard",
      );
    }
    expect(await verifyChain(owner())).toEqual([]);
  });

  it("canaries: no output, event, auth_events row or error message carries a contact, free text or a review reference", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const b = await t.trust();
    const canary = "CANARIO-PRIVADO-9f3a";
    const x = await t.terminalGrave("illegal", { contact: `${canary}@example.test` });
    await owner().query("SELECT 1");
    const rv = await t.review(x.reportId);
    const request = await t.openOk(
      a,
      "legal_hold.release",
      x.reportId,
      "legal_review_completed",
      rv.ref,
    );
    const outputs: string[] = [];
    outputs.push(JSON.stringify((await getApprovalAs(admin(), request, b.session)) as object));
    outputs.push(JSON.stringify((await listApprovalsAs(admin(), b.session)) as object));
    await rows(admin(), RELEASE_SQL, [b.hash, request]);
    const auditor = await t.people.person("auditor", "global");
    outputs.push(
      JSON.stringify((await readAuditEvents(admin(), auditor.session, { limit: 200 })) as object),
    );
    outputs.push(JSON.stringify(await rows(owner(), "SELECT * FROM moderation_events")));
    outputs.push(
      JSON.stringify(
        await rows(owner(), "SELECT kind, detail FROM auth_events WHERE kind LIKE 'approval_%'"),
      ),
    );
    outputs.push(JSON.stringify(await rows(owner(), "SELECT * FROM moderation_approval_requests")));
    const messages: string[] = [];
    for (const attempt of [
      () => admin().query(RELEASE_SQL, [b.hash, request]),
      () =>
        admin().query(OPEN_SQL, [
          a.hash,
          "legal_hold.release",
          x.reportId,
          "legal_review_completed",
          rv.ref,
        ]),
      () => admin().query(RESOLVE_GRAVE_SQL, [a.hash, x.reportId, "actioned", "confirmed", canary]),
    ]) {
      try {
        await attempt();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    outputs.push(...messages);
    for (const output of outputs) {
      expect(output).not.toContain(canary);
      expect(output).not.toContain("queixa");
    }
    // the record of the opening and the cancellation holds ids only
    const events = await rows(
      owner(),
      "SELECT detail FROM auth_events WHERE kind = 'approval_open'",
    );
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(Object.keys(e.detail as object).sort()).toEqual(["request", "target"]);
    }
    expect(outputs.join("\n")).not.toContain(rv.ref);
  });

  it("the sequence of opening (5.6): the request is the last to be inserted, and every lock the proposal names is really held", async (context) => {
    if (!t.enabled) return context.skip();
    const a = await t.trust();
    const x = await t.terminalGrave("illegal");
    const rv = await t.review(x.reportId);
    const holder = await admin().connect();
    const probe = await owner().connect();
    try {
      await holder.query("BEGIN");
      await holder.query(OPEN_SQL, [
        a.hash,
        "legal_hold.release",
        x.reportId,
        "legal_review_completed",
        rv.ref,
      ]);
      const nowait = async (sql: string) => {
        try {
          await probe.query("BEGIN");
          await probe.query(sql);
          await probe.query("ROLLBACK");
          return "free";
        } catch (error) {
          await probe.query("ROLLBACK");
          return (error as { code?: string }).code ?? "unknown";
        }
      };
      // O3: the report and the community are held FOR SHARE (share is compatible, update is not)
      expect(await nowait(`SELECT 1 FROM reports WHERE id = ${x.reportId} FOR SHARE NOWAIT`)).toBe(
        "free",
      );
      expect(await nowait(`SELECT 1 FROM reports WHERE id = ${x.reportId} FOR UPDATE NOWAIT`)).toBe(
        "55P03",
      );
      expect(
        await nowait(`SELECT 1 FROM communities WHERE id = ${x.communityId} FOR SHARE NOWAIT`),
      ).toBe("free");
      expect(
        await nowait(`SELECT 1 FROM communities WHERE id = ${x.communityId} FOR UPDATE NOWAIT`),
      ).toBe("55P03");
      // O4: the review record is held FOR UPDATE (and, by O6, bound by this very transaction)
      expect(
        await nowait(`SELECT 1 FROM legal_review_records WHERE id = ${rv.id} FOR SHARE NOWAIT`),
      ).toBe("55P03");
      // O1: the opener's own rows are held FOR SHARE
      expect(await nowait(`SELECT 1 FROM users WHERE id = ${a.userId} FOR UPDATE NOWAIT`)).toBe(
        "55P03",
      );
      expect(await nowait(`SELECT 1 FROM users WHERE id = ${a.userId} FOR SHARE NOWAIT`)).toBe(
        "free",
      );
      expect(
        await nowait(`SELECT 1 FROM role_assignments WHERE id = ${a.assignment} FOR UPDATE NOWAIT`),
      ).toBe("55P03");
      // O5: the request exists only inside the transaction; O7: the record of the opening too
      expect(
        (
          await probe.query(
            "SELECT count(*)::int AS n FROM moderation_approval_requests WHERE target_id = $1",
            [x.reportId],
          )
        ).rows[0]!.n,
      ).toBe(0);
      // (the holder's own uncommitted request is visible only to itself, and the login cannot read the table:
      // the owner connection of the probe sees nothing, which is exactly O5/O7)
      await holder.query("ROLLBACK");
    } finally {
      holder.release();
      probe.release();
    }
    // after the rollback nothing remained and the record is free again
    expect(
      (
        await rows(owner(), "SELECT bound_request_id FROM legal_review_records WHERE id = $1", [
          rv.id,
        ])
      )[0]!.bound_request_id,
    ).toBeNull();
  });
});
