// Fictitious, non-explicit records used to build the interface. Nothing here is a real community:
// there is no Telegram username and no link. Real records live in data/adult-catalog.json.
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
  /** Only real, reviewed records have one. */
  telegramUsername?: string;
  inviteCode?: string;
  demo: boolean;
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

// Enough records to exercise pages and filters. Ids 01 to 08 keep their category.
const SUBJECTS: [string, string[]][] = [
  [
    "geral",
    [
      "Conversa entre adultos",
      "Avisos e novidades",
      "Indicações de leitura",
      "Bem-estar e saúde",
      "Humor para adultos",
      "Debates da semana",
    ],
  ],
  [
    "casais",
    [
      "Troca de ideias para casais",
      "Dicas de convivência",
      "Viagens a dois",
      "Conversa sobre relacionamento",
      "Encontros em grupo",
      "Perguntas e respostas",
    ],
  ],
  [
    "lgbt",
    [
      "Encontro da comunidade",
      "Agenda de eventos",
      "Acolhimento",
      "Cultura e cinema",
      "Notícias da comunidade",
      "Rede de apoio",
    ],
  ],
  [
    "fetiches",
    [
      "Debate sobre limites e respeito",
      "Guia de segurança",
      "Consentimento na prática",
      "Eventos e etiqueta",
      "Dúvidas de iniciantes",
      "Regras de convivência",
    ],
  ],
];

// Interleaved so that the first records cover every category, two by two.
export const ADULT_DEMO: AdultCommunity[] = SUBJECTS[0]![1]
  .flatMap((_, pair) =>
    pair % 2
      ? []
      : SUBJECTS.flatMap(([category, list]) =>
          [list[pair]!, list[pair + 1]!].map((subject) => [category, subject] as const),
        ),
  )
  .map(([category, subject], index) =>
    demo(index + 1, index % 2 ? "channel" : "group", category, subject),
  );
