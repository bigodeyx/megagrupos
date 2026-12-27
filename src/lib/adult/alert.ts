// Immediate notice of a grave report, by a Telegram bot: no new dependency and no e-mail service.
// The message carries only the protocol, the priority and the code of the entry, never what the
// person wrote.
import { REPORT_REASONS, type Report } from "./reports.ts";

/** Priorities 1 to 3: a minor, intimate material, exploitation or other illegal content. */
export const needsAlert = (report: Pick<Report, "priority">) => report.priority <= 3;

/** True only when Telegram accepted the message. Never throws: the report is already stored. */
export async function sendAlert(
  report: Pick<Report, "priority" | "protocol" | "slug" | "reason">,
  env: Record<string, string | undefined> = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const token = env.ADULT_ALERT_BOT_TOKEN;
  const chat = env.ADULT_ALERT_CHAT_ID;
  if (!token || !chat) {
    console.error("Grave report without a notice: the alert is not configured.");
    return false;
  }
  const text = [
    `Denúncia grave P${report.priority}: ${REPORT_REASONS[report.reason]}`,
    `Ficha ${report.slug}, protocolo ${report.protocol}`,
    "Rode: pnpm adult:reports list",
  ].join("\n");
  try {
    const response = await send(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error(`Grave report notice failed: status ${response.status}.`);
    return response.ok;
  } catch {
    // The error of a failed request can carry the address, and the address carries the token.
    console.error("Grave report notice failed: request error.");
    return false;
  }
}
