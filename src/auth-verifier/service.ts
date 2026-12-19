import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Pool } from "pg";
import { openSecret, sealSecret } from "../auth/secret-box.ts";
import {
  generateRecoveryCodes,
  generateToken,
  hashRecoveryCode,
  hashToken,
  isTokenShape,
  newChallenge,
} from "../auth/tokens.ts";
import { generateTotpSecret, otpauthUri, base32Encode, verifyTotp } from "../auth/totp.ts";

/**
 * The verifier: the only code that checks WebAuthn signatures and TOTP codes and asks the database
 * to issue a session. It runs as its own process with its own database login
 * (megagrupos_auth_verifier), its own TOTP key and its own channel secret; the web application holds
 * none of them. Everything the caller supplies is data to be checked: nothing here trusts a user
 * id, a level, an origin or a relying party coming from the request. Those come from this
 * process's configuration and from the database.
 *
 * Rejections are uniform ({ ok: false }): the caller (and an attacker behind it) cannot tell an
 * unknown account from a wrong code or a bad signature.
 */
export interface VerifierConfig {
  /** A pool that authenticates as megagrupos_auth_verifier. */
  pool: Pool;
  rpId: string;
  rpName: string;
  /** Exact origins accepted for WebAuthn (https://..., or http://localhost in development). */
  origins: string[];
  /** 32-byte AES key for the TOTP secrets. */
  totpKey: Buffer;
  issuer: string;
  /** Test hook. */
  now?: () => number;
}

export type Rejected = { ok: false };
export type Ok<T> = { ok: true } & T;

const REJECTED: Rejected = { ok: false };

interface ClientData {
  type?: string;
  challenge?: string;
}

function parseClientData(response: { response?: { clientDataJSON?: unknown } }): ClientData | null {
  try {
    const raw = response?.response?.clientDataJSON;
    if (typeof raw !== "string" || raw.length > 4096) return null;
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ClientData) : null;
  } catch {
    return null;
  }
}

function challengeBytes(clientData: ClientData | null, type: string): Buffer | null {
  if (!clientData || clientData.type !== type || typeof clientData.challenge !== "string") {
    return null;
  }
  const bytes = Buffer.from(clientData.challenge, "base64url");
  return bytes.length === 32 ? bytes : null;
}

function credentialIdBytes(response: { id?: unknown }): Buffer | null {
  if (typeof response?.id !== "string" || response.id.length > 1400) return null;
  const bytes = Buffer.from(response.id, "base64url");
  return bytes.length >= 16 && bytes.length <= 1023 ? bytes : null;
}

export function createAuthVerifier(config: VerifierConfig) {
  const { pool } = config;
  const now = config.now ?? Date.now;

  async function logRejection(kind: string, userId: number | null, reason: string): Promise<void> {
    try {
      await pool.query("SELECT auth_verifier_log_rejection($1, $2, $3)", [kind, userId, reason]);
    } catch {
      // The log is best effort; a failure to log must never turn a rejection into an acceptance.
    }
  }

  /** Spends the challenge in its own committed statement, before any verification is attempted. */
  async function consume(
    challenge: Buffer,
    purpose: string,
  ): Promise<{ id: string; sessionId: string | null } | null> {
    const result = await pool.query<{ out_id: string; out_session_id: string | null }>(
      "SELECT * FROM auth_verifier_consume_challenge($1, $2)",
      [challenge, purpose],
    );
    const row = result.rows[0];
    return row ? { id: row.out_id, sessionId: row.out_session_id } : null;
  }

  async function issue(
    purpose: "login" | "registration" | "reauth",
    sessionToken: string | null,
  ): Promise<{ challenge: Buffer; id: string } | null> {
    const challenge = newChallenge();
    const result = await pool.query<{ id: string | null }>(
      "SELECT auth_verifier_issue_challenge($1, $2, NULL, $3) AS id",
      [challenge, purpose, sessionToken ? hashToken(sessionToken) : null],
    );
    const id = result.rows[0]?.id;
    return id ? { challenge, id } : null;
  }

  async function sessionInfo(sessionToken: unknown) {
    if (!isTokenShape(sessionToken)) return null;
    const result = await pool.query<{
      out_user_id: string;
      out_email: string;
      out_display_name: string;
      out_aal: number;
      out_recently_reauthenticated: boolean;
      out_credential_ids: Buffer[];
    }>("SELECT * FROM auth_verifier_session_info($1)", [hashToken(sessionToken)]);
    const row = result.rows[0];
    return row
      ? {
          userId: Number(row.out_user_id),
          email: row.out_email,
          displayName: row.out_display_name,
          aal: row.out_aal,
          recentlyReauthenticated: row.out_recently_reauthenticated,
          credentialIds: row.out_credential_ids,
        }
      : null;
  }

  async function getCredential(id: Buffer) {
    const result = await pool.query<{
      out_id: string;
      out_user_id: string;
      out_public_key: Buffer;
      out_sign_count: string;
      out_transports: string[];
      out_usable: boolean;
      out_user_state: string;
    }>("SELECT * FROM auth_verifier_get_credential($1)", [id]);
    return result.rows[0] ?? null;
  }

  /**
   * Verifies a WebAuthn assertion with the signature check done HERE. The stored counter is given to
   * the library as 0 on purpose: the database is the authority on counters (strictly increasing, or
   * zero both before and after) and blocks a credential whose counter goes backwards, which the
   * library would only reject without recording anything.
   */
  async function verifyAssertion(
    response: AuthenticationResponseJSON,
    challenge: Buffer,
    credentialRow: NonNullable<Awaited<ReturnType<typeof getCredential>>>,
  ) {
    try {
      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.toString("base64url"),
        expectedOrigin: config.origins,
        expectedRPID: config.rpId,
        requireUserVerification: true,
        credential: {
          id: response.id,
          publicKey: new Uint8Array(credentialRow.out_public_key),
          counter: 0,
          transports: credentialRow.out_transports as never,
        },
      });
      if (!verification.verified || !verification.authenticationInfo.userVerified) return null;
      return verification.authenticationInfo;
    } catch {
      return null;
    }
  }

  return {
    /** Anonymous login options: any registered passkey (discoverable credentials). */
    async beginLogin() {
      const issued = await issue("login", null);
      if (!issued) return REJECTED;
      const options = await generateAuthenticationOptions({
        rpID: config.rpId,
        userVerification: "required",
        challenge: new Uint8Array(issued.challenge),
      });
      return { ok: true as const, options };
    },

    async finishLogin(
      response: AuthenticationResponseJSON,
    ): Promise<Ok<{ token: string }> | Rejected> {
      const challenge = challengeBytes(parseClientData(response), "webauthn.get");
      const credentialId = credentialIdBytes(response);
      if (!challenge || !credentialId) return REJECTED;
      const consumed = await consume(challenge, "login");
      if (!consumed) return REJECTED;
      const credential = await getCredential(credentialId);
      if (!credential || !credential.out_usable) {
        await logRejection(
          "login_rejected",
          credential ? Number(credential.out_user_id) : null,
          "credential",
        );
        return REJECTED;
      }
      const info = await verifyAssertion(response, challenge, credential);
      if (!info) {
        await logRejection("verification_failed", Number(credential.out_user_id), "assertion");
        return REJECTED;
      }
      const token = generateToken();
      const result = await pool.query<{ out_status: string }>(
        "SELECT * FROM auth_verifier_complete_login($1, $2, $3, $4, $5, $6)",
        [
          consumed.id,
          credential.out_id,
          info.userVerified,
          info.origin,
          info.newCounter,
          hashToken(token),
        ],
      );
      return result.rows[0]?.out_status === "ok" ? { ok: true, token } : REJECTED;
    },

    async beginRegistration(sessionToken: unknown) {
      const info = await sessionInfo(sessionToken);
      if (!info || !isTokenShape(sessionToken)) return REJECTED;
      const issued = await issue("registration", sessionToken);
      if (!issued) return REJECTED;
      const options = await generateRegistrationOptions({
        rpName: config.rpName,
        rpID: config.rpId,
        userName: info.email,
        userDisplayName: info.displayName,
        userID: new TextEncoder().encode(String(info.userId)),
        challenge: new Uint8Array(issued.challenge),
        attestationType: "none",
        excludeCredentials: info.credentialIds.map((id) => ({
          id: Buffer.from(id).toString("base64url"),
        })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      return { ok: true as const, options };
    },

    async finishRegistration(
      sessionToken: unknown,
      response: RegistrationResponseJSON,
      label: string,
    ): Promise<Ok<{ userState: string }> | Rejected> {
      if (!isTokenShape(sessionToken) || typeof label !== "string") return REJECTED;
      const challenge = challengeBytes(parseClientData(response), "webauthn.create");
      if (!challenge) return REJECTED;
      const consumed = await consume(challenge, "registration");
      if (!consumed) return REJECTED;
      let verified;
      try {
        verified = await verifyRegistrationResponse({
          response,
          expectedChallenge: challenge.toString("base64url"),
          expectedOrigin: config.origins,
          expectedRPID: config.rpId,
          requireUserVerification: true,
        });
      } catch {
        verified = null;
      }
      if (!verified?.verified || !verified.registrationInfo.userVerified) {
        await logRejection("registration_rejected", null, "attestation");
        return REJECTED;
      }
      const registration = verified.registrationInfo;
      const result = await pool.query<{ out_status: string; out_user_state: string | null }>(
        "SELECT * FROM auth_verifier_complete_registration($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        [
          consumed.id,
          hashToken(sessionToken),
          Buffer.from(registration.credential.id, "base64url"),
          Buffer.from(registration.credential.publicKey),
          registration.credential.counter,
          registration.credential.transports ?? [],
          registration.credentialDeviceType,
          registration.credentialBackedUp,
          registration.userVerified,
          registration.origin,
          label.trim().slice(0, 100) || "passkey",
        ],
      );
      const row = result.rows[0];
      return row?.out_status === "ok"
        ? { ok: true, userState: row.out_user_state ?? "" }
        : REJECTED;
    },

    async beginReauthentication(sessionToken: unknown) {
      const info = await sessionInfo(sessionToken);
      if (!info || info.aal !== 2 || !isTokenShape(sessionToken)) return REJECTED;
      const issued = await issue("reauth", sessionToken);
      if (!issued) return REJECTED;
      const options = await generateAuthenticationOptions({
        rpID: config.rpId,
        userVerification: "required",
        challenge: new Uint8Array(issued.challenge),
        allowCredentials: info.credentialIds.map((id) => ({
          id: Buffer.from(id).toString("base64url"),
        })),
      });
      return { ok: true as const, options };
    },

    async finishReauthentication(
      sessionToken: unknown,
      response: AuthenticationResponseJSON,
    ): Promise<Ok<object> | Rejected> {
      if (!isTokenShape(sessionToken)) return REJECTED;
      const challenge = challengeBytes(parseClientData(response), "webauthn.get");
      const credentialId = credentialIdBytes(response);
      if (!challenge || !credentialId) return REJECTED;
      const consumed = await consume(challenge, "reauth");
      if (!consumed) return REJECTED;
      const credential = await getCredential(credentialId);
      if (!credential || !credential.out_usable) return REJECTED;
      const info = await verifyAssertion(response, challenge, credential);
      if (!info) {
        await logRejection(
          "verification_failed",
          Number(credential.out_user_id),
          "reauthentication",
        );
        return REJECTED;
      }
      const result = await pool.query<{ out_status: string }>(
        "SELECT * FROM auth_verifier_complete_reauth($1, $2, $3, $4, $5, $6)",
        [
          consumed.id,
          hashToken(sessionToken),
          credential.out_id,
          info.userVerified,
          info.origin,
          info.newCounter,
        ],
      );
      return result.rows[0]?.out_status === "ok" ? { ok: true } : REJECTED;
    },

    /** An invitation opens a limited (level 1) session, good only to enroll credentials. */
    async redeemInvitation(invitationToken: unknown): Promise<Ok<{ token: string }> | Rejected> {
      if (!isTokenShape(invitationToken)) return REJECTED;
      const token = generateToken();
      const result = await pool.query<{ out_status: string }>(
        "SELECT * FROM auth_verifier_redeem_invitation($1, $2)",
        [hashToken(invitationToken), hashToken(token)],
      );
      return result.rows[0]?.out_status === "ok" ? { ok: true, token } : REJECTED;
    },

    async beginTotp(
      sessionToken: unknown,
    ): Promise<Ok<{ secret: string; uri: string }> | Rejected> {
      const info = await sessionInfo(sessionToken);
      if (!info || !isTokenShape(sessionToken)) return REJECTED;
      const secret = generateTotpSecret();
      const stored = await pool.query<{ ok: boolean }>(
        "SELECT auth_verifier_begin_totp($1, $2) AS ok",
        [hashToken(sessionToken), sealSecret(config.totpKey, secret)],
      );
      if (stored.rows[0]?.ok !== true) return REJECTED;
      return {
        ok: true,
        secret: base32Encode(secret),
        uri: otpauthUri(secret, info.email, config.issuer),
      };
    },

    async confirmTotp(sessionToken: unknown, code: unknown): Promise<Ok<object> | Rejected> {
      const info = await sessionInfo(sessionToken);
      if (!info || !isTokenShape(sessionToken) || typeof code !== "string") return REJECTED;
      const factor = await pool.query<{
        out_secret_enc: Buffer;
        out_last_step: string;
        out_confirmed: boolean;
      }>("SELECT * FROM auth_verifier_session_totp($1)", [hashToken(sessionToken)]);
      const row = factor.rows[0];
      if (!row || row.out_confirmed) return REJECTED;
      const step = verifyTotp(
        openSecret(config.totpKey, row.out_secret_enc),
        code,
        now(),
        Number(row.out_last_step),
      );
      if (step === null) {
        await logRejection("totp_rejected", info.userId, "enrollment_code");
        return REJECTED;
      }
      const result = await pool.query<{ status: string }>(
        "SELECT auth_verifier_confirm_totp($1, $2) AS status",
        [hashToken(sessionToken), step],
      );
      return result.rows[0]?.status === "ok" ? { ok: true } : REJECTED;
    },

    /**
     * Fallback for a lost device: TOTP gives a LIMITED level-1 session, never a privileged one.
     * An unknown email, a wrong code and a locked account all look the same to the caller.
     */
    async loginWithTotp(email: unknown, code: unknown): Promise<Ok<{ token: string }> | Rejected> {
      if (typeof email !== "string" || typeof code !== "string") return REJECTED;
      const user = await pool.query<{ out_id: string; out_state: string; out_locked: boolean }>(
        "SELECT * FROM auth_verifier_find_user($1)",
        [email],
      );
      const found = user.rows[0];
      if (!found || found.out_state !== "active" || found.out_locked) return REJECTED;
      const userId = Number(found.out_id);
      const factor = await pool.query<{ out_secret_enc: Buffer; out_last_step: string }>(
        "SELECT * FROM auth_verifier_user_totp($1)",
        [userId],
      );
      const row = factor.rows[0];
      if (!row) return REJECTED;
      const step = verifyTotp(
        openSecret(config.totpKey, row.out_secret_enc),
        code,
        now(),
        Number(row.out_last_step),
      );
      if (step === null) {
        await logRejection("totp_rejected", userId, "code");
        return REJECTED;
      }
      const token = generateToken();
      const result = await pool.query<{ out_status: string }>(
        "SELECT * FROM auth_verifier_accept_totp($1, $2, $3)",
        [userId, step, hashToken(token)],
      );
      return result.rows[0]?.out_status === "ok" ? { ok: true, token } : REJECTED;
    },

    async loginWithRecoveryCode(
      email: unknown,
      code: unknown,
    ): Promise<Ok<{ token: string }> | Rejected> {
      if (typeof email !== "string" || typeof code !== "string" || code.length > 64)
        return REJECTED;
      const user = await pool.query<{ out_id: string; out_state: string; out_locked: boolean }>(
        "SELECT * FROM auth_verifier_find_user($1)",
        [email],
      );
      const found = user.rows[0];
      if (!found || found.out_state !== "active" || found.out_locked) return REJECTED;
      const token = generateToken();
      const result = await pool.query<{ out_status: string }>(
        "SELECT * FROM auth_verifier_redeem_recovery_code($1, $2, $3)",
        [Number(found.out_id), hashRecoveryCode(code), hashToken(token)],
      );
      return result.rows[0]?.out_status === "ok" ? { ok: true, token } : REJECTED;
    },

    /** Returns the new codes ONCE; only their hashes are stored. Needs a recent reauthentication. */
    async replaceRecoveryCodes(sessionToken: unknown): Promise<Ok<{ codes: string[] }> | Rejected> {
      if (!isTokenShape(sessionToken)) return REJECTED;
      const { codes, hashes } = generateRecoveryCodes(10);
      const result = await pool.query<{ ok: boolean }>(
        "SELECT auth_verifier_replace_recovery_codes($1, $2) AS ok",
        [hashToken(sessionToken), hashes],
      );
      return result.rows[0]?.ok === true ? { ok: true, codes } : REJECTED;
    },

    async approveRecovery(
      sessionToken: unknown,
      requestId: unknown,
    ): Promise<Ok<object> | Rejected> {
      if (!isTokenShape(sessionToken) || !Number.isSafeInteger(requestId)) return REJECTED;
      const result = await pool.query<{ status: string }>(
        "SELECT auth_verifier_approve_recovery($1, $2) AS status",
        [hashToken(sessionToken), requestId],
      );
      return result.rows[0]?.status === "ok" ? { ok: true } : REJECTED;
    },

    async cancelRecovery(
      sessionToken: unknown,
      requestId: unknown,
    ): Promise<Ok<object> | Rejected> {
      if (!isTokenShape(sessionToken) || !Number.isSafeInteger(requestId)) return REJECTED;
      const result = await pool.query<{ status: string }>(
        "SELECT auth_verifier_cancel_recovery($1, $2) AS status",
        [hashToken(sessionToken), requestId],
      );
      return result.rows[0]?.status === "ok" ? { ok: true } : REJECTED;
    },

    /** Operator step: returns the enrollment invitation token ONCE (delivered out of band). */
    async completeRecovery(requestId: number): Promise<Ok<{ invitationToken: string }> | Rejected> {
      const invitationToken = generateToken();
      const result = await pool.query<{ status: string }>(
        "SELECT auth_verifier_complete_recovery($1, $2) AS status",
        [requestId, hashToken(invitationToken)],
      );
      return result.rows[0]?.status === "ok" ? { ok: true, invitationToken } : REJECTED;
    },
  };
}

export type AuthVerifier = ReturnType<typeof createAuthVerifier>;
