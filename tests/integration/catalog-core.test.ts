import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RESERVED_SLUGS } from "../../src/db/reserved-slugs.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// One disposable database for the file; every test starts from empty tables.
// All data is synthetic, neutral and fictional.
let disposable: DisposableDatabase;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});
beforeEach(async () => {
  await disposable.pool.query(
    "DELETE FROM community_categories; DELETE FROM communities; DELETE FROM categories;",
  );
});

type Row = Record<string, unknown>;

let counter = 0;
function nextName(): string {
  counter += 1;
  return `fixture_${String(counter).padStart(5, "0")}`;
}

async function insert(table: string, values: Row): Promise<Row> {
  const columns = Object.keys(values);
  const placeholders = columns.map((_, i) => `$${i + 1}`);
  const result = await disposable.pool.query(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`,
    Object.values(values),
  );
  return result.rows[0] as Row;
}

function communityValues(overrides: Row = {}): Row {
  const name = nextName();
  const username = overrides.telegram_username ?? name;
  return {
    type: "group",
    slug: name.replaceAll("_", "-"),
    title: "Comunidade de teste",
    telegram_username: username,
    normalized_telegram_url: `https://t.me/${String(username)}`,
    is_synthetic: true,
    ...overrides,
  };
}

/** Inserts a community plus its primary category link in ONE transaction (needed to publish). */
async function insertPublished(overrides: Row = {}): Promise<Row> {
  const category = await insertCategory();
  const client = await disposable.pool.connect();
  try {
    await client.query("BEGIN");
    const values = communityValues({
      is_synthetic: false,
      status: "published",
      published_at: new Date(),
      age_rating_reviewed_at: new Date(),
      ...overrides,
    });
    const columns = Object.keys(values);
    const result = await client.query(
      `INSERT INTO communities (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
      Object.values(values),
    );
    const row = result.rows[0] as Row;
    await client.query(
      "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, $3, true)",
      [row.id, category.id, row.age_rating],
    );
    await client.query("COMMIT");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const insertCommunity = (overrides: Row = {}) => insert("communities", communityValues(overrides));

function categoryValues(overrides: Row = {}): Row {
  const name = nextName();
  return {
    slug: name.replaceAll("_", "-"),
    name: "Categoria de teste",
    age_scope: "general",
    ...overrides,
  };
}

const insertCategory = (overrides: Row = {}) => insert("categories", categoryValues(overrides));

/** Resolves to the PostgreSQL error code (SQLSTATE) of a failing statement, or null if it works. */
async function sqlState(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

async function constraintOf(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (error) {
    return (error as { constraint?: string }).constraint;
  }
  return undefined;
}

const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

describe("communities: valid rows and defaults", () => {
  it("accepts a minimal synthetic community with the documented defaults", async () => {
    const row = await insertCommunity();
    expect(row).toMatchObject({
      status: "pending",
      age_rating: "general",
      language: "pt-BR",
      index_policy: "default",
      verification_status: "unknown",
      is_synthetic: true,
      published_at: null,
      age_rating_reviewed_at: null,
    });
    expect(row.created_at).toBeInstanceOf(Date);
  });

  it("generates ids itself (GENERATED ALWAYS)", async () => {
    expect(
      await sqlState(
        disposable.pool.query(
          "INSERT INTO communities (id, type, slug, title, telegram_username, normalized_telegram_url) VALUES (99, 'group', 'abc-def', 'x', 'abcde', 'https://t.me/abcde')",
        ),
      ),
    ).toBe("428C9");
  });
});

describe("communities: uniqueness", () => {
  it("rejects a duplicate slug", async () => {
    await insertCommunity({ slug: "mesmo-slug" });
    const run = insertCommunity({ slug: "mesmo-slug" });
    expect(await constraintOf(run)).toBe("communities_slug_key");
  });

  it("rejects a duplicate normalized Telegram URL", async () => {
    await insertCommunity({ telegram_username: "mesmo_nome" });
    const run = insertCommunity({ telegram_username: "mesmo_nome" });
    expect(await constraintOf(run)).toBe("communities_normalized_telegram_url_key");
  });

  it("rejects a normalized URL that does not match the username", async () => {
    const run = insertCommunity({
      telegram_username: "nome_certo",
      normalized_telegram_url: "https://t.me/outro_nome",
    });
    expect(await constraintOf(run)).toBe("communities_normalized_url_matches_username");
  });
});

describe("communities: slug rules", () => {
  it.each([
    "Maiusculas",
    "com_underline",
    "-comeca",
    "termina-",
    "dois--hifens",
    "com espaco",
    "acentuação",
    "",
  ])("rejects the malformed slug %j", async (slug) => {
    expect(await constraintOf(insertCommunity({ slug }))).toBe("communities_slug_format");
  });

  it("rejects a slug longer than 80 characters and accepts exactly 80", async () => {
    expect(await constraintOf(insertCommunity({ slug: "a".repeat(81) }))).toBe(
      "communities_slug_format",
    );
    await insertCommunity({ slug: "a".repeat(80) });
  });

  it.each(RESERVED_SLUGS.filter((slug) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)))(
    "rejects the reserved slug %s",
    async (slug) => {
      expect(await constraintOf(insertCommunity({ slug }))).toBe("communities_slug_not_reserved");
    },
  );
});

describe("communities: username rules (official: a-z, 0-9, underscore, 5-32)", () => {
  it.each(["abcde", "a".repeat(32), "abc_123", "_abcd", "abcd_", "12345"])(
    "accepts %j",
    async (username) => {
      await insertCommunity({ telegram_username: username });
    },
  );

  it.each(["abcd", "a".repeat(33), "Abcde", "ab-cde", "ab cde", "abcdé", "ab.cde", ""])(
    "rejects %j",
    async (username) => {
      expect(
        await constraintOf(
          insertCommunity({
            telegram_username: username,
            normalized_telegram_url: `https://t.me/${username}`,
          }),
        ),
      ).toBe("communities_telegram_username_format");
    },
  );
});

describe("communities: closed value sets and sizes", () => {
  it.each([
    ["type", "forum", "communities_type_valid"],
    ["status", "deleted", "communities_status_valid"],
    ["age_rating", "teen", "communities_age_rating_valid"],
    ["index_policy", "follow", "communities_index_policy_valid"],
    ["verification_status", "maybe", "communities_verification_status_valid"],
    ["language", "português", "communities_language_format"],
  ])("rejects an invalid %s", async (column, value, constraint) => {
    expect(await constraintOf(insertCommunity({ [column]: value }))).toBe(constraint);
  });

  it("limits and trims the title", async () => {
    expect(await constraintOf(insertCommunity({ title: "   " }))).toBe("communities_title_length");
    expect(await constraintOf(insertCommunity({ title: "t".repeat(121) }))).toBe(
      "communities_title_length",
    );
    await insertCommunity({ title: "t".repeat(120) });
  });

  it("limits the description to 2000 characters", async () => {
    expect(await constraintOf(insertCommunity({ description: "d".repeat(2001) }))).toBe(
      "communities_description_length",
    );
    await insertCommunity({ description: "d".repeat(2000) });
  });
});

describe("communities: members count", () => {
  const now = new Date();
  it("accepts all three fields together, or none", async () => {
    await insertCommunity({
      members_count: 10,
      members_count_source: "manual",
      members_count_at: now,
    });
    await insertCommunity({});
  });

  it.each([
    [{ members_count: 10 }],
    [{ members_count: 10, members_count_source: "manual" }],
    [{ members_count_source: "manual", members_count_at: now }],
    [{ members_count: -1, members_count_source: "manual", members_count_at: now }],
    [{ members_count: 1, members_count_source: "  ", members_count_at: now }],
  ])("rejects the inconsistent combination %j", async (values) => {
    expect(await constraintOf(insertCommunity(values))).toBe(
      "communities_members_count_consistent",
    );
  });
});

describe("communities: publication rules", () => {
  const publishable = (extra: Row = {}) => ({
    is_synthetic: false,
    status: "published",
    published_at: new Date(),
    age_rating_reviewed_at: new Date(),
    ...extra,
  });

  it("accepts a real (non-synthetic) general community published with a reviewed age rating", async () => {
    expect(await insertPublished()).toMatchObject({ status: "published" });
  });

  it("requires published_at to publish", async () => {
    expect(await constraintOf(insertCommunity(publishable({ published_at: null })))).toBe(
      "communities_published_has_published_at",
    );
  });

  it("requires age_rating_reviewed_at to publish", async () => {
    expect(await constraintOf(insertCommunity(publishable({ age_rating_reviewed_at: null })))).toBe(
      "communities_published_has_reviewed_age_rating",
    );
  });

  it("never publishes a synthetic community, general or adult, on insert or update", async () => {
    expect(await constraintOf(insertCommunity(publishable({ is_synthetic: true })))).toBe(
      "communities_synthetic_never_published",
    );
    expect(
      await constraintOf(insertCommunity(publishable({ is_synthetic: true, age_rating: "adult" }))),
    ).toBe("communities_synthetic_never_published");
    const pending = await insertCommunity({ is_synthetic: true });
    const update = disposable.pool.query(
      "UPDATE communities SET status = 'published', published_at = now(), age_rating_reviewed_at = now() WHERE id = $1",
      [pending.id],
    );
    expect(await constraintOf(update)).toBe("communities_synthetic_never_published");
  });

  it("does not allow flipping a published real community to synthetic", async () => {
    const real = await insertPublished();
    expect(
      await sqlState(
        disposable.pool.query("UPDATE communities SET is_synthetic = true WHERE id = $1", [
          real.id,
        ]),
      ),
    ).toBe(CHECK_VIOLATION);
  });
});

describe("communities: adult lock", () => {
  it("rejects a real (non-synthetic) adult community", async () => {
    expect(await constraintOf(insertCommunity({ age_rating: "adult", is_synthetic: false }))).toBe(
      "communities_adult_only_synthetic",
    );
  });

  it("accepts a synthetic adult fixture (never publishable)", async () => {
    expect(await insertCommunity({ age_rating: "adult", is_synthetic: true })).toMatchObject({
      age_rating: "adult",
    });
  });

  it("rejects turning a real community into an adult one by update", async () => {
    const real = await insertCommunity({ is_synthetic: false });
    const update = disposable.pool.query(
      "UPDATE communities SET age_rating = 'adult' WHERE id = $1",
      [real.id],
    );
    expect(await constraintOf(update)).toBe("communities_adult_only_synthetic");
  });
});

describe("categories", () => {
  it("accepts a root category and a subcategory with the same age scope", async () => {
    const root = await insertCategory();
    const child = await insertCategory({ parent_id: root.id });
    expect(child.parent_id).toBe(root.id);
    expect(child).toMatchObject({ status: "draft", position: 0, index_policy: "default" });
  });

  it("rejects a duplicate slug", async () => {
    await insertCategory({ slug: "mesma-categoria" });
    expect(await constraintOf(insertCategory({ slug: "mesma-categoria" }))).toBe(
      "categories_slug_key",
    );
  });

  it("rejects malformed and reserved slugs", async () => {
    expect(await constraintOf(insertCategory({ slug: "Com Espaco" }))).toBe(
      "categories_slug_format",
    );
    expect(await constraintOf(insertCategory({ slug: "adultos" }))).toBe(
      "categories_slug_not_reserved",
    );
    expect(await constraintOf(insertCategory({ slug: "api" }))).toBe(
      "categories_slug_not_reserved",
    );
  });

  it("rejects a subcategory whose age scope differs from its parent", async () => {
    const general = await insertCategory({ age_scope: "general" });
    const adult = await insertCategory({ age_scope: "adult" });
    expect(await sqlState(insertCategory({ parent_id: general.id, age_scope: "adult" }))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    expect(await sqlState(insertCategory({ parent_id: adult.id, age_scope: "general" }))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    await insertCategory({ parent_id: adult.id, age_scope: "adult" });
  });

  it("rejects a category that is its own parent", async () => {
    const root = await insertCategory();
    const update = disposable.pool.query("UPDATE categories SET parent_id = id WHERE id = $1", [
      root.id,
    ]);
    expect(await constraintOf(update)).toBe("categories_not_own_parent");
  });

  it("blocks deleting a category that still has subcategories", async () => {
    const root = await insertCategory();
    await insertCategory({ parent_id: root.id });
    expect(
      await sqlState(disposable.pool.query("DELETE FROM categories WHERE id = $1", [root.id])),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it.each([
    ["age_scope", "kids", "categories_age_scope_valid"],
    ["status", "deleted", "categories_status_valid"],
    ["index_policy", "follow", "categories_index_policy_valid"],
    ["name", "   ", "categories_name_length"],
    ["meta_title", "m".repeat(121), "categories_meta_lengths"],
    ["meta_description", "m".repeat(321), "categories_meta_lengths"],
    ["h1", "h".repeat(121), "categories_meta_lengths"],
    ["intro_text", "i".repeat(2001), "categories_meta_lengths"],
    ["description", "d".repeat(1001), "categories_description_length"],
  ])("rejects an invalid %s", async (column, value, constraint) => {
    expect(await constraintOf(insertCategory({ [column]: value }))).toBe(constraint);
  });
});

describe("community_categories: age scope integrity", () => {
  async function pair(communityRating: "general" | "adult", categoryScope: "general" | "adult") {
    const community = await insertCommunity({
      age_rating: communityRating,
      is_synthetic: true,
    });
    const category = await insertCategory({ age_scope: categoryScope });
    return { community, category };
  }
  const link = (communityId: unknown, categoryId: unknown, ageRating: string, isPrimary = false) =>
    disposable.pool.query(
      "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, $3, $4)",
      [communityId, categoryId, ageRating, isPrimary],
    );

  it("accepts general with general and adult with adult", async () => {
    const g = await pair("general", "general");
    await link(g.community.id, g.category.id, "general");
    const a = await pair("adult", "adult");
    await link(a.community.id, a.category.id, "adult");
  });

  it("rejects a general community in an adult category and an adult community in a general one", async () => {
    const a = await pair("general", "adult");
    expect(await sqlState(link(a.community.id, a.category.id, "general"))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    expect(await sqlState(link(a.community.id, a.category.id, "adult"))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    const b = await pair("adult", "general");
    expect(await sqlState(link(b.community.id, b.category.id, "adult"))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    expect(await sqlState(link(b.community.id, b.category.id, "general"))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
  });

  it("rejects a link with an age_rating copy that differs from the community's", async () => {
    const { community, category } = await pair("general", "general");
    expect(await sqlState(link(community.id, category.id, "adult"))).toBe(FOREIGN_KEY_VIOLATION);
  });

  it("rejects a duplicate link and unknown ids", async () => {
    const { community, category } = await pair("general", "general");
    await link(community.id, category.id, "general");
    expect(await sqlState(link(community.id, category.id, "general"))).toBe(UNIQUE_VIOLATION);
    expect(await sqlState(link(999999, category.id, "general"))).toBe(FOREIGN_KEY_VIOLATION);
  });

  it("blocks deleting a category that is in use, and cascades when a community is deleted", async () => {
    const { community, category } = await pair("general", "general");
    await link(community.id, category.id, "general");
    expect(
      await sqlState(disposable.pool.query("DELETE FROM categories WHERE id = $1", [category.id])),
    ).toBe(FOREIGN_KEY_VIOLATION);
    await disposable.pool.query("DELETE FROM communities WHERE id = $1", [community.id]);
    const left = await disposable.pool.query("SELECT 1 FROM community_categories");
    expect(left.rowCount).toBe(0);
  });

  it("allows at most one primary category per community", async () => {
    const community = await insertCommunity();
    const first = await insertCategory();
    const second = await insertCategory();
    await link(community.id, first.id, "general", true);
    await link(community.id, second.id, "general", false);
    const run = link(community.id, (await insertCategory()).id, "general", true);
    expect(await constraintOf(run)).toBe("community_categories_one_primary_idx");
  });

  it("a reclassification that leaves the links behind is rejected at commit", async () => {
    const { community, category } = await pair("general", "general");
    await link(community.id, category.id, "general");
    const update = disposable.pool.query(
      `WITH changed AS (UPDATE communities SET age_rating = 'adult' WHERE id = $1 RETURNING id)
       INSERT INTO moderation_events (community_id, action, from_value, to_value)
       SELECT id, 'reclassify_age', 'general', 'adult' FROM changed`,
      [community.id],
    );
    expect(await sqlState(update)).toBe(FOREIGN_KEY_VIOLATION);
  });

  it("a published community without a primary category is rejected at commit (PR 2b)", async () => {
    const run = insertCommunity({
      is_synthetic: false,
      status: "published",
      published_at: new Date(),
      age_rating_reviewed_at: new Date(),
    });
    expect(await constraintOf(run)).toBe("communities_published_one_primary_category");
  });
});

describe("schema structure", () => {
  it("has the expected indexes, including the partial listing indexes", async () => {
    const result = await disposable.pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
    );
    const defs = new Map(result.rows.map((row) => [row.indexname, row.indexdef]));
    for (const name of [
      "communities_general_listing_idx",
      "communities_adult_listing_idx",
      "communities_moderation_queue_idx",
      "categories_parent_position_idx",
      "categories_scope_status_idx",
      "community_categories_one_primary_idx",
      "community_categories_category_idx",
    ]) {
      expect(defs.has(name), name).toBe(true);
    }
    expect(defs.get("communities_general_listing_idx")).toMatch(
      /WHERE .*status.*published.*age_rating.*general/,
    );
    expect(defs.get("communities_adult_listing_idx")).toMatch(
      /WHERE .*status.*published.*age_rating.*adult/,
    );
  });

  it("has composite foreign keys that cascade only where intended", async () => {
    const result = await disposable.pool.query<{
      conname: string;
      confupdtype: string;
      confdeltype: string;
    }>(
      "SELECT conname, confupdtype, confdeltype FROM pg_constraint WHERE contype = 'f' AND conrelid::regclass::text IN ('categories', 'community_categories') ORDER BY conname",
    );
    expect(
      Object.fromEntries(result.rows.map((r) => [r.conname, `${r.confupdtype}${r.confdeltype}`])),
    ).toEqual({
      categories_parent_scope_fk: "ar", // update NO ACTION, delete RESTRICT
      community_categories_category_fk: "ar",
      community_categories_community_fk: "cc", // update CASCADE, delete CASCADE
    });
  });
});
