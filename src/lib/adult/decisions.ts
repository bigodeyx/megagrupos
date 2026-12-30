// The private migration base and the owner's decisions, one community at a time. Only an approval
// of an eligible record, given with every confirmation, becomes a catalogue entry.
import { ADULT_CATEGORIES } from "./demo.ts";
import { REVIEW_CHECKS } from "./records.ts";

export type LinkStatus = "active" | "inactive" | "unchecked" | "none";

export interface BaseRecord {
  id: string;
  /** The exported row, untouched. */
  original: Record<string, string>;
  slug: string;
  type: "group" | "channel";
  title: string;
  description: string;
  category: string;
  telegramUsername?: string;
  inviteCode?: string;
  link: LinkStatus;
  technical: string[];
  security: string[];
  alerts: string[];
  duplicateOf?: string;
}

export type Situation = "eligible" | "quarantine" | "inactive" | "technical" | "duplicate";

export function situation(record: BaseRecord): Situation {
  if (record.security.length > 0) return "quarantine";
  if (record.duplicateOf) return "duplicate";
  if (!record.telegramUsername && !record.inviteCode) return "technical";
  if (record.link === "inactive") return "inactive";
  return record.link === "active" ? "eligible" : "technical";
}

export interface Decision {
  status: "approved" | "rejected" | "minor";
  by: string;
  date: string;
  checks: string[];
  category: string;
  description: string;
}

export type Decisions = Record<string, Decision>;

export const openCategories = () => ADULT_CATEGORIES.filter((c) => !c.closed);

/** What is missing for this decision to be recorded; empty when it can be. */
export function decisionProblem(record: BaseRecord, decision: Decision): string {
  if (!decision.by) return "Escreva o seu nome.";
  if (decision.status !== "approved") return "";
  if (situation(record) !== "eligible") {
    return "Esta comunidade não pode ser aprovada na situação atual.";
  }
  if (!REVIEW_CHECKS.every((check) => decision.checks.includes(check))) {
    return "Para aprovar, confirme os seis itens, um por um.";
  }
  if (!decision.description) return "Falta a descrição.";
  if (!openCategories().some((c) => c.slug === decision.category)) return "Escolha a categoria.";
  return "";
}

export function approvedEntries(base: BaseRecord[], decisions: Decisions) {
  return base.flatMap((record) => {
    const decision = decisions[record.id];
    if (decision?.status !== "approved" || decisionProblem(record, decision)) return [];
    return [
      {
        // The report page is open without the age check and lists codes: they must not tell names.
        slug: `comunidade-${record.id}`,
        type: record.type,
        title: record.title,
        description: decision.description,
        category: decision.category,
        ...(record.telegramUsername
          ? { telegramUsername: record.telegramUsername }
          : { inviteCode: record.inviteCode }),
        review: {
          source: "Cadastro aprovado no TeleGruposBrasil",
          by: decision.by,
          date: decision.date,
          ...Object.fromEntries(REVIEW_CHECKS.map((check) => [check, true])),
        },
      },
    ];
  });
}
