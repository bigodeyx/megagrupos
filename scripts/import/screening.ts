// Content rules of the bulk import. "blocked" can never be published; "review" waits for the owner.
import { fold } from "../../src/lib/catalog/query.ts";

const BLOCKED: [string, RegExp][] = [
  [
    "adulto",
    /(^| )(adultos?|adult|porn\w*|putari\w*|nudes?|onlyfans|privacy|xxx|hot|sexo?|sexy|sexual\w*|erotic\w*|safad\w*|novinh\w*|ninfet\w*|hentai|fetich\w*|swing|cuckold|corno\w*|acompanhantes?)( |$)/,
  ],
  ["vazamento de conteúdo", /(^| )(vazad\w*|vazamentos?|proibid\w*)( |$)/],
  // "Puxada" is slang for selling other people's personal records.
  [
    "dados de terceiros",
    /(^| )(puxad\w*|consultas? (de |do |da )?(cpfs?|placas?|dados|nomes?)|bot de co?n?sulta)( |$)/,
  ],
  ["falsificação", /(^| )(replicas?|camisas tailandesas)( |$)/],
  ["pirataria", /(^| )(iptv|pirat\w*|crackead\w*|cracked|mod apk|torrents?|filmes gratis)( |$)/],
  ["fraude", /(^| )(clonad\w*|cartao clonado|nota falsa|notas falsas|hack\w*|carding|bins)( |$)/],
];
// Usernames glue words together, so a few unambiguous stems are matched anywhere.
const BLOCKED_STEMS = /porn|putaria|nudes|novinh|ninfet|onlyfans|hentai|xxx|vazad|puxad|proibid/;

const REVIEW: [string, RegExp][] = [
  [
    "apostas",
    /(^| )(apostas?|bet|bets|cassino|casino|tigrinho\w*|fortune tiger|palpites?|slots|rifas?|premiacoes|cacheta\w*)( |$)/,
  ],
  [
    "promessa de ganho",
    /(^| )(renda extra|dinheiro facil|ganhe dinheiro|sinais|lucro|forex|day trade|copy trading|rentabilidade)( |$)/,
  ],
  ["software ou serviço duvidoso", /(^| )(apks?|multicontas?|seguidores)( |$)/],
  ["possível pirataria", /(^| )(filmes?|series?|animes? online|cursos? gratis)( |$)/],
  ["conteúdo sensível", /(^| )(amador\w*|namoro|paquera|pack|packs|gostos\w*)( |$)/],
];

export interface Screening {
  blocked: string[];
  review: string[];
}

export function screen(username: string, ...texts: string[]): Screening {
  const words = [username, ...texts]
    .map((text) => fold(text).replace(/[^a-z0-9]+/g, " "))
    .join(" ");
  const matching = (rules: [string, RegExp][]) =>
    rules.filter(([, pattern]) => pattern.test(words)).map(([reason]) => reason);
  const blocked = matching(BLOCKED);
  // An age mark needs its plus sign: "turma 18" is not one.
  const marked = [username, ...texts].some((text) => /\+\s?18|18\s?\+/.test(text));
  if ((marked || BLOCKED_STEMS.test(username)) && !blocked.includes("adulto"))
    blocked.push("adulto");
  return { blocked, review: matching(REVIEW) };
}

const CONTACT = /[\w.+-]+@[\w-]+\.\w+|(?:\+?\d[\s().-]?){10,}/;
export const hasContactData = (text: string): boolean => CONTACT.test(text);
