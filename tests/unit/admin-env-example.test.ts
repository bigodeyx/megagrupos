import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_VARIABLES, readAdminConfig } from "../../admin/lib/config";

describe("admin/.env.example", () => {
  const content = readFileSync(new URL("../../admin/.env.example", import.meta.url), "utf8");
  const settings = Object.fromEntries(
    content
      .split(/\r?\n/)
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

  it("ships the area disabled", () => {
    expect(settings.ADMIN_AREA_ENABLED).toBe("false");
  });

  it("contains placeholders only (no usable secret or password)", () => {
    expect(settings.AUTH_CHANNEL_SECRET).toBe("CHANGE_ME");
    expect(settings.ADMIN_CSRF_SECRET).toBe("CHANGE_ME");
    expect(settings.DATABASE_URL_APP_ADMIN).toContain(":CHANGE_ME@");
    expect(content).not.toMatch(/[0-9a-f]{64}/);
  });

  it("sets none of the variables the area refuses, and is invalid if enabled as shipped", () => {
    for (const name of FORBIDDEN_VARIABLES) expect(settings[name], name).toBeUndefined();
    expect(readAdminConfig({ ...settings, ADMIN_AREA_ENABLED: "true" }).state).toBe("invalid");
    expect(readAdminConfig(settings)).toEqual({ state: "disabled" });
  });
});
