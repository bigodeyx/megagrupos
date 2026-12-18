import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/db/client.ts";
import { baseDatabaseUrl } from "./helpers.ts";

const pool = createPool(baseDatabaseUrl());
afterAll(() => pool.end());

describe("database connection", () => {
  it("answers a trivial query", async () => {
    const result = await pool.query<{ ok: number }>("SELECT 1 AS ok");
    expect(result.rows[0]?.ok).toBe(1);
  });

  it("runs PostgreSQL 17, the version targeted by the plan and the CI", async () => {
    const result = await pool.query<{ major: number }>(
      "SELECT current_setting('server_version_num')::int / 10000 AS major",
    );
    expect(result.rows[0]?.major).toBe(17);
  });
});
