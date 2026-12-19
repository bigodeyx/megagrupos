import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { REPORT_REASONS, GRAVE_REPORT_REASONS } from "../../src/db/schema/catalog-values.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { createReport } from "../../src/services/index.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";
import { createKit } from "./workflow-kit.ts";

// Privilege tests with REAL PostgreSQL logins (plan sections 6.2 to 6.5). Every statement below is
// sent by a connection that authenticated as a throwaway login role that is only a member of
// megagrupos_app_public or megagrupos_app_admin, exactly as the application will be.
let disposable: DisposableDatabase;
let enabled = false;
let publicLogin: LoginRole;
let adminLogin: LoginRole;
let plainLogin: LoginRole;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  enabled = await canCreateRoles(disposable.pool);
  if (!enabled) return;
  publicLogin = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public");
  adminLogin = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_admin");
  plainLogin = await createLoginRole(disposable.pool, disposable.name, null);
});
afterAll(async () => {
  for (const login of [publicLogin, adminLogin, plainLogin]) await login?.drop();
  await disposable.drop();
});

const kit = createKit(() => disposable.pool, "p");
const { one, unique } = kit;
const owner = () => disposable.pool;

/** SQLSTATE of the statement, or null when it succeeded. */
async function code(pool: Pool, sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await pool.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}
async function rows(pool: Pool, sql: string, params: unknown[] = []) {
  return (await pool.query(sql, params)).rows as Record<string, unknown>[];
}

const BASE_TABLES = [
  "categories",
  "communities",
  "community_categories",
  "community_change_pending",
  "moderation_events",
  "reports",
  "slug_redirects",
  "submission_categories",
  "submissions",
  "verification_logs",
];
const PUBLIC_VIEWS = [
  "public_categories",
  "public_communities",
  "public_community_categories",
  "public_slug_redirects",
];
const MODERATION_FUNCTIONS = [
  "moderation_decide_submission('t', 1, 'approve', 'r')",
  "moderation_resolve_report('t', 1, 'dismissed', 'n', false)",
  "moderation_change_community_status('t', 1, 'suspended', 'illegal_content')",
  "moderation_record_verification('t', 1, 'active', 'manual', 'e')",
  "assert_human_actor_authenticated()",
];

/** Both application roles run every "must be refused" test. */
function eachAppRole(run: (name: string, login: () => LoginRole) => void) {
  run("megagrupos_app_public", () => publicLogin);
  run("megagrupos_app_admin", () => adminLogin);
}

describe("setup", () => {
  it("has throwaway logins (needs a connection that can create roles)", (context) => {
    if (!enabled) context.skip();
    expect(publicLogin.name).toMatch(/^megagrupos_t_login_/);
  });
});

describe("a login that belongs to no application role", () => {
  it("cannot even use the schema", async (context) => {
    if (!enabled) return context.skip();
    // Without USAGE on the schema the objects are not even visible (42P01) or are refused (42501).
    for (const relation of ["public_communities", "communities"]) {
      expect(["42501", "42P01"]).toContain(
        await code(plainLogin.pool, `SELECT 1 FROM ${relation}`),
      );
    }
  });
});

describe("public views (P1: only published general communities)", () => {
  it("show published general communities and nothing else, to both application roles", async (context) => {
    if (!enabled) return context.skip();
    const published = await kit.publishedCommunity();
    const pending = await kit.community();
    const suspended = await kit.community({ status: "suspended" });
    const adultArchived = await kit.community({
      rating: "adult",
      status: "archived",
      synthetic: true,
    });
    const syntheticGeneral = await kit.community({ synthetic: true });
    for (const login of [publicLogin, adminLogin]) {
      const seen = (await rows(login.pool, "SELECT id FROM public_communities")).map((r) =>
        String(r.id),
      );
      expect(seen, login.name).toContain(String(published.id));
      for (const hidden of [pending, suspended, adultArchived, syntheticGeneral]) {
        expect(seen, login.name).not.toContain(String(hidden.id));
      }
    }
    const columns = Object.keys(
      (await rows(publicLogin.pool, "SELECT * FROM public_communities LIMIT 1"))[0] ?? {},
    );
    for (const forbidden of [
      "status",
      "is_synthetic",
      "age_rating_reviewed_at",
      "contact",
      "legal_hold",
      "reviewed_by",
    ]) {
      expect(columns).not.toContain(forbidden);
    }
    expect(
      (await rows(publicLogin.pool, "SELECT DISTINCT age_rating FROM public_communities")).map(
        (r) => r.age_rating,
      ),
    ).toEqual(["general"]);
  });

  it("show only published general categories and the links between visible rows", async (context) => {
    if (!enabled) return context.skip();
    const general = await kit.category("general");
    const draft = await kit.category("general");
    const adult = await kit.category("adult");
    await owner().query("UPDATE categories SET status = 'published' WHERE id = ANY($1)", [
      [general.id, adult.id],
    ]);
    const seen = (await rows(publicLogin.pool, "SELECT id FROM public_categories")).map((r) =>
      String(r.id),
    );
    expect(seen).toContain(String(general.id));
    expect(seen).not.toContain(String(draft.id));
    expect(seen).not.toContain(String(adult.id));

    const pub = await kit.publishedCommunity();
    const hidden = await kit.community();
    await owner().query(
      "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', false)",
      [hidden.id, general.id],
    );
    const links = await rows(
      publicLogin.pool,
      "SELECT community_id, category_id FROM public_community_categories",
    );
    expect(links.map((l) => String(l.community_id))).not.toContain(String(hidden.id));
    for (const link of links) expect(seen).toContain(String(link.category_id));
    // the published community's own category is still draft, so its link is not visible either
    expect(links.map((l) => String(l.community_id))).not.toContain(String(pub.id));
  });

  it("redirect only from the history of visible general entities to their current slug", async (context) => {
    if (!enabled) return context.skip();
    const rename = (id: unknown, slug: string) =>
      owner().query("UPDATE communities SET slug = $2 WHERE id = $1", [id, slug]);
    const pub = await kit.publishedCommunity();
    const oldPub = pub.slug as string;
    const newPub = `novo-${unique()}`;
    await rename(pub.id, newPub);
    const adult = await kit.community({ rating: "adult", status: "archived", synthetic: true });
    const oldAdult = adult.slug as string;
    await rename(adult.id, `adulto-${unique()}`);
    const pending = await kit.community();
    const oldPending = pending.slug as string;
    await rename(pending.id, `pendente-${unique()}`);
    const archived = await kit.community({ status: "archived", synthetic: true });
    const oldArchived = archived.slug as string;
    await rename(archived.id, `arquivado-${unique()}`);

    const found = await rows(
      adminLogin.pool,
      "SELECT entity_type, old_slug, current_slug FROM public_slug_redirects",
    );
    expect(found).toContainEqual({
      entity_type: "community",
      old_slug: oldPub,
      current_slug: newPub,
    });
    const olds = found.map((r) => r.old_slug);
    for (const hidden of [oldAdult, oldPending, oldArchived]) expect(olds).not.toContain(hidden);
  });
});

describe("tables are closed to the application roles", () => {
  eachAppRole((name, login) => {
    it(`${name}: views are read-only, and exactly the four public views are readable`, async (context) => {
      if (!enabled) return context.skip();
      for (const view of PUBLIC_VIEWS) {
        expect(await code(login().pool, `SELECT * FROM ${view} LIMIT 1`), view).toBeNull();
        for (const statement of [
          `DELETE FROM ${view}`,
          `INSERT INTO ${view} DEFAULT VALUES`,
          `TRUNCATE ${view}`,
        ]) {
          expect(await code(login().pool, statement), statement).toMatch(
            /^(42501|42809|0A000|55000)$/,
          );
        }
      }
      const readable = await rows(
        owner(),
        "SELECT relname FROM pg_class WHERE relkind = 'v' AND relnamespace = 'public'::regnamespace AND has_table_privilege($1, oid, 'SELECT') ORDER BY 1",
        [login().name],
      );
      expect(readable.map((r) => r.relname)).toEqual(PUBLIC_VIEWS);
    });
  });

  eachAppRole((name, login) => {
    it(`${name}: no SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on any table`, async (context) => {
      if (!enabled) return context.skip();
      for (const table of BASE_TABLES) {
        for (const privilege of [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER",
        ]) {
          if (name === "megagrupos_app_public" && privilege === "INSERT") continue;
          const granted = (
            await rows(owner(), `SELECT has_table_privilege($1, $2, $3) AS ok`, [
              login().name,
              table,
              privilege,
            ])
          )[0]?.ok;
          expect(granted, `${name} ${privilege} ${table}`).toBe(false);
        }
        expect(await code(login().pool, `SELECT * FROM ${table} LIMIT 1`), table).toBe("42501");
        expect(await code(login().pool, `DELETE FROM ${table}`), table).toBe("42501");
        expect(await code(login().pool, `TRUNCATE ${table}`), table).toBe("42501");
      }
    });

    it(`${name}: no privilege on sequences, and no new object can be created`, async (context) => {
      if (!enabled) return context.skip();
      const sequences = await rows(
        owner(),
        "SELECT relname FROM pg_class WHERE relkind = 'S' AND relnamespace = 'public'::regnamespace",
      );
      for (const { relname } of sequences) {
        expect(await code(login().pool, `SELECT nextval('${relname}')`), String(relname)).toBe(
          "42501",
        );
      }
      for (const statement of [
        "CREATE TABLE intruder (id int)",
        "CREATE TEMP TABLE intruder (id int)",
        "CREATE VIEW intruder AS SELECT 1",
        "CREATE SCHEMA intruder",
        "CREATE FUNCTION intruder() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        "CREATE ROLE intruder",
      ]) {
        expect(await code(login().pool, statement), statement).toBe("42501");
      }
    });
  });

  it("the legacy megagrupos_app role, when present, has no privilege on any table", async (context) => {
    if (!enabled) return context.skip();
    const legacy = await rows(owner(), "SELECT 1 FROM pg_roles WHERE rolname = 'megagrupos_app'");
    if (legacy.length === 0) return;
    for (const table of BASE_TABLES) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const ok = (
          await rows(owner(), "SELECT has_table_privilege('megagrupos_app', $1, $2) AS ok", [
            table,
            privilege,
          ])
        )[0]?.ok;
        expect(ok, `${privilege} ${table}`).toBe(false);
      }
    }
  });
});

describe("only the public role can add a submission or a report, and only through allowed columns", () => {
  const submission = (extra: Record<string, unknown> = {}) => {
    const name = unique();
    const values: Record<string, unknown> = {
      type: "group",
      title: "Grupo",
      raw_telegram_url: `https://t.me/user_${name}`,
      telegram_username: `user_${name}`,
      normalized_telegram_url: `https://t.me/user_${name}`,
      ...extra,
    };
    const cols = Object.keys(values);
    return {
      sql: `INSERT INTO submissions (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      params: Object.values(values),
    };
  };

  it("app_public inserts a submission born received, and reads back only its id", async (context) => {
    if (!enabled) return context.skip();
    const { sql, params } = submission();
    const created = (await rows(publicLogin.pool, sql, params))[0];
    expect(created?.id).toBeDefined();
    expect(
      (
        await one("SELECT status, reviewed_at, community_id FROM submissions WHERE id = $1", [
          created?.id,
        ])
      ).status,
    ).toBe("received");
    expect(await code(publicLogin.pool, "SELECT contact FROM submissions")).toBe("42501");
    expect(await code(publicLogin.pool, "SELECT * FROM submissions")).toBe("42501");
    expect(
      await code(publicLogin.pool, "SELECT id, status FROM submissions WHERE id = $1", [
        created?.id,
      ]),
    ).toBeNull();
  });

  it("refuses every column that is not on the allowed list, for both roles", async (context) => {
    if (!enabled) return context.skip();
    const forbidden: Record<string, unknown> = {
      status: "received",
      reviewed_at: new Date().toISOString(),
      reviewed_by: 1,
      community_id: null,
      rejection_reason: "spam",
      contact_purged_at: new Date().toISOString(),
      id: 999999,
      created_at: new Date().toISOString(),
    };
    for (const login of [publicLogin, adminLogin]) {
      for (const [column, value] of Object.entries(forbidden)) {
        const { sql, params } = submission({ [column]: value });
        expect(["42501", "428C9"], `${login.name} ${column}`).toContain(
          await code(login.pool, sql, params),
        );
      }
    }
    const { sql, params } = submission();
    expect(await code(adminLogin.pool, sql, params)).toBe("42501");
  });

  it("keeps the integrity triggers working as the public role (three categories at most, open only)", async (context) => {
    if (!enabled) return context.skip();
    const cats = [
      await kit.category(),
      await kit.category(),
      await kit.category(),
      await kit.category(),
    ];
    const { sql, params } = submission();
    const id = (await rows(publicLogin.pool, sql, params))[0]?.id;
    const link = (category: Record<string, unknown>) =>
      code(
        publicLogin.pool,
        "INSERT INTO submission_categories (submission_id, category_id) VALUES ($1, $2)",
        [id, category.id],
      );
    for (const category of cats.slice(0, 3)) expect(await link(category)).toBeNull();
    expect(await link(cats[3] as Record<string, unknown>)).toBe("23514");
    expect(
      await code(publicLogin.pool, "UPDATE submission_categories SET category_id = category_id"),
    ).toBe("42501");
    await owner().query(
      "UPDATE submissions SET status = 'spam', reviewed_at = now() WHERE id = $1",
      [id],
    );
    expect(
      await code(
        publicLogin.pool,
        "INSERT INTO submission_categories (submission_id, category_id) VALUES ($1, $2)",
        [id, cats[3]?.id],
      ),
    ).toBe("23514");
  });

  const report = (community: unknown, extra: Record<string, unknown> = {}) => {
    const values: Record<string, unknown> = {
      community_id: community,
      reason: "dead_link",
      ...extra,
    };
    const cols = Object.keys(values);
    return {
      sql: `INSERT INTO reports (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      params: Object.values(values),
    };
  };

  it("legal hold is assigned by the database for every reason, and cannot be forged", async (context) => {
    if (!enabled) return context.skip();
    const c = await kit.community();
    for (const reason of REPORT_REASONS) {
      const { sql, params } = report(c.id, { reason });
      const id = (await rows(publicLogin.pool, sql, params))[0]?.id;
      const stored = (await one("SELECT legal_hold, status FROM reports WHERE id = $1", [id])) as {
        legal_hold: boolean;
        status: string;
      };
      expect(stored.legal_hold, reason).toBe(
        (GRAVE_REPORT_REASONS as readonly string[]).includes(reason),
      );
      expect(stored.status).toBe("open");
    }
    for (const attempt of [true, false]) {
      const { sql, params } = report(c.id, { reason: "illegal", legal_hold: attempt });
      expect(await code(publicLogin.pool, sql, params), `forge ${attempt}`).toBe("42501");
    }
    for (const column of ["status", "resolved_at", "reviewed_by", "resolution_note", "id"]) {
      const { sql, params } = report(c.id, {
        [column]:
          column === "status" ? "open" : column === "resolved_at" ? new Date().toISOString() : 1,
      });
      expect(["42501", "428C9"], column).toContain(await code(publicLogin.pool, sql, params));
      expect(["42501", "428C9"], `${column} as admin`).toContain(
        await code(adminLogin.pool, sql, params),
      );
    }
  });

  it("nobody can release a legal hold: not the application roles, not even the owner", async (context) => {
    if (!enabled) return context.skip();
    const c = await kit.community();
    const { sql, params } = report(c.id, { reason: "minors" });
    const id = (await rows(publicLogin.pool, sql, params))[0]?.id;
    for (const login of [publicLogin, adminLogin]) {
      expect(
        await code(login.pool, "UPDATE reports SET legal_hold = false WHERE id = $1", [id]),
      ).toBe("42501");
    }
    expect(await code(owner(), "UPDATE reports SET legal_hold = false WHERE id = $1", [id])).toBe(
      "23514",
    );
    expect((await one("SELECT legal_hold FROM reports WHERE id = $1", [id])).legal_hold).toBe(true);
  });

  it("the createReport service works as the public role and agrees with the database", async (context) => {
    if (!enabled) return context.skip();
    const c = await kit.community();
    for (const reason of ["illegal", "spam"]) {
      const result = await createReport(publicLogin.pool, { communityId: Number(c.id), reason });
      if (!result.ok) throw new Error(result.error.code);
      const stored = await one("SELECT legal_hold FROM reports WHERE id = $1", [result.value.id]);
      expect(stored.legal_hold).toBe(result.value.legalHold);
      expect(result.value.legalHold).toBe(reason === "illegal");
    }
  });

  it("app_admin has no INSERT on reports either: only the public role receives reports", async (context) => {
    if (!enabled) return context.skip();
    const c = await kit.community();
    const { sql, params } = report(c.id);
    expect(await code(adminLogin.pool, sql, params)).toBe("42501");
  });
});

describe("the application roles cannot touch triggers, functions or ownership", () => {
  eachAppRole((name, login) => {
    it(`${name}: cannot disable, drop or create triggers`, async (context) => {
      if (!enabled) return context.skip();
      for (const statement of [
        "ALTER TABLE reports DISABLE TRIGGER reports_assign_legal_hold",
        "ALTER TABLE reports DISABLE TRIGGER ALL",
        "ALTER TABLE communities DISABLE TRIGGER USER",
        "ALTER TABLE community_change_pending DISABLE TRIGGER community_change_pending_guard",
        "DROP TRIGGER reports_assign_legal_hold ON reports",
        "CREATE TRIGGER intruder BEFORE INSERT ON reports FOR EACH ROW EXECUTE FUNCTION reports_assign_legal_hold()",
        "ALTER TABLE reports ENABLE REPLICA TRIGGER reports_assign_legal_hold",
        "ALTER TABLE reports ADD COLUMN intruder int",
        "ALTER TABLE reports DROP CONSTRAINT reports_grave_reason_has_legal_hold",
        "ALTER TABLE reports OWNER TO CURRENT_USER",
        "DROP TABLE reports",
        "DROP VIEW public_communities",
        "CREATE OR REPLACE VIEW public_communities AS SELECT * FROM communities",
        "ALTER VIEW public_communities SET (security_barrier = false)",
        "COMMENT ON TABLE reports IS 'intruder'",
      ]) {
        expect(await code(login().pool, statement), statement).toBe("42501");
      }
    });

    it(`${name}: cannot replace, drop or re-own functions`, async (context) => {
      if (!enabled) return context.skip();
      for (const statement of [
        "CREATE OR REPLACE FUNCTION reports_assign_legal_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
        "DROP FUNCTION reports_assign_legal_hold()",
        "ALTER FUNCTION reports_assign_legal_hold() OWNER TO CURRENT_USER",
        "ALTER FUNCTION moderation_decide_submission(text, bigint, text, text) OWNER TO CURRENT_USER",
        "ALTER FUNCTION moderation_decide_submission(text, bigint, text, text) SECURITY INVOKER",
        "ALTER FUNCTION moderation_decide_submission(text, bigint, text, text) SET search_path = pg_temp",
        "CREATE OR REPLACE FUNCTION moderation_decide_submission(session_token text, submission_id bigint, decision text, reason text) RETURNS void LANGUAGE sql AS 'SELECT 1'",
      ]) {
        expect(await code(login().pool, statement), statement).toBe("42501");
      }
    });

    it(`${name}: cannot become another role or switch the session off its checks`, async (context) => {
      if (!enabled) return context.skip();
      const migrator = (
        await rows(
          owner(),
          "SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE relname = 'communities'",
        )
      )[0]?.o as string;
      for (const statement of [
        `SET ROLE "${migrator}"`,
        "SET ROLE megagrupos_definer",
        "SET ROLE megagrupos_app_public",
        "SET ROLE megagrupos_app_admin",
        "SET ROLE postgres",
        `SET SESSION AUTHORIZATION "${migrator}"`,
        "SET SESSION AUTHORIZATION DEFAULT",
        "SET session_replication_role = replica",
        "ALTER SYSTEM SET session_replication_role = replica",
        "ALTER ROLE CURRENT_USER SUPERUSER",
        "ALTER ROLE CURRENT_USER SET session_replication_role = replica",
        "CREATE POLICY intruder ON reports USING (true)",
        "ALTER TABLE reports DISABLE ROW LEVEL SECURITY",
      ]) {
        const result = await code(login().pool, statement);
        if (
          statement === "SET SESSION AUTHORIZATION DEFAULT" ||
          statement === "SET ROLE megagrupos_app_public" ||
          statement === "SET ROLE megagrupos_app_admin"
        ) {
          // allowed to the session user itself or refused: never a way to gain privilege (checked below)
          continue;
        }
        expect(result, statement).toBe("42501");
      }
      expect((await rows(login().pool, "SELECT current_user AS u, session_user AS s"))[0]?.u).toBe(
        login().name,
      );
    });

    it(`${name}: forging an actor with set_config or SET changes nothing`, async (context) => {
      if (!enabled) return context.skip();
      for (const statement of [
        "SELECT set_config('app.actor_id', '1', false)",
        "SELECT set_config('app.actor_role', 'admin', true)",
        "SET app.actor_id = '1'",
      ]) {
        expect(await code(login().pool, statement), statement).toBeNull();
      }
      expect(
        await code(login().pool, "SELECT set_config('session_authorization', 'postgres', false)"),
      ).toBe("42501");
      for (const call of MODERATION_FUNCTIONS) {
        expect(await code(login().pool, `SELECT ${call}`), call).toBe("42501");
      }
      expect(
        await code(
          login().pool,
          "INSERT INTO moderation_events (community_id, action, actor_id) VALUES (1, 'suspend', 1)",
        ),
      ).toBe("42501");
    });

    it(`${name}: cannot call internal, helper or purge functions`, async (context) => {
      if (!enabled) return context.skip();
      for (const call of [
        "reports_assign_legal_hold()",
        "purge_submission_contacts('0 seconds')",
        "purge_reporter_contacts('0 seconds')",
        "community_status_transition_allowed('pending', 'published')",
        "moderation_action_for_change('status', 'pending', 'published')",
        "slug_lock('community', 'x')",
        "assert_published_has_one_primary(1)",
      ]) {
        expect(await code(login().pool, `SELECT ${call}`), call).toBe("42501");
      }
    });
  });
});

describe("moderation entry points fail closed", () => {
  it("every one is SECURITY DEFINER, owned by megagrupos_definer, pinned and executable by nobody", async (context) => {
    if (!enabled) return context.skip();
    const found = await rows(
      owner(),
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig, p.proacl
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND (p.proname ~ '^moderation_(decide|resolve|change|record)_' OR p.proname = 'assert_human_actor_authenticated')`,
    );
    expect(found).toHaveLength(5);
    for (const fn of found) {
      expect(fn.owner, String(fn.proname)).toBe("megagrupos_definer");
      expect(fn.prosecdef, String(fn.proname)).toBe(true);
      expect(String(fn.proconfig), String(fn.proname)).toMatch(
        /search_path=pg_catalog, public, pg_temp/,
      );
    }
  });

  it("even the owner is refused, and a null or forged actor is never accepted as an identity", async (context) => {
    if (!enabled) return context.skip();
    for (const call of MODERATION_FUNCTIONS) {
      for (const token of [
        "NULL",
        "''",
        "'forged-token'",
        "'00000000-0000-0000-0000-000000000000'",
      ]) {
        const sql = call.replace("'t'", token);
        let message = "";
        try {
          await owner().query(`SELECT ${sql}`);
        } catch (error) {
          message = (error as Error).message;
        }
        // A superuser owner reaches the body and is refused there; a plain owner is refused earlier.
        expect(message, sql).toMatch(/human moderation is disabled|permission denied/);
      }
    }
  });

  it("calling them changes nothing", async (context) => {
    if (!enabled) return context.skip();
    const before = await one(
      "SELECT (SELECT count(*) FROM moderation_events) AS e, (SELECT count(*) FROM submissions) AS s, (SELECT count(*) FROM reports) AS r",
    );
    for (const call of MODERATION_FUNCTIONS) {
      await owner()
        .query(`SELECT ${call}`)
        .catch(() => undefined);
      await adminLogin.pool.query(`SELECT ${call}`).catch(() => undefined);
    }
    expect(
      await one(
        "SELECT (SELECT count(*) FROM moderation_events) AS e, (SELECT count(*) FROM submissions) AS s, (SELECT count(*) FROM reports) AS r",
      ),
    ).toEqual(before);
  });
});

describe("new objects start closed", () => {
  it("a table or function created later has no PUBLIC rights (default privileges)", async (context) => {
    if (!enabled) return context.skip();
    await owner().query("CREATE TABLE future_table (id int)");
    await owner().query("CREATE FUNCTION future_function() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    try {
      expect(await code(publicLogin.pool, "SELECT * FROM future_table")).toBe("42501");
      expect(await code(publicLogin.pool, "SELECT future_function()")).toBe("42501");
      const acl = await one(
        "SELECT relacl::text AS acl FROM pg_class WHERE relname = 'future_table'",
      );
      expect(String(acl.acl ?? "")).not.toContain("=r");
    } finally {
      await owner().query("DROP FUNCTION future_function()");
      await owner().query("DROP TABLE future_table");
    }
  });

  it("temporary objects are refused, so nothing can shadow a table inside a definer call", async (context) => {
    if (!enabled) return context.skip();
    for (const login of [publicLogin, adminLogin]) {
      expect(await code(login.pool, "CREATE TEMP TABLE submissions (id int)")).toBe("42501");
      expect(await code(login.pool, "CREATE TEMP VIEW communities AS SELECT 1")).toBe("42501");
    }
  });
});
