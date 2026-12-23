import { headers } from "next/headers";
import { Probe } from "./probe";

/**
 * Security probe: exists only outside production (the proxy answers 404 for it in production). It
 * proves, end to end, that the CSP nonce reaches the framework scripts of a dynamic page. It shows
 * no data and needs no session.
 */
export const dynamic = "force-dynamic";

export default async function ProbePage() {
  const nonce = (await headers()).get("x-nonce") ?? "";
  return (
    <main>
      <h1>Sonda de segurança</h1>
      <p id="nonce-present">{nonce ? "nonce presente" : "nonce ausente"}</p>
      <Probe />
    </main>
  );
}
