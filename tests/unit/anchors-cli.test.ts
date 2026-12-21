import { describe, expect, it } from "vitest";
import { AnchorCliError, parseVerifyAnchorsArgs } from "../../src/db/anchors-cli.ts";

const REAL = "megagrupos_dev";
const TEST_DB = "megagrupos_test_0123456789abcdef";
const HASH = "a".repeat(64);
const env: Record<string, string | undefined> = {
  ANCHOR_SINK_DIR: "/p",
  ANCHOR_WITNESS_DIR: "/w",
  ANCHOR_PUBLIC_KEYS_FILE: "/k",
};
const good = ["--expected-anchor-no", "3", "--expected-anchor-hash", HASH];
const fails = (argv: string[], e = env, db = REAL) =>
  expect(() => parseVerifyAnchorsArgs(argv, e, db)).toThrow(AnchorCliError);

describe("db:verify-anchors argument rules (fail-closed)", () => {
  it("accepts the full operational set", () => {
    const config = parseVerifyAnchorsArgs(good, env, REAL);
    expect(config.expected).toEqual({ anchorNo: 3, anchorHash: HASH });
    expect(config.witnessDir).toBe("/w");
    expect(config.syntheticTestMode).toBe(false);
  });
  it("refuses a missing independent reference, or only one of the two values", () => {
    fails([]);
    fails(["--expected-anchor-no", "3"]);
    fails(["--expected-anchor-hash", HASH]);
  });
  it("refuses invalid numbers and hashes", () => {
    for (const no of ["0", "-1", "1.5", "abc", "", "01", "99999999999"]) {
      fails(["--expected-anchor-no", no, "--expected-anchor-hash", HASH]);
    }
    for (const hash of ["abc", "A".repeat(64), "g".repeat(64), "a".repeat(63), ""]) {
      fails(["--expected-anchor-no", "3", "--expected-anchor-hash", hash]);
    }
    fails(["--expected-anchor-no", "--expected-anchor-hash", HASH]);
  });
  it("refuses to run without the witness store, and cannot waive it outside the test mode", () => {
    fails(good, { ...env, ANCHOR_WITNESS_DIR: "" });
    fails(good, { ANCHOR_SINK_DIR: "/p", ANCHOR_PUBLIC_KEYS_FILE: "/k" });
    fails([...good, "--allow-single-store"], { ...env, ANCHOR_WITNESS_DIR: "" });
    fails([...good, "--allow-single-store"]);
    fails([...good, "--synthetic-test-mode"]); // real database name
    fails([...good, "--synthetic-test-mode", "--allow-single-store"], {
      ...env,
      ANCHOR_WITNESS_DIR: "",
    });
    fails(["--unknown", ...good]);
  });
  it("requires the stores and keys even in test mode", () => {
    fails(["--synthetic-test-mode"], { ANCHOR_WITNESS_DIR: "/w" }, TEST_DB);
  });
  it("the synthetic mode exists, but only for disposable test databases", () => {
    const relaxed = parseVerifyAnchorsArgs(
      ["--synthetic-test-mode", "--allow-single-store"],
      { ANCHOR_SINK_DIR: "/p", ANCHOR_PUBLIC_KEYS_FILE: "/k" },
      TEST_DB,
    );
    expect(relaxed.expected).toBeUndefined();
    expect(relaxed.allowSingleStore).toBe(true);
    // a half reference is invalid even in test mode
    fails(["--synthetic-test-mode", "--expected-anchor-no", "1"], env, TEST_DB);
    fails(["--synthetic-test-mode"], env, "megagrupos_test_short");
  });
});
