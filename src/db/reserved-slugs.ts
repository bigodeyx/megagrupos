/**
 * Slugs that must never name a community or a category, because they are (or will be) routes,
 * system paths or sensitive sections. Enforced by a CHECK in the database; this list is the single
 * source for the schema and the tests.
 */
export const RESERVED_SLUGS = [
  "admin",
  "adultos",
  "api",
  "app",
  "assets",
  "buscar",
  "busca",
  "canais",
  "canal",
  "categoria",
  "categorias",
  "conta",
  "contato",
  "denunciar",
  "enviar",
  "grupos",
  "grupo",
  "login",
  "logout",
  "moderacao",
  "politica-de-privacidade",
  "privacidade",
  "robots",
  "sitemap",
  "sobre",
  "static",
  "termos",
  "next",
  "_next",
] as const;

export const SLUG_PATTERN = "^[a-z0-9]+(-[a-z0-9]+)*$";
export const SLUG_MAX_LENGTH = 80;
