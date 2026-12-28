import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertDistinctSecrets,
  forbiddenForVerifier,
  VERIFIER_FORBIDDEN_VARIABLES,
} from "../../src/auth-verifier/environment.ts";

const SCRIPT = fileURLToPath(new URL("../../scripts/auth-verifier.ts", import.meta.url));
const FORBIDDEN = [
  ...VERIFIER_FORBIDDEN_VARIABLES,
  "ADMIN_CSRF_SECRET",
  "ADMIN_AREA_ENABLED",
  "ADMIN_HOST",
  "ADMIN_ENVIRONMENT",
  "ADMIN_PORT",
  "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_ANYTHING",
  "ANCHOR_SINK_DIR",
  "ANCHOR_WITNESS_DIR",
  "ANCHOR_PUBLIC_KEYS_FILE",
  "ANCHOR_SIGNING_KEY_FILE",
  "ANCHOR_KEY_ID",
  "ANCHOR_ANYTHING",
];
const MARKER = "marker-value-that-must-never-be-printed";

// The process is started in an empty directory, so a developer's real .env.auth-verifier.local is
// never read by these tests.
let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "mg-verifier-env-"));
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function environment(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ...extra,
  } as unknown as NodeJS.ProcessEnv;
}

/** A configuration that is complete and legitimate. The values are random and used only here. */
function legitimate(listen = "127.0.0.1:4999"): Record<string, string> {
  return {
    DATABASE_URL_AUTH_VERIFIER: `postgres://megagrupos_auth_verifier:${MARKER}@localhost:1/none`,
    AUTH_TOTP_KEY: randomBytes(32).toString("hex"),
    AUTH_CHANNEL_SECRET: randomBytes(32).toString("hex"),
    WEBAUTHN_RP_ID: "localhost",
    WEBAUTHN_ORIGINS: "http://localhost:3000",
    AUTH_VERIFIER_LISTEN: listen,
  };
}

function run(env: Record<string, string>, cwd = directory) {
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", "--experimental-strip-types", SCRIPT],
    { cwd, env: environment(env), encoding: "utf8", timeout: 20_000 },
  );
  return { status: result.status, output: result.stdout + result.stderr };
}

function expectNoValues(output: string, env: Record<string, string>) {
  for (const value of [MARKER, env.AUTH_TOTP_KEY, env.AUTH_CHANNEL_SECRET]) {
    if (value) expect(output.toLowerCase()).not.toContain(value.toLowerCase());
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(new Error("port")),
      );
    });
  });
}

describe("forbiddenForVerifier", () => {
  it("covers the variables named by the hardening plan", () => {
    for (const name of [
      "DATABASE_URL",
      "DATABASE_URL_APP",
      "DATABASE_ADMIN_URL",
      "DATABASE_URL_APP_ADMIN",
      "DATABASE_URL_ANCHOR",
      "ANCHOR_SIGNING_KEY_FILE",
      "ANCHOR_KEY_ID",
      "ADMIN_CSRF_SECRET",
      "ADMIN_AREA_ENABLED",
      "ADMIN_HOST",
      "ADMIN_ENVIRONMENT",
      "AUTH_OPERATOR_TOKEN",
      "AUTH_COUNTERSIGN_TOKEN",
      "AUTH_EMERGENCY_TOKEN",
      "NEXT_PUBLIC_SITE_URL",
      "SITE_INDEXING_ENABLED",
    ]) {
      expect(forbiddenForVerifier({ [name]: "x" }), name).toEqual([name]);
    }
  });

  it("accepts the verifier's own variables and ordinary system ones", () => {
    expect(
      forbiddenForVerifier({
        ...legitimate(),
        WEBAUTHN_RP_NAME: "MegaGrupos",
        PATH: "/usr/bin",
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
      }),
    ).toEqual([]);
  });

  it("treats an empty or undefined value as unset", () => {
    expect(
      forbiddenForVerifier({
        DATABASE_URL: "",
        DATABASE_URL_ANCHOR: "",
        ANCHOR_SIGNING_KEY_FILE: "",
        ADMIN_HOST: undefined,
      }),
    ).toEqual([]);
  });

  it("ignores letter case and returns every name, sorted", () => {
    expect(forbiddenForVerifier({ next_public_x: "1", Database_Url: "2" })).toEqual([
      "Database_Url",
      "next_public_x",
    ]);
  });
});

describe("assertDistinctSecrets", () => {
  it("accepts different secrets and refuses equal ones without printing them", () => {
    const key = randomBytes(32);
    expect(() => assertDistinctSecrets(key, randomBytes(32))).not.toThrow();
    expect(() => assertDistinctSecrets(key, Buffer.from(key))).toThrow(
      /^AUTH_CHANNEL_SECRET and AUTH_TOTP_KEY must differ$/,
    );
  });
});

// Every case starts a real Node process, which can take several seconds on a busy machine.
describe("the verifier process environment", { timeout: 30_000 }, () => {
  it.each(FORBIDDEN)("refuses to start with %s set, naming it and no value", (name) => {
    const env = { ...legitimate(), [name]: MARKER };
    const { status, output } = run(env);
    expect(status).toBe(1);
    expect(output).toContain("Refusing to start");
    expect(output).toContain(name);
    expectNoValues(output, env);
  });

  it("refuses every anchor variable at once without printing any of their values", () => {
    const anchors = {
      DATABASE_URL_ANCHOR: `postgres://megagrupos_chain_exporter:${MARKER}-db@localhost:1/none`,
      ANCHOR_SIGNING_KEY_FILE: `/keys/${MARKER}-key`,
      ANCHOR_KEY_ID: `${MARKER}-id`,
    };
    const env = { ...legitimate(), ...anchors };
    const { status, output } = run(env);
    expect(status).toBe(1);
    for (const [name, value] of Object.entries(anchors)) {
      expect(output).toContain(name);
      expect(output).not.toContain(value);
    }
    expectNoValues(output, env);
  });

  it("applies the same refusal to a variable that comes from its env file", () => {
    const cwd = mkdtempSync(join(directory, "file-"));
    writeFileSync(join(cwd, ".env.auth-verifier.local"), `ADMIN_CSRF_SECRET=${MARKER}\n`);
    const env = legitimate();
    const { status, output } = run(env, cwd);
    expect(status).toBe(1);
    expect(output).toContain("ADMIN_CSRF_SECRET");
    expectNoValues(output, env);
  });

  it.each([
    ["identical", (hex: string) => hex],
    ["identical apart from letter case", (hex: string) => hex.toUpperCase()],
  ])("refuses to start when the two secrets are %s", (_label, spell) => {
    const env = legitimate();
    env.AUTH_CHANNEL_SECRET = spell(env.AUTH_TOTP_KEY as string);
    const { status, output } = run(env);
    expect(status).not.toBe(0);
    expect(output).toContain("AUTH_CHANNEL_SECRET and AUTH_TOTP_KEY must differ");
    expectNoValues(output, env);
  });

  it.each(["AUTH_TOTP_KEY", "AUTH_CHANNEL_SECRET"])(
    "refuses a malformed %s without printing it",
    (name) => {
      const env = { ...legitimate(), [name]: MARKER };
      const { status, output } = run(env);
      expect(status).not.toBe(0);
      expect(output).toContain(`${name} must be 64 hexadecimal characters`);
      expectNoValues(output, env);
    },
  );

  it("still starts with a legitimate configuration, printing no value", async () => {
    const env = legitimate(`127.0.0.1:${await freePort()}`);
    const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", SCRIPT], {
      cwd: directory,
      env: environment({
        ...env,
        DATABASE_URL: "",
        DATABASE_URL_ANCHOR: "",
        ANCHOR_SIGNING_KEY_FILE: "",
      }),
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      await expect.poll(() => output, { timeout: 15_000 }).toContain("auth verifier listening");
    } finally {
      child.kill();
      await exited;
    }
    expectNoValues(output, env);
  }, 30_000);
});

describe(".env.example, verifier instructions", () => {
  const content = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");

  it("documents every refused name and both refused families", () => {
    for (const name of VERIFIER_FORBIDDEN_VARIABLES) expect(content, name).toContain(name);
    expect(content).toContain("ADMIN_, ANCHOR_ or NEXT_PUBLIC_");
    expect(content).toContain("must differ");
  });

  it("keeps the verifier's secrets commented and without values", () => {
    expect(content).not.toMatch(/^(AUTH_|DATABASE_URL_AUTH_VERIFIER)/m);
    expect(content).not.toMatch(/[0-9a-fA-F]{64}/);
  });
});
