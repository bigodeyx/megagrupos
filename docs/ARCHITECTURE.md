# Arquitetura proposta
Monólito modular inicialmente: Next.js App Router, TypeScript estrito, PostgreSQL, Drizzle ORM (validar compatibilidade), CSS leve/Tailwind. Node LTS compatível com versões escolhidas. Fixar dependências e lockfile. Hospedagem Node compatível com Next.js; Cloudflare CDN/DNS opcional após validar cache e custos. Não assumir compatibilidade integral com Workers. Redis e Typesense somente após medição justificar.
Módulos: catálogo, taxonomia, busca, submissões, moderação, verificação, administração, SEO e observabilidade. Separar UI, serviços, acesso a dados e tarefas assíncronas. Server Components por padrão; JS cliente apenas quando necessário. Cache de conteúdo público com invalidação por alteração; nunca cachear dados privados em CDN.
Busca inicial PostgreSQL full-text com configuração portuguesa e pg_trgm se disponível. Paginação por cursor para APIs grandes; páginas públicas paginadas com links HTML. Consultas parametrizadas e índices validados com EXPLAIN.
Verificação: fila de tarefas idempotentes, limites, retries com backoff, estados desconhecido/ativo/inválido e evidência temporal. Usar somente meios autorizados pelo Telegram; não assumir acesso a dados privados. Validar URLs t.me, bloquear SSRF e redirecionamentos para destinos não autorizados.
Segurança: autenticação admin, autorização server-side, rate limits, CSRF conforme mecanismo de sessão, logs sem segredos, backups e teste de restauração. Ambientes local/staging/produção separados.
Metas a medir: CWV p75 LCP <=2,5s, INP <=200ms, CLS <=0,1; busca p95 <=200ms sob carga definida; validar cenários 10k/100k/1M registros sintéticos. Não são resultados comprovados. Monitorar erros, latência, custos e disponibilidade.

## Estrutura de código (bootstrap e evolução planejada)
Implementado no bootstrap (e, depois, `admin/` na S5.0): `src/app` (layout, home, `robots.ts`, `sitemap.ts`), `src/lib/site.ts` (URL do site e controle de indexação), `tests/unit`, `tests/e2e`, `scripts/e2e-server.mjs`.

Planejado, criado somente quando a etapa correspondente começar (não antecipar):
- `src/modules/<dominio>/` (catalog, taxonomy, search, submissions, moderation, verification, admin), cada módulo separando UI, serviços, acesso a dados e regras de negócio.
- `src/db/` com schema Drizzle, migrations versionadas e seeds sintéticos (etapa 2).
- `admin/` (**S5.0, criado**): segundo app Next.js isolado da área administrativa (ver `docs/STAGE-5-S5-PROPOSAL.md`): `admin/app` (rotas), `admin/lib` (configuração, cabeçalhos, guarda de requisição, camada de acesso a dados), `admin/proxy.ts`, `admin/instrumentation.ts`. Build, processo, host e credenciais próprios; nada de `src/` é importado em S5.0.
- Helpers de SEO adicionais (JSON-LD, regras de indexação de filtros e buscas, `revalidateTag`) junto com as primeiras páginas que os usarem.
