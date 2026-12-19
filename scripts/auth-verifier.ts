import { existsSync } from "node:fs";
import { Pool } from "pg";
import { parseKey } from "../src/auth/secret-box.ts";
import { createAuthVerifier } from "../src/auth-verifier/service.ts";
import { createVerifierServer, listenInternal } from "../src/auth-verifier/server.ts";

// The verifier process. It reads ONLY .env.auth-verifier.local (git-ignored) and the real
// environment, never .env.local: its secrets (database login of megagrupos_auth_verifier, TOTP key,
// channel secret) must not live where the web application can read them. See
// docs/STAGE-5-S2-PROPOSAL.md, section 4.
const FILE = ".env.auth-verifier.local";
if (existsSync(FILE)) process.loadEnvFile(FILE);

// The verifier must not hold the web application's or the owner's credentials.
for (const forbidden of ["DATABASE_URL", "DATABASE_URL_APP", "DATABASE_ADMIN_URL"]) {
  if (process.env[forbidden]) {
    console.error(
      `Refusing to start: ${forbidden} is set. The verifier only uses DATABASE_URL_AUTH_VERIFIER.`,
    );
    process.exit(1);
  }
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
  return value;
}

const pool = new Pool({ connectionString: required("DATABASE_URL_AUTH_VERIFIER"), max: 5 });
pool.on("error", (error) => console.error("Unexpected PostgreSQL pool error:", error.message));

const service = createAuthVerifier({
  pool,
  rpId: required("WEBAUTHN_RP_ID"),
  rpName: process.env.WEBAUTHN_RP_NAME?.trim() || "MegaGrupos",
  origins: required("WEBAUTHN_ORIGINS")
    .split(",")
    .map((origin) => origin.trim()),
  totpKey: parseKey(process.env.AUTH_TOTP_KEY, "AUTH_TOTP_KEY"),
  issuer: "MegaGrupos",
});
const server = createVerifierServer({
  service,
  channelSecret: parseKey(process.env.AUTH_CHANNEL_SECRET, "AUTH_CHANNEL_SECRET"),
});
await listenInternal(server, required("AUTH_VERIFIER_LISTEN"));
console.log("auth verifier listening (internal channel only)");
const stop = async () => {
  server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
