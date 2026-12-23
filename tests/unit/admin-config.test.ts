import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_VARIABLES,
  forbiddenPresent,
  isEnabled,
  readAdminConfig,
} from "../../admin/lib/config";

const hex = (seed: string) => seed.repeat(64).slice(0, 64);
const valid = {
  ADMIN_AREA_ENABLED: "true",
  ADMIN_ENVIRONMENT: "local",
  ADMIN_HOST: "localhost:3200",
  AUTH_CHANNEL_SECRET: hex("a"),
  ADMIN_CSRF_SECRET: hex("b"),
  DATABASE_URL_APP_ADMIN: "postgres://megagrupos_app_admin:CHANGE_ME@localhost:5432/x",
};

const problemsOf = (env: Record<string, string | undefined>) => {
  const result = readAdminConfig(env);
  return result.state === "invalid" ? result.problems : [];
};

describe("admin config: the area is off unless exactly ADMIN_AREA_ENABLED=true (fail closed)", () => {
  it.each([undefined, "", "false", "TRUE", "True", "1", "yes", " true", "true ", "on"])(
    "treats %j as disabled",
    (value) => {
      const env = { ...valid, ADMIN_AREA_ENABLED: value };
      expect(isEnabled(env)).toBe(false);
      expect(readAdminConfig(env)).toEqual({ state: "disabled" });
    },
  );

  it("is disabled with an empty environment (nothing required when disabled)", () => {
    expect(readAdminConfig({})).toEqual({ state: "disabled" });
  });

  it("is never derived from NODE_ENV", () => {
    expect(readAdminConfig({ NODE_ENV: "development" })).toEqual({ state: "disabled" });
    expect(readAdminConfig({ NODE_ENV: "production" })).toEqual({ state: "disabled" });
  });
});

describe("admin config: enabled needs every setting, well formed", () => {
  it("accepts a complete local configuration", () => {
    const result = readAdminConfig(valid);
    expect(result.state).toBe("enabled");
    if (result.state === "enabled") {
      expect(result.config.scheme).toBe("http");
      expect(result.config.host).toBe("localhost:3200");
      expect(result.config.channelSecret).toHaveLength(32);
      expect(result.config.csrfSecret).toHaveLength(32);
    }
  });

  it("requires https outside local", () => {
    const result = readAdminConfig({
      ...valid,
      ADMIN_ENVIRONMENT: "production",
      ADMIN_HOST: "admin.megagrupos.com",
    });
    expect(result.state === "enabled" && result.config.scheme).toBe("https");
  });

  it.each([
    ["ADMIN_ENVIRONMENT", undefined],
    ["ADMIN_ENVIRONMENT", ""],
    ["ADMIN_ENVIRONMENT", "prod"],
    ["ADMIN_ENVIRONMENT", "Production"],
    ["ADMIN_HOST", undefined],
    ["ADMIN_HOST", ""],
    ["ADMIN_HOST", "Admin.Example"],
    ["ADMIN_HOST", "bad host"],
    ["ADMIN_HOST", "a,b"],
    ["AUTH_CHANNEL_SECRET", undefined],
    ["AUTH_CHANNEL_SECRET", ""],
    ["AUTH_CHANNEL_SECRET", "abc"],
    ["AUTH_CHANNEL_SECRET", hex("a").toUpperCase()],
    ["AUTH_CHANNEL_SECRET", hex("a") + " "],
    ["AUTH_CHANNEL_SECRET", hex("z")],
    ["ADMIN_CSRF_SECRET", undefined],
    ["ADMIN_CSRF_SECRET", "short"],
    ["ADMIN_CSRF_SECRET", hex("b") + "0"],
    ["DATABASE_URL_APP_ADMIN", undefined],
    ["DATABASE_URL_APP_ADMIN", ""],
    ["DATABASE_URL_APP_ADMIN", "not a url"],
    ["DATABASE_URL_APP_ADMIN", "mysql://megagrupos_app_admin:x@localhost/x"],
    ["DATABASE_URL_APP_ADMIN", "postgres://megagrupos_migrator:x@localhost/x"],
    ["DATABASE_URL_APP_ADMIN", "postgres://megagrupos_app:x@localhost/x"],
    ["DATABASE_URL_APP_ADMIN", "postgres://postgres:x@localhost/x"],
  ])("is invalid when %s is %j", (name, value) => {
    const env: Record<string, string | undefined> = { ...valid, [name]: value };
    expect(readAdminConfig(env).state).toBe("invalid");
  });

  it("refuses the same value for the channel secret and the CSRF secret", () => {
    expect(problemsOf({ ...valid, ADMIN_CSRF_SECRET: valid.AUTH_CHANNEL_SECRET })).toContain(
      "AUTH_CHANNEL_SECRET and ADMIN_CSRF_SECRET must differ",
    );
  });

  it("refuses a port or a loopback host outside local, and a non-admin host in production", () => {
    const base = { ...valid, ADMIN_ENVIRONMENT: "staging" };
    expect(readAdminConfig({ ...base, ADMIN_HOST: "admin.example:3000" }).state).toBe("invalid");
    expect(readAdminConfig({ ...base, ADMIN_HOST: "localhost" }).state).toBe("invalid");
    expect(readAdminConfig({ ...base, ADMIN_HOST: "127.0.0.1" }).state).toBe("invalid");
    expect(
      readAdminConfig({ ...base, ADMIN_ENVIRONMENT: "production", ADMIN_HOST: "www.example.com" })
        .state,
    ).toBe("invalid");
    expect(readAdminConfig({ ...base, ADMIN_HOST: "admin.staging.example" }).state).toBe("enabled");
  });
});

describe("admin config: the local environment is loopback only", () => {
  const local = (host: string) =>
    readAdminConfig({ ...valid, ADMIN_ENVIRONMENT: "local", ADMIN_HOST: host }).state;

  it.each(["localhost", "localhost:3200", "127.0.0.1", "127.0.0.1:3200", "[::1]", "[::1]:3200"])(
    "accepts %s",
    (host) => {
      expect(local(host)).toBe("enabled");
    },
  );

  it.each([
    "admin.megagrupos.com",
    "admin.megagrupos.com:3200",
    "megagrupos.com",
    "www.megagrupos.com",
    "admin.staging.example",
    "example.com",
    "192.168.0.10",
    "10.0.0.1:3200",
    "0.0.0.0",
    "127.0.0.2",
    "localhost.evil.example",
    "xlocalhost",
    "localhost:",
    "[::2]",
    "[::1]x",
    "[2001:db8::1]",
  ])("refuses %s as a local host", (host) => {
    expect(local(host)).toBe("invalid");
  });

  it("gives the same answer for production hosts with the local environment name", () => {
    const result = readAdminConfig({
      ...valid,
      ADMIN_ENVIRONMENT: "local",
      ADMIN_HOST: "admin.megagrupos.com",
    });
    expect(result.state === "invalid" && result.problems.join()).toMatch(
      /localhost, 127\.0\.0\.1 or \[::1\]/,
    );
  });
});

describe("admin config: variables of other processes must be absent", () => {
  it.each(FORBIDDEN_VARIABLES)("refuses %s, even empty, enabled or not", (name) => {
    for (const value of ["", "x", "postgres://u:p@h/d"]) {
      expect(forbiddenPresent({ [name]: value })).toEqual([name]);
      expect(readAdminConfig({ ...valid, [name]: value }).state).toBe("invalid");
      expect(readAdminConfig({ [name]: value }).state).toBe("invalid");
    }
  });

  it("never puts a value in a message", () => {
    const secret = "postgres://megagrupos_migrator:SUPER_SECRET_VALUE@localhost/x";
    const result = readAdminConfig({
      ...valid,
      DATABASE_URL: secret,
      AUTH_TOTP_KEY: "k".repeat(64),
    });
    expect(JSON.stringify(result)).not.toContain("SUPER_SECRET_VALUE");
    expect(JSON.stringify(result)).not.toContain("k".repeat(64));
    const bad = readAdminConfig({ ...valid, AUTH_CHANNEL_SECRET: "SECRET_VALUE_NOT_HEX" });
    expect(JSON.stringify(bad)).not.toContain("SECRET_VALUE_NOT_HEX");
  });
});
