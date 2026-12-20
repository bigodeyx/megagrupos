import { request } from "node:http";
import { signRequest } from "./channel.ts";

/**
 * The web application's side of the internal channel. It only forwards payloads and receives the
 * result; it holds the channel secret but neither the verifier's database login nor its TOTP key.
 */
export interface VerifierClientOptions {
  secret: Buffer;
  /** Unix socket path / Windows pipe name, or host and port on loopback. */
  socketPath?: string;
  host?: string;
  port?: number;
}

export interface VerifierReply {
  status: number;
  body: { ok: boolean; [key: string]: unknown };
}

export function createVerifierClient(options: VerifierClientOptions) {
  return {
    call(
      path: string,
      payload: unknown,
      headerOverrides: Record<string, string> = {},
    ): Promise<VerifierReply> {
      const body = Buffer.from(JSON.stringify(payload ?? {}), "utf8");
      const headers = {
        ...signRequest(options.secret, "POST", path, body),
        "content-type": "application/json",
        "content-length": String(body.length),
        ...headerOverrides,
      };
      return new Promise((resolve, reject) => {
        const req = request(
          {
            method: "POST",
            path,
            headers,
            socketPath: options.socketPath,
            host: options.host,
            port: options.port,
            timeout: 10_000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              try {
                resolve({
                  status: res.statusCode ?? 0,
                  body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                });
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        req.on("timeout", () => req.destroy(new Error("verifier timeout")));
        req.on("error", reject);
        req.end(body);
      });
    },
  };
}
