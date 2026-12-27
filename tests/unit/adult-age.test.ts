import { afterEach, describe, expect, it, vi } from "vitest";
import { needsAlert, sendAlert } from "@/lib/adult/alert";
import { open, pgEnvironment, seal } from "@/lib/adult/backup";
import { ageProvider, openPending, sealPending } from "@/lib/adult/age";
import { checkSession, createSession, diditConfig, isOfAge } from "@/lib/adult/didit";

const config = { apiKey: "sk_test_x", workflowId: "wf-1", estimateMin: 25 };
const SESSION = "11111111-2222-3333-4444-555555555555";
const now = Date.parse("2027-01-10T00:00:00Z");
const decision = (change: object = {}) => ({
  status: "Approved",
  workflow_id: "wf-1",
  vendor_data: "n1",
  liveness_checks: [{ age_estimation: 31.5 }],
  ...change,
});
const born = (date: string) => ({ id_verifications: [{ date_of_birth: date }] });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllEnvs());

describe("who counts as an adult", () => {
  it("accepts a high estimate or an adult birth date", () => {
    expect(isOfAge(decision(), config, "n1", now)).toBe(true);
    expect(
      isOfAge(decision({ liveness_checks: [], ...born("2009-01-10") }), config, "n1", now),
    ).toBe(true);
  });

  it.each([
    ["an estimate under the margin", { liveness_checks: [{ age_estimation: 24.9 }] }],
    ["a minor's document, whatever the face", born("2009-01-11")],
    ["no evidence of age at all", { liveness_checks: [] }],
    ["an unreadable estimate", { liveness_checks: [{ age_estimation: "31" }] }],
    ["a declined session", { status: "Declined" }],
    ["a session still in review", { status: "In Review" }],
    ["another workflow", { workflow_id: "wf-2" }],
    ["another browser's session", { vendor_data: "n2" }],
  ])("refuses %s", (_label, change) => {
    expect(isOfAge(decision(change), config, "n1", now)).toBe(false);
  });
});

describe("talking to the service", () => {
  it("creates a session and only sends the visitor to the service's own pages", async () => {
    const send = vi.fn(async () =>
      reply({ session_id: SESSION, url: "https://verify.didit.me/session/a" }, 201),
    );
    expect(await createSession(config, "n1", "http://localhost/r", send)).toEqual({
      sessionId: SESSION,
      url: "https://verify.didit.me/session/a",
    });
    const [address, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).toBe("https://verification.didit.me/v3/session/");
    expect(JSON.parse(init.body as string)).toMatchObject({
      workflow_id: "wf-1",
      vendor_data: "n1",
    });

    const elsewhere = async () => reply({ session_id: SESSION, url: "https://example.com/x" });
    await expect(createSession(config, "n1", "http://localhost/r", elsewhere)).rejects.toThrow();
  });

  it("reads the decision, then asks for the images to be erased", async () => {
    const send = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === "DELETE" ? reply({}) : reply(decision()),
    );
    expect(await checkSession(config, SESSION, "n1", send)).toBe(true);
    expect(send.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual([
      `GET https://verification.didit.me/v3/session/${SESSION}/decision/`,
      `DELETE https://verification.didit.me/v3/session/${SESSION}/delete/`,
    ]);
  });

  it("fails closed, without repeating what the service answered", async () => {
    const send = async () => reply({ detail: "dado pessoal" }, 500);
    await expect(checkSession(config, SESSION, "n1", send)).rejects.toThrow(
      /^Age verification service answered 500\.$/,
    );
  });

  it("needs its settings, and never an estimate margin under 18", () => {
    expect(() => diditConfig({})).toThrow();
    const env = { ADULT_DIDIT_API_KEY: "k", ADULT_DIDIT_WORKFLOW_ID: "w" };
    expect(diditConfig(env).estimateMin).toBe(25);
    expect(() => diditConfig({ ...env, ADULT_AGE_ESTIMATE_MIN: "17" })).toThrow();
    expect(() => diditConfig({ ...env, ADULT_AGE_ESTIMATE_MIN: "x" })).toThrow();
  });

  it("counts as verification only with a live key", () => {
    vi.stubEnv("ADULT_DIDIT_API_KEY", "sk_test_abc");
    expect(ageProvider("didit").assurance).toBe("test");
    vi.stubEnv("ADULT_DIDIT_API_KEY", "sem-prefixo");
    expect(ageProvider("didit").assurance).toBe("test");
    vi.stubEnv("ADULT_DIDIT_API_KEY", "sk_live_abc");
    expect(ageProvider("didit").assurance).toBe("verified");
  });
});

describe("pending check", () => {
  const value = { sessionId: SESSION, nonce: "n1", next: "/adultos" };

  it("is bound to our signature and expires", () => {
    const sealed = sealPending(value, 0);
    expect(openPending(sealed, 1000)).toMatchObject(value);
    expect(openPending(sealed, 31 * 60 * 1000)).toBeNull();
    for (const forged of [undefined, "", "a.b", `x${sealed}`, `${sealed}x`]) {
      expect(openPending(forged, 1000)).toBeNull();
    }
  });
});

describe("notice of a grave report", () => {
  const report = { priority: 1, protocol: "AB12", slug: "exemplo-01", reason: "minor" as const };
  const env = { ADULT_ALERT_BOT_TOKEN: "segredo", ADULT_ALERT_CHAT_ID: "1" };

  it("is for priorities 1 to 3", () => {
    expect([1, 2, 3, 4, 5, 6].filter((priority) => needsAlert({ priority }))).toEqual([1, 2, 3]);
  });

  it("sends the protocol and the entry, nothing the person wrote", async () => {
    const send = vi.fn(async () => reply({ ok: true }));
    const full = { ...report, details: "relato", contact: "a@example.com" };
    expect(await sendAlert(full, env, send)).toBe(true);
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toContain("AB12");
    expect(init.body).not.toMatch(/relato|a@example/);
  });

  it("reports failure without throwing and without logging the token", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = async (url: unknown) => {
      throw new Error(String(url));
    };
    expect(await sendAlert(report, env, broken)).toBe(false);
    expect(await sendAlert(report, env, async () => reply({}, 401))).toBe(false);
    expect(await sendAlert(report, {}, broken)).toBe(false);
    expect(JSON.stringify(log.mock.calls)).not.toContain("segredo");
    log.mockRestore();
  });
});

describe("backup", () => {
  it("opens only with the same passphrase and an unchanged file", () => {
    const sealed = seal(Buffer.from("relato"), "uma-frase-bem-longa");
    expect(sealed.includes("relato")).toBe(false);
    expect(open(sealed, "uma-frase-bem-longa").toString()).toBe("relato");
    expect(() => open(sealed, "outra-frase-bem-longa")).toThrow();
    const changed = Buffer.from(sealed);
    changed[changed.length - 1]! ^= 1;
    expect(() => open(changed, "uma-frase-bem-longa")).toThrow();
    expect(() => seal(Buffer.from("x"), "curta")).toThrow();
  });

  it("gives pg_dump the password through the environment", () => {
    expect(pgEnvironment("postgres://u:p%40ss@h:6543/db?sslmode=require")).toEqual({
      PGHOST: "h",
      PGPORT: "6543",
      PGUSER: "u",
      PGPASSWORD: "p@ss",
      PGDATABASE: "db",
      PGSSLMODE: "require",
    });
  });
});
