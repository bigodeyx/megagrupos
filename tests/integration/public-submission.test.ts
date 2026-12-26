import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { isRestrictedRole, POOL_LIMITS } from "../../src/lib/submissions/submit.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// The public form reaches the database through one function, with the public role. Synthetic data.
let disposable: DisposableDatabase;
let visitor: LoginRole | undefined;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  if (await canCreateRoles(disposable.pool)) {
    visitor = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public");
  }
});
afterAll(async () => {
  await visitor?.drop();
  await disposable.drop();
});

const submit = async (username: string, ip: Buffer) => {
  const result = await visitor!.pool.query<{ outcome: string }>(
    "SELECT public_submit_community('group','Grupo',NULL,$1,$2,$1,'culinaria',NULL,$3) AS outcome",
    [`https://t.me/${username}`, username, ip],
  );
  return result.rows[0]!.outcome;
};
const waiting = async (username: string) =>
  (
    await disposable.pool.query("SELECT 1 FROM submissions WHERE telegram_username = $1", [
      username,
    ])
  ).rowCount;

describe("public submission function", () => {
  it("creates one pending submission and does not reveal a repeat", async (context) => {
    if (!visitor) return context.skip();
    const ip = randomBytes(32);
    expect(await submit("conta_publica", ip)).toBe("received");
    expect(await submit("conta_publica", ip)).toBe("received");
    expect(await waiting("conta_publica")).toBe(1);
  });

  it("limits each address to five an hour", async (context) => {
    if (!visitor) return context.skip();
    const ip = randomBytes(32);
    for (let n = 1; n <= 5; n++) expect(await submit(`limite_${n}`, ip)).toBe("received");
    expect(await submit("limite_6", ip)).toBe("rate_limited");
    expect(await waiting("limite_6")).toBe(0);
  });

  it("gives the public role no access to the tables", async (context) => {
    if (!visitor) return context.skip();
    for (const sql of [
      "SELECT 1 FROM submissions",
      "SELECT 1 FROM submission_rate",
      "INSERT INTO submissions (type) VALUES ('group')",
    ]) {
      await expect(visitor.pool.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("counts simultaneous submissions correctly", async (context) => {
    if (!visitor) return context.skip();
    await disposable.pool.query("DELETE FROM submission_rate");
    const ip = randomBytes(32);
    const many = await Promise.all(
      Array.from({ length: 12 }, (_, n) => submit(`junto_${n}xx`, ip)),
    );
    expect(many.filter((outcome) => outcome === "received")).toHaveLength(5);
    const same = await Promise.all(
      Array.from({ length: 6 }, () => submit("mesmo_link", randomBytes(32))),
    );
    expect(new Set(same)).toEqual(new Set(["received"]));
    expect(await waiting("mesmo_link")).toBe(1);
  });

  it("caps all addresses together at thirty an hour", async (context) => {
    if (!visitor) return context.skip();
    await disposable.pool.query("DELETE FROM submission_rate");
    for (let n = 1; n <= 30; n++) {
      expect(await submit(`geral_${n}xx`, randomBytes(32))).toBe("received");
    }
    expect(await submit("geral_extra", randomBytes(32))).toBe("rate_limited");
  });

  it("leaves everything pending and publishes nothing", async (context) => {
    if (!visitor) return context.skip();
    const { rows } = await disposable.pool.query(
      "SELECT DISTINCT status, proposed_age_rating AS age, community_id FROM submissions",
    );
    expect(rows).toEqual([{ status: "received", age: "general", community_id: null }]);
    expect((await disposable.pool.query("SELECT 1 FROM communities")).rowCount).toBe(0);
  });

  it("refuses a stricter isolation level", async (context) => {
    if (!visitor) return context.skip();
    const client = await visitor.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await expect(
        client.query(
          "SELECT public_submit_community('group','G',NULL,'https://t.me/iso_teste','iso_teste','https://t.me/iso_teste','x',NULL,$1)",
          [randomBytes(32)],
        ),
      ).rejects.toMatchObject({ code: "25001" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("accepts only a login limited to the public role", async (context) => {
    if (!visitor) return context.skip();
    expect(await isRestrictedRole(visitor.pool)).toBe(true);
    expect(await isRestrictedRole(disposable.pool)).toBe(false);
    for (const other of ["megagrupos_app_admin", "megagrupos_chain_exporter", null] as const) {
      const login = await createLoginRole(disposable.pool, disposable.name, other);
      try {
        expect(await isRestrictedRole(login.pool), String(other)).toBe(false);
      } finally {
        await login.drop();
      }
    }
    expect(POOL_LIMITS.statement_timeout).toBeGreaterThan(POOL_LIMITS.lock_timeout);
  });

  it("stops one address at ten a day even across hours", async (context) => {
    if (!visitor) return context.skip();
    await disposable.pool.query("DELETE FROM submission_rate");
    const ip = randomBytes(32);
    await disposable.pool.query(
      "INSERT INTO submission_rate SELECT $1, now() - interval '2 hours' FROM generate_series(1, 10)",
      [ip],
    );
    expect(await submit("dia_cheio", ip)).toBe("rate_limited");
  });

  it("cannot be held up by a login that takes advisory locks", async (context) => {
    if (!visitor) return context.skip();
    await disposable.pool.query("DELETE FROM submission_rate");
    const client = await visitor.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtext('public_submit_community'))");
      await expect(client.query("SELECT 1 FROM submission_gate FOR UPDATE")).rejects.toMatchObject({
        code: "42501",
      });
      expect(await submit("sem_trava", randomBytes(32))).toBe("received");
    } finally {
      await client.query("SELECT pg_advisory_unlock_all()");
      client.release();
    }
  });
});
