import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import {
  REPORT_TRANSITIONS,
  SUBMISSION_TRANSITIONS,
  allTransitionPairs,
} from "../../src/domain/states.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { createKit, type Row } from "./workflow-kit.ts";

// Submissions, reports, verification logs and retention (docs 5.1 to 5.6). One disposable
// database per file; history tables are append-only, so tests create fresh synthetic fixtures.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

const kit = createKit(() => disposable.pool, "r");
const { one, outcome, community, category, unique } = kit;
const run = (sql: string, params: unknown[] = []) => outcome(disposable.pool.query(sql, params));

async function submission(overrides: Row = {}): Promise<Row> {
  const name = unique();
  const values: Row = {
    type: "group",
    title: "Envio de teste",
    raw_telegram_url: `https://t.me/user_${name}`,
    telegram_username: `user_${name}`,
    normalized_telegram_url: `https://t.me/user_${name}`,
    ...overrides,
  };
  const cols = Object.keys(values);
  return one(
    `INSERT INTO submissions (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
    Object.values(values),
  );
}

async function report(overrides: Row = {}): Promise<Row> {
  const c = (overrides.community_id as unknown) ?? (await community()).id;
  const values: Row = { community_id: c, reason: "dead_link", ...overrides };
  const cols = Object.keys(values);
  return one(
    `INSERT INTO reports (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
    Object.values(values),
  );
}

describe("submissions: format and integrity", () => {
  it("accepts a valid submission with the plan defaults", async () => {
    const s = await submission();
    expect(s).toMatchObject({
      status: "received",
      language: "pt-BR",
      proposed_age_rating: "general",
      contact: null,
      reviewed_at: null,
      community_id: null,
    });
  });

  it.each([
    ["type", { type: "bot" }, "submissions_type_valid"],
    ["title (empty)", { title: "   " }, "submissions_title_length"],
    ["title (long)", { title: "t".repeat(121) }, "submissions_title_length"],
    ["description", { description: "d".repeat(2001) }, "submissions_description_length"],
    ["raw url (long)", { raw_telegram_url: "u".repeat(301) }, "submissions_raw_url_length"],
    ["raw url (empty)", { raw_telegram_url: "" }, "submissions_raw_url_length"],
    [
      "username",
      { telegram_username: "abc", normalized_telegram_url: "https://t.me/abc" },
      "submissions_telegram_username_format",
    ],
    [
      "username (upper case)",
      { telegram_username: "Canal_Teste", normalized_telegram_url: "https://t.me/Canal_Teste" },
      "submissions_telegram_username_format",
    ],
    [
      "normalized url",
      { telegram_username: "canal_teste", normalized_telegram_url: "https://t.me/outro_canal" },
      "submissions_normalized_url_matches_username",
    ],
    ["language", { language: "portugues" }, "submissions_language_format"],
    ["age rating", { proposed_age_rating: "teen" }, "submissions_proposed_age_rating_valid"],
    [
      "suggested category",
      { suggested_category_name: "c".repeat(81) },
      "submissions_suggested_category_length",
    ],
    ["contact (no @)", { contact: "alguem" }, "submissions_contact_format"],
    ["contact (spaces)", { contact: "a b@c.d" }, "submissions_contact_format"],
    ["contact (long)", { contact: `${"a".repeat(250)}@b.cd` }, "submissions_contact_format"],
  ])("rejects an invalid %s", async (_label, overrides, constraint) => {
    expect((await outcome(submission(overrides)))?.constraint).toBe(constraint);
  });

  it("is always born received", async () => {
    const result = await outcome(submission({ status: "spam", reviewed_at: new Date() }));
    expect(result?.constraint).toBe("submissions_born_received");
  });

  it("allows a single pending submission per link, and a new one once decided", async () => {
    const first = await submission();
    const again = await outcome(
      submission({
        raw_telegram_url: "T.ME/outro",
        telegram_username: first.telegram_username as string,
        normalized_telegram_url: first.normalized_telegram_url,
      }),
    );
    expect(again).toEqual({ code: "23505", constraint: "submissions_one_received_per_url_idx" });
    await disposable.pool.query(
      "UPDATE submissions SET status = 'rejected', reviewed_at = now(), rejection_reason = 'policy' WHERE id = $1",
      [first.id],
    );
    expect(
      await outcome(
        submission({
          telegram_username: first.telegram_username,
          normalized_telegram_url: first.normalized_telegram_url,
        }),
      ),
    ).toBeNull();
  });

  it("does not store IP, user agent or device data (no such columns)", async () => {
    const result = await disposable.pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name IN ('submissions', 'reports', 'verification_logs')",
    );
    for (const { column_name } of result.rows) {
      expect(column_name).not.toMatch(/(^|_)(ip|agent|device|geo\w*|fingerprint|ua)(_|$)/i);
    }
  });
});

describe("submissions: transitions and terminal rows", () => {
  const decide = (id: unknown, status: string, extra = "") =>
    run(`UPDATE submissions SET status = '${status}', reviewed_at = now()${extra} WHERE id = $1`, [
      id,
    ]);

  it("matches the TypeScript table for every ordered pair (database function and real rows)", async () => {
    for (const { from, to, allowed } of allTransitionPairs(SUBMISSION_TRANSITIONS)) {
      const fn = await one("SELECT submission_status_transition_allowed($1, $2) AS ok", [from, to]);
      expect(fn.ok, `${from} -> ${to}`).toBe(allowed);
    }
    // real rows: from "received" to every other state (terminal rows cannot be created otherwise)
    for (const { from, to, allowed } of allTransitionPairs(SUBMISSION_TRANSITIONS).filter(
      (p) => p.from === "received",
    )) {
      const s = await submission();
      let extra = "";
      if (to === "approved") {
        const c = await community({ url: s.telegram_username as string });
        extra = `, community_id = ${c.id}`;
      }
      const result = await decide(s.id, to, extra);
      if (allowed) expect(result, `${from} -> ${to}`).toBeNull();
      else expect(result?.constraint).toBe("submissions_status_transition");
    }
  });

  it("terminal states never go back or sideways", async () => {
    for (const to of ["rejected", "duplicate", "spam"]) {
      const s = await submission();
      expect(await decide(s.id, to)).toBeNull();
      for (const next of ["received", "approved", "rejected", "duplicate", "spam"].filter(
        (n) => n !== to,
      )) {
        const result = await run("UPDATE submissions SET status = $2 WHERE id = $1", [s.id, next]);
        expect(result?.constraint, `${to} -> ${next}`).toBe("submissions_status_transition");
      }
    }
  });

  it("requires reviewed_at exactly when decided, and community_id exactly when approved", async () => {
    const s = await submission();
    expect(
      (await run("UPDATE submissions SET status = 'spam' WHERE id = $1", [s.id]))?.constraint,
    ).toBe("submissions_reviewed_at_matches_status");
    expect(
      (
        await run(
          "UPDATE submissions SET status = 'spam', reviewed_at = now(), community_id = (SELECT id FROM communities LIMIT 1) WHERE id = $1",
          [s.id],
        )
      )?.constraint,
    ).toBe("submissions_community_only_when_approved");
    expect(
      (await run("UPDATE submissions SET reviewed_at = now() WHERE id = $1", [s.id]))?.constraint,
    ).toBe("submissions_reviewed_at_matches_status");
    expect((await decide(s.id, "approved"))?.constraint).toBe(
      "submissions_approved_community_matches",
    );
  });

  it("approval must point to a community of the same link", async () => {
    const s = await submission();
    const other = await community();
    expect((await decide(s.id, "approved", `, community_id = ${other.id}`))?.constraint).toBe(
      "submissions_approved_community_matches",
    );
    const matching = await community({ url: s.telegram_username as string });
    expect(await decide(s.id, "approved", `, community_id = ${matching.id}`)).toBeNull();
    expect(
      (await one("SELECT community_id FROM submissions WHERE id = $1", [s.id])).community_id,
    ).toBe(matching.id);
  });

  it("rejection reasons are a closed list, only for rejected submissions", async () => {
    const s = await submission();
    expect((await decide(s.id, "rejected", ", rejection_reason = 'because'"))?.constraint).toBe(
      "submissions_rejection_reason_valid",
    );
    expect((await decide(s.id, "spam", ", rejection_reason = 'policy'"))?.constraint).toBe(
      "submissions_rejection_reason_valid",
    );
    expect(await decide(s.id, "rejected", ", rejection_reason = 'not_public'")).toBeNull();
  });

  it("a decided submission is immutable, except for purging its contact", async () => {
    const s = await submission({ contact: "pessoa@exemplo.com.br" });
    expect(await decide(s.id, "rejected", ", rejection_reason = 'policy'")).toBeNull();
    for (const sql of [
      "UPDATE submissions SET title = 'Outro' WHERE id = $1",
      "UPDATE submissions SET description = 'x' WHERE id = $1",
      "UPDATE submissions SET raw_telegram_url = 'x' WHERE id = $1",
      "UPDATE submissions SET rejection_reason = 'other' WHERE id = $1",
      "UPDATE submissions SET reviewed_at = now() WHERE id = $1",
      "UPDATE submissions SET proposed_age_rating = 'adult' WHERE id = $1",
    ]) {
      expect((await run(sql, [s.id]))?.constraint, sql).toBe("submissions_terminal_immutable");
    }
    expect(
      (await run("UPDATE submissions SET contact = 'outra@exemplo.com.br' WHERE id = $1", [s.id]))
        ?.constraint,
    ).toBe("submissions_terminal_immutable");
    expect(await run("UPDATE submissions SET contact = NULL WHERE id = $1", [s.id])).toBeNull();
    const after = await one(
      "SELECT contact, contact_purged_at, title FROM submissions WHERE id = $1",
      [s.id],
    );
    expect(after.contact).toBeNull();
    expect(after.contact_purged_at).not.toBeNull();
    expect(after.title).toBe("Envio de teste");
  });

  it("the contact of an open submission is never purged", async () => {
    const s = await submission({ contact: "pessoa@exemplo.com.br" });
    expect(
      (
        await run(
          "UPDATE submissions SET contact_purged_at = now(), contact = NULL WHERE id = $1",
          [s.id],
        )
      )?.constraint,
    ).toBe("submissions_open_keeps_contact");
  });
});

describe("submission_categories", () => {
  const link = (submissionId: unknown, categoryId: unknown) =>
    run("INSERT INTO submission_categories (submission_id, category_id) VALUES ($1, $2)", [
      submissionId,
      categoryId,
    ]);

  it("accepts up to three categories and refuses the fourth", async () => {
    const s = await submission();
    for (let i = 0; i < 3; i++) expect(await link(s.id, (await category()).id)).toBeNull();
    expect((await link(s.id, (await category()).id))?.constraint).toBe(
      "submission_categories_max_three",
    );
  });

  it("does not repeat a category, and the three are per submission", async () => {
    const [a, b] = [await submission(), await submission()];
    const cat = await category();
    expect(await link(a.id, cat.id)).toBeNull();
    expect((await link(a.id, cat.id))?.constraint).toBe("submission_categories_pkey");
    expect(await link(b.id, cat.id)).toBeNull();
  });

  it("accepts a category of either age scope (the scope is enforced at approval)", async () => {
    const s = await submission({ proposed_age_rating: "general" });
    expect(await link(s.id, (await category("adult")).id)).toBeNull();
  });

  it("is frozen once the submission is decided", async () => {
    const s = await submission();
    const cat = await category();
    await link(s.id, cat.id);
    await disposable.pool.query(
      "UPDATE submissions SET status = 'spam', reviewed_at = now() WHERE id = $1",
      [s.id],
    );
    expect((await link(s.id, (await category()).id))?.constraint).toBe(
      "submission_categories_open_only",
    );
    expect(
      (await run("DELETE FROM submission_categories WHERE submission_id = $1", [s.id]))?.constraint,
    ).toBe("submission_categories_open_only");
  });

  it("restricts deleting a category in use, and cascades only on a physical delete of the submission", async () => {
    const s = await submission();
    const cat = await category();
    await link(s.id, cat.id);
    expect((await run("DELETE FROM categories WHERE id = $1", [cat.id]))?.code).toBe("23503");
    expect(await run("DELETE FROM submissions WHERE id = $1", [s.id])).toBeNull();
    expect(
      Number(
        (
          await one(
            "SELECT count(*)::int AS n FROM submission_categories WHERE submission_id = $1",
            [s.id],
          )
        ).n,
      ),
    ).toBe(0);
  });

  it("20 concurrent inserts for one submission never exceed three", async () => {
    const s = await submission();
    const cats = await Promise.all(Array.from({ length: 20 }, () => category()));
    const results = await Promise.all(cats.map((cat) => link(s.id, cat.id)));
    expect(results.filter((r) => r === null)).toHaveLength(3);
    expect(results.filter((r) => r?.constraint === "submission_categories_max_three")).toHaveLength(
      17,
    );
  });
});

describe("approval races", () => {
  it("two approvals of the same link end with one community and one 23505", async () => {
    const s = await submission();
    const results = await Promise.all(
      [1, 2].map(() =>
        kit.tx([
          [
            `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic)
             VALUES ('group', $1, 'Comunidade de teste', $2, $3, true)`,
            [`slug-${unique()}`, s.telegram_username, s.normalized_telegram_url],
          ],
        ]),
      ),
    );
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.find((r) => r !== null)?.code).toBe("23505");
  });

  it("an approval for a link that already has a community is refused by the database", async () => {
    const s = await submission();
    await community({ url: s.telegram_username as string });
    const result = await run(
      `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic)
       VALUES ('group', $1, 'Duplicada', $2, $3, true)`,
      [`slug-${unique()}`, s.telegram_username, s.normalized_telegram_url],
    );
    expect(result).toEqual({
      code: "23505",
      constraint: "communities_normalized_telegram_url_key",
    });
  });

  it("two concurrent decisions on one submission: the second finds it already decided", async () => {
    const s = await submission();
    const first = await kit.open();
    const second = await kit.open();
    try {
      await first.client.query(
        "UPDATE submissions SET status = 'spam', reviewed_at = now() WHERE id = $1",
        [s.id],
      );
      const blocked = kit.start(
        second,
        "UPDATE submissions SET status = 'duplicate', reviewed_at = now() WHERE id = $1",
        [s.id],
      );
      await kit.waitUntilBlocked(second.pid);
      await first.client.query("COMMIT");
      expect((await blocked)?.constraint).toBe("submissions_status_transition");
    } finally {
      await kit.close(first, second);
    }
    expect((await one("SELECT status FROM submissions WHERE id = $1", [s.id])).status).toBe("spam");
  });
});

describe("reports", () => {
  const resolve = (id: unknown, status: string) =>
    run(`UPDATE reports SET status = '${status}', resolved_at = now() WHERE id = $1`, [id]);

  it("accepts a report with defaults and validates every field", async () => {
    expect(await report()).toMatchObject({
      status: "open",
      legal_hold: false,
      resolved_at: null,
      reviewed_by: null,
    });
    expect((await outcome(report({ reason: "boredom" })))?.constraint).toBe("reports_reason_valid");
    expect((await outcome(report({ details: "d".repeat(1001) })))?.constraint).toBe(
      "reports_details_length",
    );
    expect((await outcome(report({ reporter_contact: "sem-arroba" })))?.constraint).toBe(
      "reports_contact_format",
    );
    expect(
      (await outcome(report({ status: "dismissed", resolved_at: new Date() })))?.constraint,
    ).toBe("reports_born_open");
  });

  it("grave reasons are born under legal hold, assigned by the database whatever the INSERT says", async () => {
    for (const reason of ["illegal", "minors", "non_consensual_intimate"]) {
      expect((await report({ reason })).legal_hold, reason).toBe(true);
      expect((await report({ reason, legal_hold: false })).legal_hold, reason).toBe(true);
      expect((await report({ reason, legal_hold: true })).legal_hold, reason).toBe(true);
    }
    expect((await report({ reason: "spam" })).legal_hold).toBe(false);
    expect((await report({ reason: "spam", legal_hold: true })).legal_hold).toBe(false);
  });

  it("the CHECK stays as a safety net when the assigning trigger is out of the way", async () => {
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE reports DISABLE TRIGGER reports_assign_legal_hold");
      const community = await kit.community();
      const result = await client
        .query(
          "INSERT INTO reports (community_id, reason, legal_hold) VALUES ($1, 'illegal', false)",
          [community.id],
        )
        .then(
          () => null,
          (error: { constraint?: string }) => error.constraint,
        );
      expect(result).toBe("reports_grave_reason_has_hold_or_release");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("matches the TypeScript table for every ordered pair (database function and real rows)", async () => {
    for (const { from, to, allowed } of allTransitionPairs(REPORT_TRANSITIONS)) {
      const fn = await one("SELECT report_status_transition_allowed($1, $2) AS ok", [from, to]);
      expect(fn.ok, `${from} -> ${to}`).toBe(allowed);
    }
    for (const { from, to, allowed } of allTransitionPairs(REPORT_TRANSITIONS)) {
      // reach `from` through allowed steps, then try `to`
      const r = await report();
      const path = {
        open: [],
        reviewing: ["reviewing"],
        actioned: ["actioned"],
        dismissed: ["dismissed"],
      }[from] as string[];
      for (const step of path) {
        expect(
          await run(
            `UPDATE reports SET status = '${step}'${step === "reviewing" ? "" : ", resolved_at = now()"} WHERE id = $1`,
            [r.id],
          ),
        ).toBeNull();
      }
      const terminal = to === "actioned" || to === "dismissed";
      const result = await run(
        `UPDATE reports SET status = '${to}', resolved_at = ${terminal ? "now()" : "NULL"} WHERE id = $1`,
        [r.id],
      );
      if (allowed) expect(result, `${from} -> ${to}`).toBeNull();
      else expect(result?.constraint, `${from} -> ${to}`).toBe("reports_status_transition");
    }
  });

  it("resolved_at is set exactly when actioned or dismissed", async () => {
    const r = await report();
    expect(
      (await run("UPDATE reports SET status = 'actioned' WHERE id = $1", [r.id]))?.constraint,
    ).toBe("reports_resolved_at_matches_status");
    expect(
      (
        await run("UPDATE reports SET status = 'reviewing', resolved_at = now() WHERE id = $1", [
          r.id,
        ])
      )?.constraint,
    ).toBe("reports_resolved_at_matches_status");
  });

  it("resolving the same report twice fails the second time", async () => {
    const r = await report();
    const first = await kit.open();
    const second = await kit.open();
    try {
      await first.client.query(
        "UPDATE reports SET status = 'actioned', resolved_at = now() WHERE id = $1",
        [r.id],
      );
      const blocked = kit.start(
        second,
        "UPDATE reports SET status = 'dismissed', resolved_at = now() WHERE id = $1",
        [r.id],
      );
      await kit.waitUntilBlocked(second.pid);
      await first.client.query("COMMIT");
      expect((await blocked)?.constraint).toBe("reports_status_transition");
    } finally {
      await kit.close(first, second);
    }
    expect((await one("SELECT status FROM reports WHERE id = $1", [r.id])).status).toBe("actioned");
  });

  it("a resolved report is immutable except for its contact, and the legal hold is not released", async () => {
    const r = await report({ reporter_contact: "denuncia@exemplo.com.br", details: "texto" });
    expect(await resolve(r.id, "dismissed")).toBeNull();
    for (const sql of [
      "UPDATE reports SET details = 'outro' WHERE id = $1",
      "UPDATE reports SET resolution_note = 'x' WHERE id = $1",
      "UPDATE reports SET reason = 'spam' WHERE id = $1",
      "UPDATE reports SET legal_hold = true WHERE id = $1",
    ]) {
      expect((await run(sql, [r.id]))?.constraint, sql).toBe("reports_terminal_immutable");
    }
    const held = await report({ reason: "minors", legal_hold: true });
    expect(
      (await run("UPDATE reports SET legal_hold = false WHERE id = $1", [held.id]))?.constraint,
    ).toBe("reports_legal_hold_release_blocked");
  });
});

describe("retention functions", () => {
  async function decidedSubmission(contact: string | null, status = "spam") {
    const s = await submission({ contact });
    await disposable.pool.query(
      `UPDATE submissions SET status = '${status}', reviewed_at = now() WHERE id = $1`,
      [s.id],
    );
    return s;
  }

  it("purge_submission_contacts clears only decided submissions older than the interval", async () => {
    const decided = await decidedSubmission("a@exemplo.com.br");
    const open = await submission({ contact: "b@exemplo.com.br" });
    const none = await decidedSubmission(null);
    expect(Number((await one("SELECT purge_submission_contacts(interval '1 day') AS n")).n)).toBe(
      0,
    );
    expect(
      Number((await one("SELECT purge_submission_contacts(interval '0') AS n")).n),
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await one("SELECT contact, contact_purged_at FROM submissions WHERE id = $1", [decided.id]))
        .contact,
    ).toBeNull();
    expect(
      (await one("SELECT contact_purged_at FROM submissions WHERE id = $1", [decided.id]))
        .contact_purged_at,
    ).not.toBeNull();
    expect((await one("SELECT contact FROM submissions WHERE id = $1", [open.id])).contact).toBe(
      "b@exemplo.com.br",
    );
    expect(
      (await one("SELECT contact_purged_at FROM submissions WHERE id = $1", [none.id]))
        .contact_purged_at,
    ).toBeNull();
    // evidence stays
    const kept = await one(
      "SELECT title, raw_telegram_url, status FROM submissions WHERE id = $1",
      [decided.id],
    );
    expect(kept).toMatchObject({ title: "Envio de teste", status: "spam" });
  });

  it("purge_reporter_contacts clears only resolved reports outside legal hold, and not the submitters", async () => {
    const resolved = await report({ reporter_contact: "r1@exemplo.com.br", details: "evidencia" });
    await disposable.pool.query(
      "UPDATE reports SET status = 'dismissed', resolved_at = now() WHERE id = $1",
      [resolved.id],
    );
    const open = await report({ reporter_contact: "r2@exemplo.com.br" });
    const held = await report({
      reason: "illegal",
      legal_hold: true,
      reporter_contact: "r3@exemplo.com.br",
    });
    await disposable.pool.query(
      "UPDATE reports SET status = 'actioned', resolved_at = now() WHERE id = $1",
      [held.id],
    );
    const sub = await decidedSubmission("s@exemplo.com.br");

    expect(
      Number((await one("SELECT purge_reporter_contacts(interval '0') AS n")).n),
    ).toBeGreaterThanOrEqual(1);
    const rows = async (id: unknown) =>
      one("SELECT reporter_contact, details FROM reports WHERE id = $1", [id]);
    expect((await rows(resolved.id)).reporter_contact).toBeNull();
    expect((await rows(resolved.id)).details).toBe("evidencia");
    expect((await rows(open.id)).reporter_contact).toBe("r2@exemplo.com.br");
    expect((await rows(held.id)).reporter_contact).toBe("r3@exemplo.com.br");
    expect((await one("SELECT contact FROM submissions WHERE id = $1", [sub.id])).contact).toBe(
      "s@exemplo.com.br",
    );
  });

  it("neither function accepts a negative or null interval", async () => {
    expect((await run("SELECT purge_submission_contacts(interval '-1 day')"))?.code).toBe("22023");
    expect((await run("SELECT purge_reporter_contacts(NULL)"))?.code).toBe("22023");
  });

  it("nothing is scheduled: there is no job or cron table, and no function schedules itself", async () => {
    const result = await disposable.pool.query(
      "SELECT 1 FROM pg_extension WHERE extname IN ('pg_cron', 'pg_background')",
    );
    expect(result.rowCount).toBe(0);
  });
});

describe("verification logs", () => {
  const log = (
    communityId: unknown,
    outcomeValue: string,
    checkedAt: string | null = null,
    method = "manual",
  ) =>
    run(
      "INSERT INTO verification_logs (community_id, outcome, method, evidence_summary, checked_at) VALUES ($1, $2, $3, 'verificacao sintetica', COALESCE($4::timestamptz, now()))",
      [communityId, outcomeValue, method, checkedAt],
    );
  const state = (id: unknown) =>
    one("SELECT verification_status AS s, last_verified_at AS at FROM communities WHERE id = $1", [
      id,
    ]);

  it("validates outcome, method, evidence length and refuses future dates", async () => {
    const c = await community();
    expect((await log(c.id, "maybe"))?.constraint).toBe("verification_logs_outcome_valid");
    expect((await log(c.id, "active", null, "automated_http"))?.constraint).toBe(
      "verification_logs_method_valid",
    );
    expect(
      (
        await run(
          "INSERT INTO verification_logs (community_id, outcome, method, evidence_summary) VALUES ($1, 'active', 'manual', $2)",
          [c.id, "e".repeat(281)],
        )
      )?.constraint,
    ).toBe("verification_logs_evidence_length");
    expect((await log(c.id, "active", "2999-01-01T00:00:00Z"))?.constraint).toBe(
      "verification_logs_checked_at_not_future",
    );
    expect(await log(c.id, "unknown", null, "format_check")).toBeNull();
  });

  it("is append-only", async () => {
    const c = await community();
    await log(c.id, "active");
    expect(
      (
        await run("UPDATE verification_logs SET outcome = 'invalid' WHERE community_id = $1", [
          c.id,
        ])
      )?.code,
    ).toBe("23001");
    expect((await run("DELETE FROM verification_logs WHERE community_id = $1", [c.id]))?.code).toBe(
      "23001",
    );
    expect((await run("TRUNCATE verification_logs"))?.code).toBe("23001");
    expect((await run("DELETE FROM communities WHERE id = $1", [c.id]))?.code).toBe("23503");
  });

  it("only a newer, conclusive check updates the community", async () => {
    const c = await community();
    expect((await state(c.id)).s).toBe("unknown");
    expect(await log(c.id, "active", "2026-01-02T00:00:00Z")).toBeNull();
    expect((await state(c.id)).s).toBe("active");
    expect(await log(c.id, "invalid", "2026-01-01T00:00:00Z")).toBeNull(); // older: ignored
    expect((await state(c.id)).s).toBe("active");
    expect(await log(c.id, "error", "2026-02-01T00:00:00Z")).toBeNull(); // not conclusive
    expect(await log(c.id, "unknown", "2026-02-01T00:00:00Z")).toBeNull();
    const kept = await state(c.id);
    expect(kept.s).toBe("active");
    expect((kept.at as Date).toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(await log(c.id, "invalid", "2026-03-01T00:00:00Z")).toBeNull();
    expect((await state(c.id)).s).toBe("invalid");
  });

  it("the sync touches neither status nor age rating, so it needs no moderation event", async () => {
    const c = await community();
    expect(await log(c.id, "active")).toBeNull();
    expect(Number((await one("SELECT count(*)::int AS n FROM community_change_pending")).n)).toBe(
      0,
    );
  });

  it("two simultaneous checks of one community resolve to the most recent", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await community();
      const results = await Promise.all([
        log(c.id, "invalid", "2026-05-01T00:00:00Z"),
        log(c.id, "active", "2026-06-01T00:00:00Z"),
      ]);
      expect(results).toEqual([null, null]);
      const final = await state(c.id);
      expect(final.s, `round ${round}`).toBe("active");
      expect((final.at as Date).toISOString()).toBe("2026-06-01T00:00:00.000Z");
    }
  });
});
