/** Line icons drawn for the site: inline SVG, no icon library. */
const PATHS = {
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm9 16-4-4",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  external: "M14 5h5v5m0-5-8 8M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4",
  group:
    "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 9c.5-3.5 2.900-5.500 6-5.500s5.500 2 6 5.500M16 4.500a3.500 3.500 0 0 1 0 6.500m2 3.800c1.700.9 2.700 2.700 3 5.200",
  channel: "M4 10v4h3l8 4.500v-13L7 10H4Zm4 4 1.500 5.500h2.500L11 15m7-6a4 4 0 0 1 0 6",
  plus: "M12 5v14M5 12h14",
  shield: "M12 3 5 6v5c0 4.500 3 8.200 7 10 4-1.800 7-5.500 7-10V6l-7-3Zm-3 9 2 2 4-4",
  flag: "M5 21V4m0 1h11l-1.500 4L16 13H5",
  tecnologia: "M9 8 5 12l4 4m6-8 4 4-4 4M13 5l-2 14",
  noticias: "M4 5h13v14H6a2 2 0 0 1-2-2V5Zm13 4h3v8a2 2 0 0 1-3 2M7 9h7M7 13h7M7 16h4",
  educacao: "M3 9l9-4 9 4-9 4-9-4Zm4 2v5c3 2 7 2 10 0v-5m4-2v6",
  concursos: "M8 4h8v3H8V4Zm8 1h3v16H5V5h3m1 9 2 2 4-4",
  "vagas-de-emprego": "M4 8h16v11H4V8Zm5 0V5h6v3M4 13h16",
  "ofertas-e-promocoes": "M4 4h7l9 9-7 7-9-9V4Zm4 4h.010",
  financas: "M4 19h16M6 16v-4m4 4V8m4 8v-6m4 6V5",
  negocios: "M5 20V5h9v15M14 10h5v10M3 20h18M8 9h3M8 13h3",
  esportes:
    "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 5 4 3-1.500 4.500h-5L8 11l4-3Zm0-5v5m4 3 4.500-1.500M14.500 15.500 17 20m-7.500-4.500L7 20m1-9-4.500-1.500",
  jogos:
    "M7 8h10a4 4 0 0 1 4 4v2a3 3 0 0 1-5.500 1.500h-7A3 3 0 0 1 3 14v-2a4 4 0 0 1 4-4Zm1 3v3m-1.500-1.500h3M16 12h.010M18 14h.010",
  entretenimento: "M4 7h16v12H4V7Zm4-4 4 4 4-4m-6 7 5 3-5 3v-6Z",
  musica:
    "M9 18V6l10-2v12M9 18a3 2.500 0 1 1-3-2.500 3 2.500 0 0 1 3 2.500Zm10-2a3 2.500 0 1 1-3-2.500 3 2.500 0 0 1 3 2.500Z",
  viagens:
    "M12 21s7-6.200 7-11.500a7 7 0 0 0-14 0C5 14.800 12 21 12 21Zm0-14a2.500 2.500 0 1 1 0 5 2.500 2.500 0 0 1 0-5Z",
  culinaria: "M6 3v7a2 2 0 0 0 4 0V3M8 3v18m10-9V3c-2.500 1-4 3.500-4 7v2h4Zm0 0v9",
  "saude-e-bem-estar":
    "M12 20C6 16 3 12.500 3 9a4.500 4.500 0 0 1 9-1.500A4.500 4.500 0 0 1 21 9c0 3.500-3 7-9 11Z",
  religiao: "M12 6c-2-2-5-2-8-1v13c3-1 6-1 8 1 2-2 5-2 8-1V5c-3-1-6-1-8 1Zm0 0v13",
  other: "M5 5h5v5H5V5Zm9 0h5v5h-5V5ZM5 14h5v5H5v-5Zm9 0h5v5h-5v-5Z",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = "size-5" }: { name: string; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      <path d={PATHS[name as IconName] ?? PATHS.other} />
    </svg>
  );
}
