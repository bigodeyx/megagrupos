import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import {
  createReport,
  findBySlug,
  recordVerification,
  resolveReport,
  type ServiceResult,
} from "../../src/services/index.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { createKit } from "./workflow-kit.ts";

// Report, verification and slug-lookup services against a real PostgreSQL. All data is synthetic.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

const kit = createKit(() => disposable.pool, "t");
const { one, community, publishedCommunity, unique } = kit;
const pool = () => disposable.pool;

function value<T>(result: ServiceResult<T>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${result.error.code}`);
  return result.value;
}
function errorCode<T>(result: ServiceResult<T>): string {
  if (result.ok) throw new Error("unexpected success");
  return result.error.code;
}

describe("createReport", () => {
  it("stores an open report; grave reasons are born under legal hold", async () => {
    const c = await community();
    const plain = value(
      await createReport(pool(), { communityId: Number(c.id), reason: "dead_link" }),
    );
    expect(plain.legalHold).toBe(false);
    for (const reason of ["illegal", "minors", "non_consensual_intimate"]) {
      const grave = value(
        await createReport(pool(), { communityId: Number(c.id), reason, details: "texto" }),
      );
      expect(grave.legalHold).toBe(true);
      expect(await one("SELECT status, legal_hold FROM reports WHERE id = $1", [grave.id])).toEqual(
        {
          status: "open",
          legal_hold: true,
        },
      );
    }
  });

  it("validates input and unknown communities with typed errors", async () => {
    const c = await community();
    const id = Number(c.id);
    expect(errorCode(await createReport(pool(), { communityId: id, reason: "boredom" }))).toBe(
      "validation_failed",
    );
    expect(
      errorCode(
        await createReport(pool(), { communityId: id, reason: "spam", details: "d".repeat(1001) }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await createReport(pool(), { communityId: id, reason: "spam", reporterContact: "x" }),
      ),
    ).toBe("validation_failed");
    expect(errorCode(await createReport(pool(), { communityId: 999999999, reason: "spam" }))).toBe(
      "community_not_found",
    );
    expect(errorCode(await createReport(pool(), { communityId: 0, reason: "spam" }))).toBe(
      "validation_failed",
    );
  });

  it("keeps hostile text as data", async () => {
    const c = await community();
    const details = "'; DELETE FROM reports; --";
    const r = value(
      await createReport(pool(), { communityId: Number(c.id), reason: "other", details }),
    );
    expect((await one("SELECT details FROM reports WHERE id = $1", [r.id])).details).toBe(details);
  });
});

describe("resolveReport", () => {
  async function open(reason = "spam", target?: Record<string, unknown>) {
    const c = target ?? (await community());
    return value(await createReport(pool(), { communityId: Number(c.id), reason }));
  }

  it("dismisses and actions a report, with the note and the resolution time", async () => {
    const a = await open();
    const done = value(
      await resolveReport(pool(), {
        reportId: a.id,
        outcome: "dismissed",
        resolutionNote: "sem fundamento",
      }),
    );
    expect(done).toEqual({ id: a.id, status: "dismissed", communitySuspended: false });
    expect(
      await one(
        "SELECT status, resolution_note, resolved_at IS NOT NULL AS resolved FROM reports WHERE id = $1",
        [a.id],
      ),
    ).toEqual({
      status: "dismissed",
      resolution_note: "sem fundamento",
      resolved: true,
    });
    const b = await open();
    expect(value(await resolveReport(pool(), { reportId: b.id, outcome: "actioned" })).status).toBe(
      "actioned",
    );
  });

  it("a resolved report cannot be resolved again", async () => {
    const a = await open();
    value(await resolveReport(pool(), { reportId: a.id, outcome: "dismissed" }));
    expect(errorCode(await resolveReport(pool(), { reportId: a.id, outcome: "actioned" }))).toBe(
      "invalid_transition",
    );
    expect(errorCode(await resolveReport(pool(), { reportId: a.id, outcome: "dismissed" }))).toBe(
      "invalid_transition",
    );
  });

  it("answers typed errors for unknown reports and invalid input", async () => {
    expect(
      errorCode(await resolveReport(pool(), { reportId: 999999999, outcome: "dismissed" })),
    ).toBe("report_not_found");
    expect(errorCode(await resolveReport(pool(), { reportId: 1, outcome: "open" as never }))).toBe(
      "validation_failed",
    );
    expect(
      errorCode(
        await resolveReport(pool(), { reportId: 1, outcome: "dismissed", suspendCommunity: true }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await resolveReport(pool(), {
          reportId: 1,
          outcome: "actioned",
          resolutionNote: "n".repeat(501),
        }),
      ),
    ).toBe("validation_failed");
  });

  it("an actioned report can suspend a published community, atomically with its event", async () => {
    const c = await publishedCommunity();
    const r = await open("illegal", c);
    const done = value(
      await resolveReport(pool(), { reportId: r.id, outcome: "actioned", suspendCommunity: true }),
    );
    expect(done.communitySuspended).toBe(true);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "suspended",
    );
    expect(await kit.events(c.id)).toEqual([
      { action: "suspend", from_value: "published", to_value: "suspended" },
    ]);
    expect(
      (await one("SELECT reason_code FROM moderation_events WHERE community_id = $1", [c.id]))
        .reason_code,
    ).toBe("illegal_content");
    expect(await kit.pendingCount()).toBe(0);
  });

  it("suspending something that is not published undoes the whole resolution", async () => {
    const c = await community();
    const r = await open("spam", c);
    expect(
      errorCode(
        await resolveReport(pool(), {
          reportId: r.id,
          outcome: "actioned",
          suspendCommunity: true,
        }),
      ),
    ).toBe("community_not_published");
    expect(await one("SELECT status, resolved_at FROM reports WHERE id = $1", [r.id])).toEqual({
      status: "open",
      resolved_at: null,
    });
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "pending",
    );
  });

  it("closing a report without suspending leaves the community alone", async () => {
    const c = await publishedCommunity();
    const r = await open("copyright", c);
    value(await resolveReport(pool(), { reportId: r.id, outcome: "actioned" }));
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "published",
    );
    expect(await kit.events(c.id)).toEqual([]);
  });

  it("two simultaneous resolutions: exactly one wins and only one suspension happens", async () => {
    const c = await publishedCommunity();
    const r = await open("fraud", c);
    const results = await Promise.all([
      resolveReport(pool(), { reportId: r.id, outcome: "actioned", suspendCommunity: true }),
      resolveReport(pool(), { reportId: r.id, outcome: "actioned", suspendCommunity: true }),
      resolveReport(pool(), { reportId: r.id, outcome: "dismissed" }),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => !x.ok && x.error.code === "invalid_transition")).toHaveLength(2);
    expect((await kit.events(c.id)).length).toBeLessThanOrEqual(1);
    expect(await kit.pendingCount()).toBe(0);
  });

  it("two reports about one community can both suspend it only once", async () => {
    const c = await publishedCommunity();
    const [a, b] = [await open("fraud", c), await open("spam", c)];
    const results = await Promise.all([
      resolveReport(pool(), { reportId: a.id, outcome: "actioned", suspendCommunity: true }),
      resolveReport(pool(), { reportId: b.id, outcome: "actioned", suspendCommunity: true }),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => !x.ok && x.error.code === "community_not_published")).toHaveLength(
      1,
    );
    expect(await kit.events(c.id)).toHaveLength(1);
  });
});

describe("recordVerification", () => {
  const state = (id: unknown) =>
    one("SELECT verification_status AS s, last_verified_at AS at FROM communities WHERE id = $1", [
      id,
    ]);

  it("records a manual check and updates the community when it is conclusive and newest", async () => {
    const c = await community();
    const first = value(
      await recordVerification(pool(), {
        communityId: Number(c.id),
        outcome: "active",
        method: "manual",
        evidenceSummary: "conferido",
      }),
    );
    expect(first.appliedToCommunity).toBe(true);
    expect((await state(c.id)).s).toBe("active");
    const older = value(
      await recordVerification(pool(), {
        communityId: Number(c.id),
        outcome: "invalid",
        method: "manual",
        checkedAt: new Date("2020-01-01T00:00:00Z"),
      }),
    );
    expect(older.appliedToCommunity).toBe(false);
    expect((await state(c.id)).s).toBe("active");
    const inconclusive = value(
      await recordVerification(pool(), {
        communityId: Number(c.id),
        outcome: "error",
        method: "manual",
      }),
    );
    expect(inconclusive.appliedToCommunity).toBe(false);
    expect((await state(c.id)).s).toBe("active");
    expect(
      Number(
        (
          await one("SELECT count(*)::int AS n FROM verification_logs WHERE community_id = $1", [
            c.id,
          ])
        ).n,
      ),
    ).toBe(3);
  });

  it("a format check can say invalid or unknown but never active", async () => {
    const c = await community();
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "active",
          method: "format_check",
        }),
      ),
    ).toBe("format_check_cannot_confirm");
    expect(
      value(
        await recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "unknown",
          method: "format_check",
        }),
      ).appliedToCommunity,
    ).toBe(false);
    expect(
      value(
        await recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "invalid",
          method: "format_check",
        }),
      ).appliedToCommunity,
    ).toBe(true);
    expect((await state(c.id)).s).toBe("invalid");
  });

  it("answers typed errors", async () => {
    const c = await community();
    const id = Number(c.id);
    expect(
      errorCode(
        await recordVerification(pool(), { communityId: id, outcome: "maybe", method: "manual" }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: id,
          outcome: "active",
          method: "automated_http",
        }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: id,
          outcome: "active",
          method: "manual",
          evidenceSummary: "e".repeat(281),
        }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: id,
          outcome: "active",
          method: "manual",
          checkedAt: new Date("nope"),
        }),
      ),
    ).toBe("validation_failed");
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: id,
          outcome: "active",
          method: "manual",
          checkedAt: new Date("2999-01-01T00:00:00Z"),
        }),
      ),
    ).toBe("checked_at_in_future");
    expect(
      errorCode(
        await recordVerification(pool(), {
          communityId: 999999999,
          outcome: "active",
          method: "manual",
        }),
      ),
    ).toBe("community_not_found");
    expect(
      Number(
        (
          await one("SELECT count(*)::int AS n FROM verification_logs WHERE community_id = $1", [
            id,
          ])
        ).n,
      ),
    ).toBe(0);
  });

  it("simultaneous checks of one community resolve to the most recent", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await community();
      const results = await Promise.all([
        recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "invalid",
          method: "manual",
          checkedAt: new Date("2026-05-01T00:00:00Z"),
        }),
        recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "active",
          method: "manual",
          checkedAt: new Date("2026-06-01T00:00:00Z"),
        }),
        recordVerification(pool(), {
          communityId: Number(c.id),
          outcome: "invalid",
          method: "manual",
          checkedAt: new Date("2026-04-01T00:00:00Z"),
        }),
      ]);
      results.forEach((r) => value(r));
      const final = await state(c.id);
      expect(final.s, `round ${round}`).toBe("active");
      expect((final.at as Date).toISOString()).toBe("2026-06-01T00:00:00.000Z");
    }
  });
});

describe("findBySlug", () => {
  const rename = (id: unknown, slug: string) =>
    pool().query("UPDATE communities SET slug = $2 WHERE id = $1", [id, slug]);

  it("finds a published community by its live slug, with public fields only", async () => {
    const c = await publishedCommunity();
    const found = await findBySlug(pool(), { slug: c.slug as string, scope: "general" });
    expect(found).toEqual({
      kind: "found",
      community: {
        id: Number(c.id),
        slug: c.slug,
        type: "group",
        title: "Comunidade de teste",
        description: null,
        language: "pt-BR",
        telegramUsername: c.telegram_username,
        normalizedTelegramUrl: c.normalized_telegram_url,
        ageRating: "general",
      },
    });
    expect(Object.keys((found as { community: object }).community).sort()).not.toContain("status");
  });

  it("does not reveal unpublished communities", async () => {
    for (const status of ["pending", "rejected", "suspended"]) {
      const c = await community({ status });
      expect(
        await findBySlug(pool(), { slug: c.slug as string, scope: "general" }),
        status,
      ).toEqual({ kind: "not_found" });
    }
  });

  it("an archived community is gone, also through its old slug", async () => {
    const c = await community({ status: "archived", synthetic: false });
    expect(await findBySlug(pool(), { slug: c.slug as string, scope: "general" })).toEqual({
      kind: "gone",
    });
    const old = c.slug as string;
    await rename(c.id, `novo-${unique()}`);
    expect(await findBySlug(pool(), { slug: old, scope: "general" })).toEqual({ kind: "gone" });
  });

  it("redirects a historical slug to the current live slug, never through a chain", async () => {
    const c = await publishedCommunity();
    const first = c.slug as string;
    const second = `segundo-${unique()}`;
    const third = `terceiro-${unique()}`;
    await rename(c.id, second);
    await rename(c.id, third);
    expect(await findBySlug(pool(), { slug: first, scope: "general" })).toEqual({
      kind: "redirect",
      to: third,
    });
    expect(await findBySlug(pool(), { slug: second, scope: "general" })).toEqual({
      kind: "redirect",
      to: third,
    });
    expect((await findBySlug(pool(), { slug: third, scope: "general" })).kind).toBe("found");
  });

  it("isolates scopes: an adult entity is invisible on the general route, in every state and by every slug (P1)", async () => {
    for (const status of ["pending", "archived", "rejected"]) {
      const c = await community({ rating: "adult", status, synthetic: true });
      const old = c.slug as string;
      await rename(c.id, `adulto-${unique()}`);
      const current = (await one("SELECT slug FROM communities WHERE id = $1", [c.id]))
        .slug as string;
      for (const slug of [old, current]) {
        expect(await findBySlug(pool(), { slug, scope: "general" }), `${status} ${slug}`).toEqual({
          kind: "not_found",
        });
      }
    }
    // an archived adult one is "gone" only inside its own scope
    const archived = await community({ rating: "adult", status: "archived", synthetic: true });
    expect(await findBySlug(pool(), { slug: archived.slug as string, scope: "adult" })).toEqual({
      kind: "gone",
    });
    expect(await findBySlug(pool(), { slug: archived.slug as string, scope: "general" })).toEqual({
      kind: "not_found",
    });
  });

  it("a general entity is invisible on the adult route", async () => {
    const c = await publishedCommunity();
    expect(await findBySlug(pool(), { slug: c.slug as string, scope: "adult" })).toEqual({
      kind: "not_found",
    });
    const old = c.slug as string;
    await rename(c.id, `geral-${unique()}`);
    expect(await findBySlug(pool(), { slug: old, scope: "adult" })).toEqual({ kind: "not_found" });
  });

  it("an entity reclassified while archived stops redirecting from its old general URLs", async () => {
    const c = await community({ status: "archived", synthetic: true });
    const old = c.slug as string;
    await rename(c.id, `mudou-${unique()}`);
    expect(await findBySlug(pool(), { slug: old, scope: "general" })).toEqual({ kind: "gone" });
    await kit.tx([
      ["UPDATE communities SET age_rating = 'adult' WHERE id = $1", [c.id]],
      [
        "INSERT INTO moderation_events (community_id, action, from_value, to_value) VALUES ($1, 'reclassify_age', 'general', 'adult')",
        [c.id],
      ],
    ]);
    expect(await findBySlug(pool(), { slug: old, scope: "general" })).toEqual({
      kind: "not_found",
    });
    expect(await findBySlug(pool(), { slug: old, scope: "adult" })).toEqual({ kind: "gone" });
  });

  it("unknown, malformed and hostile slugs are simply not found", async () => {
    for (const slug of [
      "nao-existe",
      "",
      "A",
      "../x",
      "a b",
      "'; DROP TABLE communities; --",
      "a".repeat(81),
      "%41",
    ]) {
      expect(await findBySlug(pool(), { slug, scope: "general" }), slug).toEqual({
        kind: "not_found",
      });
    }
    expect(await findBySlug(pool(), { slug: "valido", scope: "teen" as never })).toEqual({
      kind: "not_found",
    });
  });

  it("a slug that is also somebody's history resolves to the live owner first", async () => {
    const a = await publishedCommunity();
    const b = await publishedCommunity();
    const old = a.slug as string;
    await rename(a.id, `renomeado-${unique()}`);
    // the old slug of `a` can never be taken by `b`
    expect((await kit.outcome(rename(b.id, old)))?.constraint).toBe("communities_slug_was_used");
    expect((await findBySlug(pool(), { slug: old, scope: "general" })).kind).toBe("redirect");
  });
});

describe("recordVerification: appliedToCommunity reflects what the database really applied", () => {
  const T = new Date("2026-07-01T12:00:00.000Z");
  const at = (id: unknown) =>
    one(
      "SELECT verification_status AS s, (last_verified_at AT TIME ZONE 'UTC')::text AS at FROM communities WHERE id = $1",
      [id],
    );
  const record = (id: unknown, outcome: string, checkedAt?: Date) =>
    recordVerification(pool(), {
      communityId: Number(id),
      outcome,
      method: "manual",
      checkedAt,
    }).then(value);
  const logs = async (id: unknown) =>
    Number(
      (await one("SELECT count(*)::int AS n FROM verification_logs WHERE community_id = $1", [id]))
        .n,
    );

  it("a tie with the same outcome is logged but not applied", async () => {
    const c = await community();
    expect((await record(c.id, "active", T)).appliedToCommunity).toBe(true);
    const before = await at(c.id);
    expect((await record(c.id, "active", T)).appliedToCommunity).toBe(false);
    expect(await at(c.id)).toEqual(before);
    expect(await logs(c.id)).toBe(2);
  });

  it("a tie with a different outcome is logged but not applied, and the first one stays", async () => {
    const c = await community();
    expect((await record(c.id, "active", T)).appliedToCommunity).toBe(true);
    expect((await record(c.id, "invalid", T)).appliedToCommunity).toBe(false);
    expect((await at(c.id)).s).toBe("active");
    expect(await logs(c.id)).toBe(2);
  });

  it("a strictly newer check is applied even with the same outcome, and an older one is not", async () => {
    const c = await community();
    await record(c.id, "active", T);
    expect((await record(c.id, "active", new Date(T.getTime() + 1))).appliedToCommunity).toBe(true);
    expect((await at(c.id)).at).toContain("12:00:00.001");
    expect((await record(c.id, "active", new Date(T.getTime() - 1000))).appliedToCommunity).toBe(
      false,
    );
    expect((await record(c.id, "invalid", new Date(T.getTime() + 5))).appliedToCommunity).toBe(
      true,
    );
    expect((await at(c.id)).s).toBe("invalid");
  });

  it("inconclusive outcomes are never applied, newer or not", async () => {
    const c = await community();
    await record(c.id, "active", T);
    for (const outcome of ["unknown", "error"]) {
      expect(
        (await record(c.id, outcome, new Date(T.getTime() + 60_000))).appliedToCommunity,
        outcome,
      ).toBe(false);
    }
    expect((await at(c.id)).s).toBe("active");
  });

  it("first conclusive check on a community that never had one is applied", async () => {
    const c = await community();
    expect((await record(c.id, "error")).appliedToCommunity).toBe(false);
    expect((await record(c.id, "invalid")).appliedToCommunity).toBe(true);
  });

  it("keeps microsecond precision: a millisecond-rounded date cannot fake or hide an update", async () => {
    const c = await community();
    await pool().query(
      "UPDATE communities SET verification_status = 'active', last_verified_at = '2026-08-01 00:00:00.123456+00' WHERE id = $1",
      [c.id],
    );
    // .123 is earlier than the stored .123456: not applied (a rounded comparison would say equal)
    expect(
      (await record(c.id, "invalid", new Date("2026-08-01T00:00:00.123Z"))).appliedToCommunity,
    ).toBe(false);
    expect((await at(c.id)).s).toBe("active");
    // .124 is later: applied
    expect(
      (await record(c.id, "invalid", new Date("2026-08-01T00:00:00.124Z"))).appliedToCommunity,
    ).toBe(true);
    expect((await at(c.id)).at).toContain("00:00:00.124");
  });

  it("checks taken with the database clock are each strictly newer: every one is applied", async () => {
    const c = await community();
    for (let i = 0; i < 5; i++) {
      expect((await record(c.id, "active")).appliedToCommunity, `check ${i}`).toBe(true);
    }
  });

  it("is append-only: every attempt is logged, applied or not", async () => {
    const c = await community();
    await record(c.id, "active", T);
    await record(c.id, "active", T);
    await record(c.id, "unknown", new Date(T.getTime() + 1));
    expect(await logs(c.id)).toBe(3);
    expect(
      (
        await kit.outcome(
          pool().query("DELETE FROM verification_logs WHERE community_id = $1", [c.id]),
        )
      )?.code,
    ).toBe("23001");
  });

  it("many simultaneous checks with an IDENTICAL checkedAt: exactly one is applied", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await community();
      const outcomes = ["active", "invalid", "active", "invalid", "active", "invalid"];
      const results = await Promise.all(outcomes.map((o) => record(c.id, o, T)));
      expect(
        results.filter((r) => r.appliedToCommunity),
        `round ${round}`,
      ).toHaveLength(1);
      expect(await logs(c.id), `round ${round}`).toBe(6);
      const winner = results.findIndex((r) => r.appliedToCommunity);
      expect((await at(c.id)).s, `round ${round}`).toBe(outcomes[winner]);
    }
  });

  it("simultaneous checks with different dates: only the ones that moved the date forward say applied", async () => {
    const c = await community();
    const dates = [1, 2, 3, 4, 5, 6].map((n) => new Date(T.getTime() + n * 1000));
    const results = await Promise.all(dates.map((d) => record(c.id, "active", d)));
    const final = await at(c.id);
    expect(final.at).toContain("12:00:06");
    // the newest is always applied; every applied one was newer than what the database held then
    expect(results[5]?.appliedToCommunity).toBe(true);
    expect(results.filter((r) => r.appliedToCommunity).length).toBeGreaterThanOrEqual(1);
    expect(await logs(c.id)).toBe(6);
  });
});
