import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";

/**
 * A software WebAuthn authenticator for tests only: an ephemeral P-256 key, no real device and no
 * real data. It builds the same JSON a browser would send, so the verifier is exercised with real
 * signatures (and with deliberately broken ones).
 */
function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  return Buffer.from([(major << 5) | 25, length >> 8, length & 255]);
}
type Cbor = number | string | Buffer | Map<Cbor, Cbor>;
function cbor(value: Cbor): Buffer {
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  const parts: Buffer[] = [cborHead(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v));
  return Buffer.concat(parts);
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
const b64u = (buffer: Buffer) => buffer.toString("base64url");

export interface AuthenticatorOptions {
  rpId: string;
  origin: string;
}

export function createSyntheticAuthenticator(options: AuthenticatorOptions) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = randomBytes(32);
  const coseKey = cbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]),
  );
  let counter = 0;

  function sign(authData: Buffer, clientDataJSON: Buffer, corrupt = false): string {
    const signer = createSign("SHA256");
    signer.update(Buffer.concat([authData, sha256(clientDataJSON)]));
    const signature = signer.sign(privateKey);
    if (corrupt) signature[signature.length - 1] = signature[signature.length - 1]! ^ 0xff;
    return b64u(signature);
  }

  return {
    id: b64u(credentialId),
    credentialId,
    setCounter(value: number) {
      counter = value;
    },
    /** The JSON a browser returns for navigator.credentials.create(). */
    register(
      challenge: string,
      overrides: { origin?: string; rpId?: string; userVerified?: boolean } = {},
    ) {
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: "webauthn.create",
          challenge,
          origin: overrides.origin ?? options.origin,
          crossOrigin: false,
        }),
      );
      const flags = 0x01 | 0x40 | (overrides.userVerified === false ? 0 : 0x04);
      const counterBytes = Buffer.alloc(4);
      counterBytes.writeUInt32BE(counter);
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        sha256(overrides.rpId ?? options.rpId),
        Buffer.from([flags]),
        counterBytes,
        Buffer.alloc(16),
        idLength,
        credentialId,
        coseKey,
      ]);
      const attestationObject = cbor(
        new Map<Cbor, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      );
      return {
        id: b64u(credentialId),
        rawId: b64u(credentialId),
        type: "public-key" as const,
        response: {
          clientDataJSON: b64u(clientDataJSON),
          attestationObject: b64u(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform" as const,
      };
    },
    /** The JSON a browser returns for navigator.credentials.get(). Counter is the reported value. */
    assert(
      challenge: string,
      overrides: {
        origin?: string;
        rpId?: string;
        userVerified?: boolean;
        counter?: number;
        badSignature?: boolean;
        type?: string;
      } = {},
    ) {
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: overrides.type ?? "webauthn.get",
          challenge,
          origin: overrides.origin ?? options.origin,
          crossOrigin: false,
        }),
      );
      const reported = overrides.counter ?? counter;
      const counterBytes = Buffer.alloc(4);
      counterBytes.writeUInt32BE(reported);
      const authData = Buffer.concat([
        sha256(overrides.rpId ?? options.rpId),
        Buffer.from([0x01 | (overrides.userVerified === false ? 0 : 0x04)]),
        counterBytes,
      ]);
      return {
        id: b64u(credentialId),
        rawId: b64u(credentialId),
        type: "public-key" as const,
        response: {
          clientDataJSON: b64u(clientDataJSON),
          authenticatorData: b64u(authData),
          signature: sign(authData, clientDataJSON, overrides.badSignature),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform" as const,
      };
    },
  };
}
