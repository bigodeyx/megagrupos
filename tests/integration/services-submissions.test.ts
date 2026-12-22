import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { createSubmission, type ServiceResult } from "../../src/services/index.ts";
import {
  approveSubmission,
  markDuplicate,
  markSpam,
  rejectSubmission,
} from "../fixtures/structural-submissions.ts";
import { failure, success } from "../../src/services/result.ts";
import { Abort, inTransaction } from "../../src/services/transaction.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { createKit } from "./workflow-kit.ts";

// Submission services against a real PostgreSQL. All data is synthetic.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

const kit = createKit(() => disposable.pool, "s");
const { one, category, unique } = kit;
const pool = () => disposable.pool;

const link = () => `https://t.me/conta_${unique()}`;
const base = (overrides: Record<string, unknown> = {}) => ({
  type: "group",
  title: "Grupo de Estudos",
  rawTelegramUrl: link(),
  ...overrides,
});

function value<T>(result: ServiceResult<T>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${result.error.code}`);
  return result.value;
}
function errorCode<T>(result: ServiceResult<T>): string {
  if (result.ok) throw new Error("unexpected success");
  return result.error.code;
}

async function submit(overrides: Record<string, unknown> = {}) {
  return value(await createSubmission(pool(), base(overrides)));
}

async function approvable(title = "Grupo de Estudos") {
  const cat = await category("general");
  const sub = await submit({ title });
  return {
    sub,
    cat,
    input: {
      submissionId: sub.id,
      ageRating: "general",
      categoryIds: [Number(cat.id)],
      primaryCategoryId: Number(cat.id),
    },
  };
}

describe("createSubmission", () => {
  it("stores a received submission with the normalised link and the raw evidence", async () => {
    const raw = `  HTTP://www.T.ME/Conta_${unique()}/?utm=x  `;
    const created = value(await createSubmission(pool(), base({ rawTelegramUrl: raw })));
    expect(created.normalizedUrl).toBe(`https://t.me/${created.username}`);
    const row = await one("SELECT * FROM submissions WHERE id = $1", [created.id]);
    expect(row).toMatchObject({
      status: "received",
      raw_telegram_url: raw.trim(),
      normalized_telegram_url: created.normalizedUrl,
      proposed_age_rating: "general",
      language: "pt-BR",
    });
  });

  it.each([
    ["a private invite", "https://t.me/+AbCdEfGh", "PRIVATE_INVITE"],
    ["a message link", "https://t.me/canal_teste/12", "MESSAGE_LINK"],
    ["another host", "https://exemplo.com/canal_teste", "HOST_NOT_ALLOWED"],
    ["a short username", "https://t.me/abcd", "USERNAME_INVALID"],
    ["an empty link", "  ", "EMPTY"],
  ])("rejects %s with the typed URL error", async (_label, rawTelegramUrl, urlCode) => {
    const result = await createSubmission(pool(), base({ rawTelegramUrl }));
    expect(errorCode(result)).toBe("invalid_url");
    if (!result.ok) expect(result.error.detail).toBe(urlCode);
    expect(
      Number(
        (
          await one("SELECT count(*)::int AS n FROM submissions WHERE raw_telegram_url = $1", [
            rawTelegramUrl.trim(),
          ])
        ).n,
      ),
    ).toBe(0);
  });

  it.each([
    ["type", { type: "bot" }],
    ["title", { title: "   " }],
    ["long title", { title: "t".repeat(121) }],
    ["description", { description: "d".repeat(2001) }],
    ["language", { language: "portugues" }],
    ["proposed rating", { proposedAgeRating: "teen" }],
    ["contact", { contact: "sem-arroba" }],
    ["suggested category", { suggestedCategoryName: "c".repeat(81) }],
    ["category id", { categoryIds: [0] }],
  ])("rejects an invalid %s before touching the database", async (_label, overrides) => {
    expect(errorCode(await createSubmission(pool(), base(overrides)))).toBe("validation_failed");
  });

  it("refuses a link that is already in the catalogue", async () => {
    const existing = await kit.community();
    const result = await createSubmission(
      pool(),
      base({ rawTelegramUrl: existing.normalized_telegram_url }),
    );
    expect(errorCode(result)).toBe("already_listed");
  });

  it("answers duplicate_pending for a second submission of the same link, in any spelling", async () => {
    const first = await submit();
    const spelling = `T.ME/${first.username.toUpperCase()}/`;
    expect(errorCode(await createSubmission(pool(), base({ rawTelegramUrl: spelling })))).toBe(
      "duplicate_pending",
    );
  });

  it("20 simultaneous submissions of one link create exactly one", async () => {
    const rawTelegramUrl = link();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => createSubmission(pool(), base({ rawTelegramUrl }))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error.code === "duplicate_pending")).toHaveLength(19);
  });

  it("proposes up to three categories atomically, and a bad one undoes the submission", async () => {
    const cats = [await category(), await category(), await category()];
    const created = await submit({ categoryIds: cats.map((c) => Number(c.id)) });
    expect(
      Number(
        (
          await one(
            "SELECT count(*)::int AS n FROM submission_categories WHERE submission_id = $1",
            [created.id],
          )
        ).n,
      ),
    ).toBe(3);
    const tooMany = await createSubmission(
      pool(),
      base({ categoryIds: [...cats.map((c) => Number(c.id)), Number((await category()).id)] }),
    );
    expect(errorCode(tooMany)).toBe("too_many_categories");
    const rawTelegramUrl = link();
    const missing = await createSubmission(
      pool(),
      base({ rawTelegramUrl, categoryIds: [999999999] }),
    );
    expect(errorCode(missing)).toBe("category_not_found");
    expect(
      Number(
        (
          await one("SELECT count(*)::int AS n FROM submissions WHERE raw_telegram_url = $1", [
            rawTelegramUrl,
          ])
        ).n,
      ),
    ).toBe(0);
  });

  it("keeps an adult proposal as a proposal only", async () => {
    const created = await submit({ proposedAgeRating: "adult" });
    const row = await one("SELECT status, proposed_age_rating FROM submissions WHERE id = $1", [
      created.id,
    ]);
    expect(row).toEqual({ status: "received", proposed_age_rating: "adult" });
  });

  it("treats hostile text as plain data (bound parameters)", async () => {
    const title = "'); DROP TABLE submissions; --";
    const created = await submit({ title, description: "<script>alert(1)</script>" });
    const row = await one("SELECT title, description FROM submissions WHERE id = $1", [created.id]);
    expect(row).toEqual({ title, description: "<script>alert(1)</script>" });
  });
});

describe("approveSubmission", () => {
  it("creates a pending community with the moderator's rating, categories, event and approval", async () => {
    const { sub, cat, input } = await approvable("Educação & Estudos");
    const done = value(await approveSubmission(pool(), input));
    expect(done.slug).toBe("educacao-estudos");
    const community = await one("SELECT * FROM communities WHERE id = $1", [done.communityId]);
    expect(community).toMatchObject({
      status: "pending",
      age_rating: "general",
      slug: "educacao-estudos",
      telegram_username: sub.username,
      normalized_telegram_url: sub.normalizedUrl,
      published_at: null,
      age_rating_reviewed_at: null,
      is_synthetic: false,
    });
    const links = await kit.one(
      "SELECT category_id, is_primary FROM community_categories WHERE community_id = $1",
      [done.communityId],
    );
    expect(links).toEqual({ category_id: cat.id, is_primary: true });
    expect(await kit.events(done.communityId)).toEqual([
      { action: "move_category", from_value: null, to_value: cat.slug },
    ]);
    expect(
      await one("SELECT status, community_id FROM submissions WHERE id = $1", [sub.id]),
    ).toEqual({
      status: "approved",
      community_id: community.id,
    });
  });

  it("never copies the proposed rating, and the community stays unpublishable", async () => {
    const cat = await category("general");
    const sub = await submit({ proposedAgeRating: "adult" });
    const done = value(
      await approveSubmission(pool(), {
        submissionId: sub.id,
        ageRating: "general",
        categoryIds: [Number(cat.id)],
        primaryCategoryId: Number(cat.id),
      }),
    );
    const row = await one("SELECT status, age_rating FROM communities WHERE id = $1", [
      done.communityId,
    ]);
    expect(row).toEqual({ status: "pending", age_rating: "general" });
  });

  it("refuses a real adult community, and allows a synthetic one that can never be published", async () => {
    const adult = await category("adult");
    const sub = await submit();
    const input = {
      submissionId: sub.id,
      ageRating: "adult",
      categoryIds: [Number(adult.id)],
      primaryCategoryId: Number(adult.id),
    };
    expect(errorCode(await approveSubmission(pool(), input))).toBe("adult_not_allowed");
    expect((await one("SELECT status FROM submissions WHERE id = $1", [sub.id])).status).toBe(
      "received",
    );
    const done = value(await approveSubmission(pool(), { ...input, synthetic: true }));
    const row = await one("SELECT age_rating, is_synthetic FROM communities WHERE id = $1", [
      done.communityId,
    ]);
    expect(row).toEqual({ age_rating: "adult", is_synthetic: true });
    expect(
      (
        await kit.outcome(
          pool().query(
            "UPDATE communities SET status = 'published', published_at = now(), age_rating_reviewed_at = now() WHERE id = $1",
            [done.communityId],
          ),
        )
      )?.constraint,
    ).toBe("communities_synthetic_never_published");
  });

  it("rejects a category of another age scope and leaves no trace", async () => {
    const adult = await category("adult");
    const sub = await submit();
    const result = await approveSubmission(pool(), {
      submissionId: sub.id,
      ageRating: "general",
      categoryIds: [Number(adult.id)],
      primaryCategoryId: Number(adult.id),
    });
    expect(errorCode(result)).toBe("category_scope_mismatch");
    expect(
      await one("SELECT status, community_id FROM submissions WHERE id = $1", [sub.id]),
    ).toEqual({
      status: "received",
      community_id: null,
    });
    expect(
      Number(
        (
          await one(
            "SELECT count(*)::int AS n FROM communities WHERE normalized_telegram_url = $1",
            [sub.normalizedUrl],
          )
        ).n,
      ),
    ).toBe(0);
  });

  it.each([
    ["no categories", { categoryIds: [] as number[], primaryCategoryId: 1 }],
    ["a primary outside the list", { categoryIds: [1], primaryCategoryId: 2 }],
  ])("requires a valid primary category: %s", async (_label, extra) => {
    const sub = await submit();
    const result = await approveSubmission(pool(), {
      submissionId: sub.id,
      ageRating: "general",
      ...extra,
    });
    expect(errorCode(result)).toBe("primary_category_required");
  });

  it("answers typed errors for missing categories, a missing submission and a bad rating", async () => {
    const sub = await submit();
    expect(
      errorCode(
        await approveSubmission(pool(), {
          submissionId: sub.id,
          ageRating: "general",
          categoryIds: [999999999],
          primaryCategoryId: 999999999,
        }),
      ),
    ).toBe("category_not_found");
    const cat = await category();
    const input = {
      ageRating: "general",
      categoryIds: [Number(cat.id)],
      primaryCategoryId: Number(cat.id),
    };
    expect(errorCode(await approveSubmission(pool(), { ...input, submissionId: 999999999 }))).toBe(
      "submission_not_found",
    );
    expect(
      errorCode(
        await approveSubmission(pool(), { ...input, submissionId: sub.id, ageRating: "teen" }),
      ),
    ).toBe("validation_failed");
  });

  it("a submission that is already decided cannot be approved", async () => {
    const { sub, input } = await approvable();
    value(await markSpam(pool(), { submissionId: sub.id }));
    expect(errorCode(await approveSubmission(pool(), input))).toBe("already_decided");
  });

  it("two simultaneous approvals of the same submission: one community, one already_decided", async () => {
    const { sub, input } = await approvable();
    const results = await Promise.all([
      approveSubmission(pool(), input),
      approveSubmission(pool(), input),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error.code === "already_decided")).toHaveLength(1);
    expect(
      Number(
        (
          await one(
            "SELECT count(*)::int AS n FROM communities WHERE normalized_telegram_url = $1",
            [sub.normalizedUrl],
          )
        ).n,
      ),
    ).toBe(1);
  });

  it("a link that gained a community meanwhile marks the submission as duplicate", async () => {
    const { sub, input } = await approvable();
    await kit.community({ url: sub.username });
    const result = await approveSubmission(pool(), input);
    expect(errorCode(result)).toBe("already_listed");
    expect((await one("SELECT status FROM submissions WHERE id = $1", [sub.id])).status).toBe(
      "duplicate",
    );
  });

  it("slug collisions get numbered candidates, including slugs that were used before", async () => {
    const title = `Colisão ${unique()}`;
    const first = await approvable(title);
    const a = value(await approveSubmission(pool(), first.input));
    const second = await approvable(title);
    const b = value(await approveSubmission(pool(), second.input));
    expect(b.slug).toBe(`${a.slug}-2`);
    // the first one renames: its old slug is history and must not be reused
    await pool().query("UPDATE communities SET slug = $2 WHERE id = $1", [
      a.communityId,
      `renomeado-${unique()}`,
    ]);
    const third = await approvable(title);
    const c = value(await approveSubmission(pool(), third.input));
    expect(c.slug).toBe(`${a.slug}-3`);
  });

  it("reserved and tiny titles still get valid slugs", async () => {
    for (const [title, expected] of [
      ["Admin", "grupo-admin"],
      ["Ab", "grupo-ab"],
      ["🔥🔥", `grupo-`],
    ] as const) {
      const { input } = await approvable(title);
      const done = value(await approveSubmission(pool(), input));
      expect(done.slug.startsWith(expected.replace(/-$/, ""))).toBe(true);
    }
  });

  it("20 simultaneous approvals with the same title get 20 distinct slugs", async () => {
    const title = `Mesmo Título ${unique()}`;
    const inputs = await Promise.all(Array.from({ length: 20 }, () => approvable(title)));
    const results = await Promise.all(inputs.map(({ input }) => approveSubmission(pool(), input)));
    const slugs = results.map((r) => value(r).slug);
    expect(new Set(slugs).size).toBe(20);
    expect(slugs.every((slug) => slug.startsWith(slugs.slice().sort()[0]?.slice(0, 5) ?? ""))).toBe(
      true,
    );
  });

  it("is atomic: a failure after the community insert undoes the whole approval", async () => {
    const boom = await one(
      "INSERT INTO categories (slug, name, age_scope) VALUES ('cat-boom', 'Boom', 'general') RETURNING *",
    );
    const sub = await submit();
    await pool().query(`
      CREATE FUNCTION boom_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced failure' USING ERRCODE = 'P0001'; END $$;
      CREATE TRIGGER boom_trigger BEFORE INSERT ON moderation_events
        FOR EACH ROW WHEN (NEW.to_value = 'cat-boom') EXECUTE FUNCTION boom_guard();`);
    try {
      await expect(
        approveSubmission(pool(), {
          submissionId: sub.id,
          ageRating: "general",
          categoryIds: [Number(boom.id)],
          primaryCategoryId: Number(boom.id),
        }),
      ).rejects.toMatchObject({ code: "P0001" });
    } finally {
      await pool().query(
        "DROP TRIGGER boom_trigger ON moderation_events; DROP FUNCTION boom_guard()",
      );
    }
    expect(
      await one("SELECT status, community_id FROM submissions WHERE id = $1", [sub.id]),
    ).toEqual({
      status: "received",
      community_id: null,
    });
    expect(
      Number(
        (
          await one(
            "SELECT count(*)::int AS n FROM communities WHERE normalized_telegram_url = $1",
            [sub.normalizedUrl],
          )
        ).n,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await one("SELECT count(*)::int AS n FROM community_categories WHERE category_id = $1", [
            boom.id,
          ])
        ).n,
      ),
    ).toBe(0);
    // and the same submission can still be approved afterwards
    const cat = await category();
    expect(
      value(
        await approveSubmission(pool(), {
          submissionId: sub.id,
          ageRating: "general",
          categoryIds: [Number(cat.id)],
          primaryCategoryId: Number(cat.id),
        }),
      ).communityId,
    ).toBeGreaterThan(0);
  });
});

describe("rejectSubmission, markDuplicate, markSpam", () => {
  it("decide a received submission once, with the right fields", async () => {
    const a = await submit();
    expect(
      value(await rejectSubmission(pool(), { submissionId: a.id, reason: "not_public" })).id,
    ).toBe(a.id);
    expect(
      await one(
        "SELECT status, rejection_reason, reviewed_at IS NOT NULL AS reviewed FROM submissions WHERE id = $1",
        [a.id],
      ),
    ).toEqual({
      status: "rejected",
      rejection_reason: "not_public",
      reviewed: true,
    });
    const b = await submit();
    value(await markDuplicate(pool(), { submissionId: b.id }));
    expect(
      await one("SELECT status, rejection_reason FROM submissions WHERE id = $1", [b.id]),
    ).toEqual({
      status: "duplicate",
      rejection_reason: null,
    });
    const c = await submit();
    value(await markSpam(pool(), { submissionId: c.id }));
    expect((await one("SELECT status FROM submissions WHERE id = $1", [c.id])).status).toBe("spam");
  });

  it("refuses to decide twice, in every combination", async () => {
    const decide = [
      (id: number) => rejectSubmission(pool(), { submissionId: id }),
      (id: number) => markDuplicate(pool(), { submissionId: id }),
      (id: number) => markSpam(pool(), { submissionId: id }),
    ];
    for (const first of decide) {
      for (const second of decide) {
        const s = await submit();
        value(await first(s.id));
        expect(errorCode(await second(s.id))).toBe("already_decided");
      }
    }
  });

  it("answers typed errors for unknown submissions and invalid input", async () => {
    expect(errorCode(await markSpam(pool(), { submissionId: 999999999 }))).toBe(
      "submission_not_found",
    );
    expect(errorCode(await markSpam(pool(), { submissionId: -1 }))).toBe("validation_failed");
    const s = await submit();
    expect(
      errorCode(await rejectSubmission(pool(), { submissionId: s.id, reason: "because" })),
    ).toBe("validation_failed");
    expect((await one("SELECT status FROM submissions WHERE id = $1", [s.id])).status).toBe(
      "received",
    );
  });

  it("two simultaneous different decisions: exactly one wins", async () => {
    const s = await submit();
    const results = await Promise.all([
      markSpam(pool(), { submissionId: s.id }),
      markDuplicate(pool(), { submissionId: s.id }),
      rejectSubmission(pool(), { submissionId: s.id, reason: "policy" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error.code === "already_decided")).toHaveLength(2);
  });

  it("a new submission of the same link becomes possible after a decision", async () => {
    const s = await submit();
    value(await markSpam(pool(), { submissionId: s.id }));
    expect(
      value(await createSubmission(pool(), base({ rawTelegramUrl: s.normalizedUrl }))).id,
    ).not.toBe(s.id);
  });
});

describe("transaction contract of inTransaction", () => {
  const count = async (slug: string) =>
    Number((await one("SELECT count(*)::int AS n FROM categories WHERE slug = $1", [slug])).n);

  it("COMMITS when the callback returns a failure result (intentional)", async () => {
    const slug = `contrato-${unique()}`;
    const result = await inTransaction(pool(), async (client) => {
      await client.query(
        "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general')",
        [slug],
      );
      return failure("already_listed", "a failure that must keep its writes");
    });
    expect(errorCode(result)).toBe("already_listed");
    expect(await count(slug)).toBe(1);
  });

  it("ROLLS BACK when the callback throws an Abort, and returns its typed failure", async () => {
    const slug = `contrato-${unique()}`;
    const result = await inTransaction(pool(), async (client) => {
      await client.query(
        "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general')",
        [slug],
      );
      throw new Abort("slug_exhausted", "undo everything", "detalhe");
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "slug_exhausted", message: "undo everything", detail: "detalhe" },
    });
    expect(await count(slug)).toBe(0);
  });

  it("ROLLS BACK and rethrows any other error", async () => {
    const slug = `contrato-${unique()}`;
    await expect(
      inTransaction(pool(), async (client) => {
        await client.query(
          "INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, 'general')",
          [slug],
        );
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await count(slug)).toBe(0);
  });

  it("retries a serialization failure with a fresh transaction", async () => {
    let attempts = 0;
    const result = await inTransaction(pool(), async () => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error("retry me"), { code: "40001" });
      return success(attempts);
    });
    expect(value(result)).toBe(3);
  });

  it("the duplicate path of approveSubmission relies on it: failure returned, duplicate mark kept", async () => {
    const { sub, input } = await approvable();
    await kit.community({ url: sub.username });
    expect(errorCode(await approveSubmission(pool(), input))).toBe("already_listed");
    expect(
      await one(
        "SELECT status, reviewed_at IS NOT NULL AS reviewed FROM submissions WHERE id = $1",
        [sub.id],
      ),
    ).toEqual({
      status: "duplicate",
      reviewed: true,
    });
  });
});
