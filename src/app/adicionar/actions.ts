"use server";

import { headers } from "next/headers";
import { getCatalog } from "@/lib/catalog";
import { readSubmissionConfig } from "@/lib/submissions/config";
import { parseSubmission } from "@/lib/submissions/input";
import { clientAddress, hashAddress } from "@/lib/submissions/address";
import { saveSubmission } from "@/lib/submissions/submit";
import { verifyTurnstile } from "@/lib/submissions/turnstile";

export interface FormState {
  ok: boolean;
  message: string;
}

const RECEIVED: FormState = {
  ok: true,
  message: "Recebido. A sugestão passa por revisão antes de aparecer no site.",
};

export async function submitCommunity(_: FormState | null, data: FormData): Promise<FormState> {
  const config = readSubmissionConfig();
  const failure = (message: string) => ({ ok: false, message });
  if (!config) return failure("O envio pelo site está desativado.");
  // Honeypot: people do not see this field. Bots get the same answer as everyone.
  if (data.get("website")) return RECEIVED;
  const categories = (await getCatalog().categories()).map((category) => category.slug);
  const parsed = parseSubmission((name) => data.get(name), categories);
  if (!parsed.ok) return failure(parsed.message);
  const address = clientAddress((await headers()).get("x-forwarded-for"), config.proxyHops);
  if (!address) return failure("Não foi possível enviar agora. Tente mais tarde.");
  const token = data.get("cf-turnstile-response");
  const human = await verifyTurnstile({
    secretKey: config.secretKey,
    token: typeof token === "string" ? token : "",
    hostname: config.hostname,
    address,
  });
  if (!human) return failure("Não foi possível confirmar que você não é um robô. Tente de novo.");
  try {
    const outcome = await saveSubmission(
      config,
      parsed.value,
      hashAddress(config.ipSecret, address),
    );
    if (outcome === "rate_limited") {
      return failure("Limite de envios atingido. Tente mais tarde ou envie por e-mail.");
    }
    if (outcome === "queue_full") return failure("A fila de revisão está cheia. Tente mais tarde.");
    return RECEIVED;
  } catch {
    // The error may carry connection details or what the visitor typed: log neither.
    console.error("submission could not be saved");
    return failure("Não foi possível enviar agora. Tente mais tarde.");
  }
}
