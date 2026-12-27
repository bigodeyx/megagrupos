// Fictitious, non-explicit records used to build the interface. Nothing here is a real community:
// there is no Telegram username and no link. Real records need the review in docs/ADULT-STRUCTURE.md.
import type { CommunityType } from "../catalog/types.ts";

export interface AdultCategory {
  slug: string;
  name: string;
  description: string;
  /** Set when the category may not receive listings yet, with the reason shown to the visitor. */
  closed?: string;
}

/** A separate type on purpose: an adult record cannot be passed where a general one is expected. */
export interface AdultCommunity {
  slug: string;
  type: CommunityType;
  title: string;
  description: string;
  category: string;
  rating: "adult";
  demo: true;
}

const CLOSED = "Categoria fechada até existirem critérios de comprovação de idade e consentimento.";

export const ADULT_CATEGORIES: AdultCategory[] = [
  { slug: "geral", name: "Geral", description: "Conversas e temas variados para adultos." },
  { slug: "casais", name: "Casais", description: "Espaços para casais adultos." },
  { slug: "lgbt", name: "LGBT+", description: "Comunidades adultas LGBT+." },
  { slug: "fetiches", name: "Fetiches", description: "Interesses específicos entre adultos." },
  { slug: "amadoras", name: "Amadoras", description: "Produção independente.", closed: CLOSED },
  { slug: "vendas", name: "Vendas", description: "Venda de conteúdo próprio.", closed: CLOSED },
];

const demo = (
  n: number,
  type: CommunityType,
  category: string,
  subject: string,
): AdultCommunity => {
  const id = String(n).padStart(2, "0");
  return {
    slug: `exemplo-${id}`,
    type,
    title: `Exemplo fictício ${id}: ${subject}`,
    description: `Registro inventado para testar a interface. Não representa nenhum ${type === "group" ? "grupo" : "canal"} real e não tem link. Assunto simulado: ${subject.toLowerCase()}.`,
    category,
    rating: "adult",
    demo: true,
  };
};

export const ADULT_DEMO: AdultCommunity[] = [
  demo(1, "group", "geral", "Conversa entre adultos"),
  demo(2, "channel", "geral", "Avisos e novidades"),
  demo(3, "group", "casais", "Troca de ideias para casais"),
  demo(4, "channel", "casais", "Dicas de convivência"),
  demo(5, "group", "lgbt", "Encontro da comunidade"),
  demo(6, "channel", "lgbt", "Agenda de eventos"),
  demo(7, "group", "fetiches", "Debate sobre limites e respeito"),
  demo(8, "channel", "fetiches", "Guia de segurança"),
];
