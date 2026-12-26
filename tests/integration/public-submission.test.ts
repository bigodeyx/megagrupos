import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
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
});
