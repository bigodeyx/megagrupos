import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { NonceCache, verifyRequest } from "../auth/channel.ts";
import {
  createSlotGate,
  DeadlineExceededError,
  RESTRICTED_ROUTES,
  runAsRequest,
  VERIFIER_LIMITS,
  type RequestContext,
  type VerifierLimits,
} from "./gate.ts";
import type { AuthVerifier } from "./service.ts";

/**
 * The internal HTTP face of the verifier. It listens ONLY on a Unix socket (or a Windows named
 * pipe) or on the loopback interface, never on a public address, and every request must carry a
 * valid signature of the channel secret (see src/auth/channel.ts). No route is reachable from the
 * browser: only the web application's server talks to it, and it forwards the WebAuthn payloads
 * unchanged. The verifier takes nothing about identity from the request body.
 */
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
};

/** Collects a body whose declared length was already checked; null when it did not arrive whole. */
function readBody(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    request.on("end", () => resolve(size <= limit ? Buffer.concat(chunks) : null));
    request.on("error", () => resolve(null));
    request.on("close", () => {
      if (!request.complete) resolve(null);
    });
  });
}

/** The status that refuses a request from its headers alone, or null when the body may be read. */
function framingRefusal(request: IncomingMessage, limit: number): number | null {
  if (request.headers["transfer-encoding"] !== undefined) return 400;
  const length = request.headers["content-length"];
  if (length === undefined) return 411;
  if (!/^[0-9]+$/.test(length)) return 400;
  return Number(length) > limit ? 413 : null;
}

/** One request per connection; a second answer to the same request is silently dropped. */
function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.destroyed) return;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    connection: "close",
  });
  response.end(text);
}

/** Error class or database code only: never a message, which could carry a value. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : "unknown";
}

export type VerifierServer = Server & {
  /** Requests whose work has not ended (running or queued), answered or not. */
  pendingRequests(): number;
};

/**
 * Status codes after the signature is accepted (docs/STAGE-5-S5-VERIFIER-HARDENING.md, 3.1.1):
 * 503: no database command was sent; 500 or 504: at least one was, so the outcome is UNKNOWN and the
 * caller must not repeat the operation by itself. A timeout cancels nothing.
 */
export function createVerifierServer(options: {
  service: AuthVerifier;
  channelSecret: Buffer;
  nonces?: NonceCache;
  /** Test hook; production uses VERIFIER_LIMITS. */
  limits?: Partial<VerifierLimits>;
  /** Test hook: monotonic clock, the same one the gated database uses. */
  now?: () => number;
  report?: (event: string) => void;
}): VerifierServer {
  const nonces = options.nonces ?? new NonceCache();
  const limits: VerifierLimits = { ...VERIFIER_LIMITS, ...options.limits };
  const now = options.now ?? (() => performance.now());
  const report = options.report ?? ((event: string) => console.error(`verifier: ${event}`));
  const gate = createSlotGate(limits);
  // /totp/login requests admitted and not yet answered (the answer waits for its fixed instant).
  let totpPending = 0;

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = now();
    const path = (request.url ?? "").split("?")[0] ?? "";
    const handler = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
    if (request.method !== "POST" || !handler) return send(response, 404, { ok: false });
    const refusal = framingRefusal(request, limits.maxBodyBytes);
    if (refusal !== null) return send(response, refusal, { ok: false });
    const raw = await readBody(request, limits.maxBodyBytes);
    if (!raw) return send(response, 400, { ok: false });
    // The signature is checked BEFORE the body is parsed, a slot is taken or any database work.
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
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
      body = parsed as Record<string, unknown>;
    } catch {
      return send(response, 400, { ok: false });
    }
    const fixedTime = path === "/totp/login";
    if (fixedTime) {
      if (totpPending >= limits.maxPendingTotpResponses) return send(response, 503, { ok: false });
      totpPending += 1;
      response.once("close", () => (totpPending -= 1));
    }
    const release = await gate.acquire(RESTRICTED_ROUTES.has(path));
    if (!release) return send(response, 503, { ok: false });
    // A caller that left while queued gets no work done on its behalf.
    if (response.destroyed) return release();
    const context: RequestContext = { startedAt, sent: 0, now };
    if (fixedTime) return answerAtFixedTime(response, context, handler, body, release);
    const unknownOr503 = (status: number) => (context.sent > 0 ? status : 503);
    const ceiling = setTimeout(
      () => send(response, unknownOr503(504), { ok: false }),
      Math.max(0, startedAt + limits.responseCeilingMs - now()),
    );
    try {
      const result = (await runAsRequest(context, () => handler(options.service, body))) as {
        ok?: boolean;
      };
      send(response, result?.ok === true ? 200 : 401, result?.ok === true ? result : { ok: false });
    } catch (error) {
      // Never reveals what failed to the caller.
      report(`request failed route=${path} code=${errorCode(error)}`);
      const late = error instanceof DeadlineExceededError;
      send(response, unknownOr503(late ? 504 : 500), { ok: false });
    } finally {
      // Only here: a slot stays taken while its work is still running, answered or not.
      clearTimeout(ceiling);
      release();
    }
  }

  /**
   * After the reservation the answer depends on ONE fact, whether the database confirmed success, and
   * leaves at one instant: 200 or 401. Before it (nothing compared yet) a failure is an immediate 503.
   */
  async function answerAtFixedTime(
    response: ServerResponse,
    context: RequestContext,
    handler: Handler,
    body: Record<string, unknown>,
    release: () => void,
  ): Promise<void> {
    let success: unknown = null;
    const timer = setTimeout(
      () => {
        if (success) send(response, 200, success);
        else send(response, context.reserved ? 401 : 503, { ok: false });
      },
      Math.max(0, context.startedAt + limits.totpResponseMs - now()),
    );
    response.once("close", () => clearTimeout(timer));
    try {
      const result = (await runAsRequest(context, () => handler(options.service, body))) as {
        ok?: boolean;
      };
      // Held for the timer. A success that arrives after the answer left is never delivered.
      if (result?.ok === true) success = result;
    } catch (error) {
      report(`request failed route=/totp/login code=${errorCode(error)}`);
      if (!context.reserved) {
        clearTimeout(timer);
        send(response, 503, { ok: false });
      }
    } finally {
      release();
    }
  }

  const server = createServer(
    {
      headersTimeout: limits.headersTimeoutMs,
      requestTimeout: limits.requestTimeoutMs,
      connectionsCheckingInterval: limits.connectionsCheckingIntervalMs,
    },
    (request, response) => {
      answer(request, response).catch((error: unknown) => {
        report(`unexpected failure code=${errorCode(error)}`);
        send(response, 500, { ok: false });
      });
    },
  );
  server.maxConnections = limits.maxConnections;
  server.maxRequestsPerSocket = 1;
  return Object.assign(server, {
    // Work not ended, or a fixed-time answer not yet sent.
    pendingRequests: () => Math.max(gate.usage().running + gate.usage().queued, totpPending),
  });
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
