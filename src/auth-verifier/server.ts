import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NonceCache, verifyRequest } from "../auth/channel.ts";
import type { AuthVerifier } from "./service.ts";

/**
 * The internal HTTP face of the verifier. It listens ONLY on a Unix socket (or a Windows named
 * pipe) or on the loopback interface, never on a public address, and every request must carry a
 * valid signature of the channel secret (see src/auth/channel.ts). No route is reachable from the
 * browser: only the web application's server talks to it, and it forwards the WebAuthn payloads
 * unchanged. The verifier takes nothing about identity from the request body.
 */
const MAX_BODY_BYTES = 64 * 1024;

type Handler = (service: AuthVerifier, body: Record<string, unknown>) => Promise<unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asAny = (value: unknown): any => value;

const ROUTES: Record<string, Handler> = {
  "/login/begin": (s) => s.beginLogin(),
  "/login/finish": (s, b) => s.finishLogin(asAny(b.response)),
  "/register/begin": (s, b) => s.beginRegistration(b.session),
  "/register/finish": (s, b) =>
    s.finishRegistration(b.session, asAny(b.response), String(b.label ?? "")),
  "/reauth/begin": (s, b) => s.beginReauthentication(b.session),
  "/reauth/finish": (s, b) => s.finishReauthentication(b.session, asAny(b.response)),
  "/invitation/redeem": (s, b) => s.redeemInvitation(b.invitation),
  "/totp/begin": (s, b) => s.beginTotp(b.session),
  "/totp/confirm": (s, b) => s.confirmTotp(b.session, b.code),
  "/totp/login": (s, b) => s.loginWithTotp(b.email, b.code),
  "/recovery-code/login": (s, b) => s.loginWithRecoveryCode(b.email, b.code),
  "/recovery-codes/replace": (s, b) => s.replaceRecoveryCodes(b.session),
  "/recovery/approve": (s, b) => s.approveRecovery(b.session, b.request),
  "/recovery/cancel": (s, b) => s.cancelRecovery(b.session, b.request),
};

/** Reads the body, keeping at most MAX_BODY_BYTES; a longer one is drained (not stored) and refused. */
function readBody(request: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks)));
    request.on("error", () => resolve(null));
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

export function createVerifierServer(options: {
  service: AuthVerifier;
  channelSecret: Buffer;
  nonces?: NonceCache;
}): Server {
  const nonces = options.nonces ?? new NonceCache();
  const server = createServer(async (request, response) => {
    try {
      const path = (request.url ?? "").split("?")[0] ?? "";
      const handler = ROUTES[path];
      if (request.method !== "POST" || !handler) return send(response, 404, { ok: false });
      const raw = await readBody(request);
      if (!raw) return send(response, 413, { ok: false });
      // The signature is checked BEFORE the body is parsed or any database work is done.
      const channel = verifyRequest({
        secret: options.channelSecret,
        method: "POST",
        path,
        body: raw,
        headers: request.headers,
        nonces,
      });
      if (!channel.ok) return send(response, 403, { ok: false });
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("shape");
        body = parsed as Record<string, unknown>;
      } catch {
        return send(response, 400, { ok: false });
      }
      const result = (await handler(options.service, body)) as { ok?: boolean };
      return send(
        response,
        result?.ok === true ? 200 : 401,
        result?.ok === true ? result : { ok: false },
      );
    } catch {
      // Never reveal what failed.
      return send(response, 500, { ok: false });
    }
  });
  // A slow or stalled client cannot hold a connection open.
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return server;
}

/** `listen` is a socket path / pipe name, or "127.0.0.1:port". Public addresses are refused. */
export function listenInternal(server: Server, listen: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const hostPort = /^(127\.0\.0\.1|\[::1\]|localhost):(\d{2,5})$/.exec(listen);
    if (hostPort) {
      server.listen(
        {
          host: hostPort[1] === "localhost" ? "127.0.0.1" : hostPort[1],
          port: Number(hostPort[2]),
        },
        resolve,
      );
      return;
    }
    if (/^[A-Za-z0-9.-]+:\d+$/.test(listen)) {
      reject(new Error("the verifier refuses to listen on a non-loopback address"));
      return;
    }
    if (process.platform !== "win32" && existsSync(listen)) unlinkSync(listen);
    server.listen(listen, () => {
      // Owner-only access to the socket (the OS user of the verifier and of the web server differ
      // by design; give the web user access with a group, not with world permissions).
      if (process.platform !== "win32") chmodSync(listen, 0o600);
      resolve();
    });
  });
}
