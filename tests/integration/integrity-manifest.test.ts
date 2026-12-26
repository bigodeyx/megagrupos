import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import {
  checkRules,
  collectSnapshot,
  diffSnapshots,
  type SchemaSnapshot,
} from "../../src/db/integrity.ts";
import { withDatabaseName } from "../../src/db/config.ts";
import { baseDatabaseUrl, createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// db/schema-manifest.json is the reviewed record of ownership, privileges, triggers, functions
// and constraints. A migration that changes any of them must change the manifest in the same PR
// (pnpm db:manifest); a manifest edited by hand without a migration fails here.
const MANIFEST = new URL("../../db/schema-manifest.json", import.meta.url);

let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

describe("schema manifest", () => {
  it("matches a freshly migrated database (regenerate with pnpm db:manifest)", async () => {
    const live = await collectSnapshot(disposable.pool);
    if (process.env.UPDATE_SCHEMA_MANIFEST === "true") {
      writeFileSync(MANIFEST, `${JSON.stringify(live, null, 2)}\n`);
    }
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SchemaSnapshot;
    expect(diffSnapshots(manifest, live)).toEqual([]);
  });

  it("the ownership and membership rules hold after the migrations", async () => {
    expect(await checkRules(disposable.pool)).toEqual([]);
  });

  it("records what the plan requires: nothing open to PUBLIC, triggers enabled, definer functions pinned", async () => {
    const live = await collectSnapshot(disposable.pool);
    for (const [name, relation] of Object.entries(live.relations)) {
      expect(
        relation.acl.filter((e) => e.startsWith("PUBLIC:")),
        name,
      ).toEqual([]);
      expect(relation.owner, name).toBe("OWNER");
    }
    for (const [name, fn] of Object.entries(live.functions)) {
      expect(
        fn.acl.filter((e) => e.startsWith("PUBLIC:")),
        name,
      ).toEqual([]);
      if (!fn.securityDefiner && /^moderation_open_(decision_)?authorization\(/.test(name)) {
        // SECURITY INVOKER by design (it runs as the moderation function that calls it), owned by the
        // definer, with no EXECUTE for any login.
        expect(fn.owner, name).toBe("megagrupos_definer");
        expect(fn.acl, name).toEqual([]);
      } else if (fn.securityDefiner) {
        expect(fn.owner, name).toBe("megagrupos_definer");
        expect(
          fn.config.some((c) => c.startsWith("search_path=") && c.endsWith("pg_temp")),
          name,
        ).toBe(true);
        // Closed by default; the only EXECUTE grants are the web application's two session functions and
        // the verifier's own functions. Moderation entry points and internal helpers have none.
        const expected = /^auth_(validate_session|revoke_session|check_permission)\(/.test(name)
          ? ["megagrupos_app_admin:EXECUTE"]
          : name.startsWith("auth_verifier_")
            ? ["megagrupos_auth_verifier:EXECUTE"]
            : /^public_(submit_community|submission_retention)\(/.test(name)
              ? ["megagrupos_app_public:EXECUTE"]
              : /^moderation_chain_(snapshot|proof)\(/.test(name)
                ? ["megagrupos_chain_exporter:EXECUTE"]
                : /^moderation_(list_submissions|get_submission|approve_submission|reject_submission|audit_events|publish_community|restore_community|suspend_community|archive_community|record_verification|list_reports|get_report|resolve_report|open_approval|cancel_approval|get_approval|list_approvals|confirm_age_rating|release_legal_hold|dismiss_grave_report|list_grave_reports|get_grave_report|resolve_grave_report)\(/.test(
                      name,
                    )
                  ? ["megagrupos_app_admin:EXECUTE"]
                  : [];
        expect(fn.acl, name).toEqual(expected);
      } else {
        expect(fn.owner, name).toBe("OWNER");
      }
    }
    for (const line of live.triggers) expect(line, line).toMatch(/\| O \|/);
    expect(live.databasePublicPrivileges).toEqual(["CONNECT"]);
    expect(live.schemaAcl).toEqual(
      [
        "megagrupos_app_admin:USAGE",
        "megagrupos_app_public:USAGE",
        "megagrupos_auth_verifier:USAGE",
        "megagrupos_chain_exporter:USAGE",
        "megagrupos_definer:USAGE",
      ].sort(),
    );
  });

  it("detects tampering: a disabled trigger, a regrant, a changed function body (rolled back afterwards)", async () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SchemaSnapshot;
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE reports DISABLE TRIGGER reports_assign_legal_hold");
      await client.query("GRANT UPDATE ON communities TO megagrupos_app_public");
      await client.query(
        "CREATE OR REPLACE FUNCTION reports_assign_legal_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      );
      const problems = diffSnapshots(manifest, await collectSnapshot(client)).join("\n");
      expect(problems).toContain("reports.reports_assign_legal_hold");
      expect(problems).toContain("megagrupos_app_public:UPDATE");
      expect(problems).toContain("reports_assign_legal_hold()");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(diffSnapshots(manifest, await collectSnapshot(disposable.pool))).toEqual([]);
  });

  it("db:verify-integrity passes on a migrated database and fails on a tampered one", async () => {
    const run = () =>
      spawnSync(
        process.execPath,
        ["--no-warnings", "--experimental-strip-types", "scripts/db-verify-integrity.ts"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            DATABASE_URL: withDatabaseName(baseDatabaseUrl(), disposable.name).href,
          },
        },
      );
    const ok = run();
    expect(ok.stdout + ok.stderr).toContain("Integrity check passed");
    expect(ok.status).toBe(0);
    await disposable.pool.query(
      "ALTER TABLE community_change_pending DISABLE TRIGGER community_change_pending_guard",
    );
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("community_change_pending_guard");
    expect(bad.stderr).not.toMatch(/postgres:\/\//);
    await disposable.pool.query(
      "ALTER TABLE community_change_pending ENABLE TRIGGER community_change_pending_guard",
    );
    expect(run().status).toBe(0);
  });

  it("db:verify-integrity flags a single permission enabled outside a reviewed migration (disposable database, superuser)", async (context) => {
    const probe = await disposable.pool.query<{ rolsuper: boolean }>(
      "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
    );
    if (!probe.rows[0]?.rolsuper) return context.skip();
    const other = await createDisposableDatabase();
    try {
      await runMigrations(other.db);
      const run = () =>
        spawnSync(
          process.execPath,
          ["--no-warnings", "--experimental-strip-types", "scripts/db-verify-integrity.ts"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              DATABASE_URL: withDatabaseName(baseDatabaseUrl(), other.name).href,
            },
          },
        );
      // Shipped state: every permission reserved, and the check passes.
      const before = await other.pool.query(
        "SELECT count(*)::int AS n FROM rbac_permissions WHERE status <> 'reserved' AND permission NOT IN ('audit.read', 'submission.review', 'submission.approve', 'community.publish', 'community.suspend', 'community.restore', 'community.archive', 'report.resolve', 'verification.record', 'age.confirm', 'legal_hold.release', 'report.resolve.grave', 'report.dismiss.grave')",
      );
      expect(before.rows[0]!.n).toBe(0);
      expect(run().status).toBe(0);
      // One permission enabled on its own (what a bad restore or a manual change would do).
      await other.pool.query(
        "UPDATE rbac_permissions SET status = 'enabled' WHERE permission = 'age.reclassify'",
      );
      const bad = run();
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("age.reclassify | enabled");
      expect(bad.stderr).toContain("age.reclassify | reserved");
      expect(bad.stderr).not.toMatch(/postgres:\/\//);
      // The catalog is also compared in memory against the manifest.
      const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SchemaSnapshot;
      // only the thirteen permissions of phases 0010 to 0012 are enabled in the shipped manifest
      expect(
        manifest.permissions
          .filter((line) => !line.includes(" | reserved | "))
          .map((line) => line.split(" | ")[0])
          .sort(),
      ).toEqual([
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
      expect(diffSnapshots(manifest, await collectSnapshot(other.pool)).join("\n")).toContain(
        "age.reclassify | enabled",
      );
      // A manifest without the permission list can never excuse an enabled permission either.
      const stripped = { ...manifest, permissions: [] } as SchemaSnapshot;
      expect(diffSnapshots(stripped, await collectSnapshot(other.pool)).length).toBeGreaterThan(0);
    } finally {
      await other.drop();
    }
  });
});
