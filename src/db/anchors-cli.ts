// Argument rules of `db:verify-anchors`, kept pure so they can be tested without a database.
//
// OPERATIONAL mode (the default) is fail-closed: it needs the owner's independent reference
// (--expected-anchor-no AND --expected-anchor-hash, both valid), a primary store AND a witness store.
// Nothing can waive these in operational mode. The only relaxation is the explicit
// --synthetic-test-mode flag, which is accepted ONLY when the database in the URL is a disposable
// test database (megagrupos_test_<16 hex>), so it can never relax a check on a real database.

const TEST_DATABASE = /^megagrupos_test_[a-f0-9]{16}$/;
const HASH = /^[0-9a-f]{64}$/;

export class AnchorCliError extends Error {}

export interface VerifyAnchorsConfig {
  sinkDir: string;
  witnessDir?: string;
  keysFile: string;
  expected?: { anchorNo: number; anchorHash: string };
  syntheticTestMode: boolean;
  allowSingleStore: boolean;
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? "" : value;
}

export function parseVerifyAnchorsArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  databaseName: string,
): VerifyAnchorsConfig {
  const known = new Set([
    "--expected-anchor-no",
    "--expected-anchor-hash",
    "--synthetic-test-mode",
    "--allow-single-store",
  ]);
  for (const arg of argv.filter((a) => a.startsWith("--"))) {
    if (!known.has(arg)) throw new AnchorCliError(`unknown option ${arg}`);
  }
  const synthetic = argv.includes("--synthetic-test-mode");
  const single = argv.includes("--allow-single-store");
  if (synthetic && !TEST_DATABASE.test(databaseName)) {
    throw new AnchorCliError(
      "--synthetic-test-mode is only accepted for disposable test databases (megagrupos_test_<16 hex>)",
    );
  }
  if (single && !synthetic) {
    throw new AnchorCliError(
      "--allow-single-store is only accepted together with --synthetic-test-mode",
    );
  }

  const sinkDir = env.ANCHOR_SINK_DIR?.trim();
  const keysFile = env.ANCHOR_PUBLIC_KEYS_FILE?.trim();
  if (!sinkDir || !keysFile) {
    throw new AnchorCliError("ANCHOR_SINK_DIR and ANCHOR_PUBLIC_KEYS_FILE are required");
  }
  const witnessDir = env.ANCHOR_WITNESS_DIR?.trim() || undefined;
  if (!witnessDir && !(synthetic && single)) {
    throw new AnchorCliError(
      "ANCHOR_WITNESS_DIR is required: the verification needs the primary store and a witness store",
    );
  }

  const noText = option(argv, "--expected-anchor-no");
  const hashText = option(argv, "--expected-anchor-hash");
  let expected: VerifyAnchorsConfig["expected"];
  if (noText === undefined && hashText === undefined) {
    if (!synthetic) {
      throw new AnchorCliError(
        "--expected-anchor-no and --expected-anchor-hash are required (the owner's independent record of the last anchor)",
      );
    }
  } else if (noText === undefined || hashText === undefined) {
    throw new AnchorCliError(
      "--expected-anchor-no and --expected-anchor-hash must be given together",
    );
  } else {
    if (!/^[1-9][0-9]{0,9}$/.test(noText)) {
      throw new AnchorCliError("--expected-anchor-no must be a positive integer");
    }
    if (!HASH.test(hashText)) {
      throw new AnchorCliError(
        "--expected-anchor-hash must be 64 lowercase hexadecimal characters",
      );
    }
    expected = { anchorNo: Number(noText), anchorHash: hashText };
  }
  return {
    sinkDir,
    witnessDir,
    keysFile,
    expected,
    syntheticTestMode: synthetic,
    allowSingleStore: single,
  };
}
