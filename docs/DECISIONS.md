# Registro de decisões
- Confirmado pelo proprietário: projeto independente MegaGrupos, design minimalista, grupos e canais, SEO e velocidade prioritários, desenvolvimento com Claude e ChatGPT via GitHub.
- Proposto: Next.js, TypeScript, PostgreSQL, Drizzle, busca PostgreSQL inicial. Validar versões e compatibilidade no bootstrap.
- Pendente: hospedagem, orçamento, autenticação, domínio registrado, política editorial detalhada e método autorizado de verificação.
- Repositório identificado como público: não inserir segredos ou dados privados; proprietário decide visibilidade.

## Bootstrap (branch feat/bootstrap)
Decisões aprovadas pelo proprietário (com revisão do ChatGPT):
- Stack: Next.js App Router, TypeScript strict, pnpm, Tailwind CSS, ESLint, Prettier, Vitest, Playwright, PostgreSQL + Drizzle (Drizzle e banco ficam para a etapa 2). Pasta `src/`; código em inglês, interface pública em pt-BR.
- Redis, Typesense e Elasticsearch não entram agora; reavaliar com métricas reais.
- Docker e PostgreSQL local adiados até a etapa de banco. O bootstrap não depende de banco.
- Título provisório da home: "Grupos Telegram | Encontre Grupos e Canais — MegaGrupos". Não usar "Atualizados" até existir mecanismo real de atualização e verificação.
- CSP adiada para a etapa de segurança (sugestão: iniciar em `Content-Security-Policy-Report-Only` com nonces por requisição, depois endurecer).
- Metas de CWV (LCP ≤ 2,5 s, INP ≤ 200 ms, CLS ≤ 0,1, PageSpeed mobile > 95) são objetivos, não resultados medidos.

Decisões técnicas tomadas na implementação:
- Indexação controlada por `SITE_INDEXING_ENABLED` (padrão desabilitado, só `true` habilita), nunca por `NODE_ENV`. Desabilitada: `noindex, nofollow` no HTML e em `X-Robots-Tag`, `robots.txt` com `Disallow: /` e sitemap vazio. Habilitada: exige `NEXT_PUBLIC_SITE_URL` https. Valores lidos no build (páginas estáticas); trocar o modo exige novo build.
- `robots.txt` bloqueia tudo em ambientes não públicos como defesa adicional; o controle real é autenticação mais `noindex`. Em produção, páginas a remover do índice devem usar `noindex` sem bloqueio no robots.
- TypeScript fixado em 5.9.3: `eslint-config-next` 16.5.3 exige `typescript <6.1`. ESLint 9.39.5 (a v10 foi evitada por risco de incompatibilidade com plugins do config Next; o pacote 9.x consta como deprecated no npm, reavaliar a migração). `@types/node` na linha 22, igual ao runtime.
- pnpm 11.29.1: o pnpm 12 não executa com o corepack 0.31 do ambiente local.
- Fontes: pilha de fontes do sistema, sem `next/font/google`, para o build ser reproduzível no CI sem acesso a rede externa.
- Sem JSON-LD no bootstrap: nenhum dado estruturado verdadeiro e útil a emitir ainda. Sitemap simples (somente a home) e, quando houver catálogo, evoluir para sitemaps segmentados.
- Sem Drizzle, Zod ou helpers sem uso imediato.
- Node local 22.14.0 está desatualizado (versão atual da linha 22: 22.24.0, com várias versões de segurança desde então). Recomendado atualizar para a última 22.x; o projeto aceita `>=22.12.0`.
