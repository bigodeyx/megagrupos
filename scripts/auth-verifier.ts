import { existsSync } from "node:fs";
import { parseKey } from "../src/auth/secret-box.ts";
import { assertDistinctSecrets, forbiddenForVerifier } from "../src/auth-verifier/environment.ts";

// The verifier process. It reads ONLY .env.auth-verifier.local (git-ignored) and the real
// environment, never .env.local: its secrets (database login of megagrupos_auth_verifier, TOTP key,
// channel secret) must not live where the web application can read them. See
// docs/STAGE-5-S2-PROPOSAL.md, section 4.
const FILE = ".env.auth-verifier.local";
if (existsSync(FILE)) process.loadEnvFile(FILE);

// The verifier must not hold anything of the operator, the administrative application, the anchor
// processes or the public site. Only names are printed, never values.
const forbidden = forbiddenForVerifier(process.env);
if (forbidden.length > 0) {
  console.error(
    `Refusing to start: these variables belong to other processes and must be unset: ${forbidden.join(", ")}`,
  );
  process.exit(1);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
  return value;
}

const totpKey = parseKey(process.env.AUTH_TOTP_KEY, "AUTH_TOTP_KEY");
const channelSecret = parseKey(process.env.AUTH_CHANNEL_SECRET, "AUTH_CHANNEL_SECRET");
assertDistinctSecrets(totpKey, channelSecret);

// Loaded only now: a refused start reads no database or WebAuthn code, and answers quickly.
const { Pool } = await import("pg");
const { createAuthVerifier } = await import("../src/auth-verifier/service.ts");
const { createVerifierServer, listenInternal } = await import("../src/auth-verifier/server.ts");

const pool = new Pool({ connectionString: required("DATABASE_URL_AUTH_VERIFIER"), max: 5 });
pool.on("error", (error) => console.error("Unexpected PostgreSQL pool error:", error.message));

const service = createAuthVerifier({
  pool,
  rpId: required("WEBAUTHN_RP_ID"),
  rpName: process.env.WEBAUTHN_RP_NAME?.trim() || "MegaGrupos",
  origins: required("WEBAUTHN_ORIGINS")
    .split(",")
    .map((origin) => origin.trim()),
  totpKey,
  issuer: "MegaGrupos",
});
const server = createVerifierServer({ service, channelSecret });
await listenInternal(server, required("AUTH_VERIFIER_LISTEN"));
console.log("auth verifier listening (internal channel only)");
const stop = async () => {
  server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
