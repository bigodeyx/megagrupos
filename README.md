# MegaGrupos
Buscador independente de grupos e canais públicos do Telegram para o Brasil. Domínio planejado: megagrupos.com.
Objetivo: oferecer descoberta rápida, catálogo confiável e páginas úteis, com SEO técnico desde a fundação. Concorrente de referência: telegrupos.com.br. Sem garantia de ranking.
Estado: planejamento inicial; aplicação ainda não implementada.
## Documentação
- [Regras compartilhadas](AGENTS.md)
- [Claude Code](CLAUDE.md)
- [Arquitetura](docs/ARCHITECTURE.md)
- [Banco](docs/DATABASE.md)
- [SEO](docs/SEO.md)
- [Roadmap](docs/ROADMAP.md)
- [Decisões](docs/DECISIONS.md)

## Desenvolvimento local
Requisitos: Node.js 22 (LTS, versão de segurança recente; veja `.nvmrc`) e [corepack](https://nodejs.org/api/corepack.html), que já acompanha o Node e fornece o pnpm na versão fixada em `package.json`. Nenhum banco de dados é necessário nesta etapa.

```bash
corepack enable          # uma vez; em Windows pode exigir terminal com permissão de administrador
pnpm install --frozen-lockfile
cp .env.example .env.local
pnpm dev                 # http://localhost:3000
```

Sem `corepack enable`, use `corepack pnpm <comando>` no lugar de `pnpm <comando>`.

### Comandos
| Comando | O que faz |
|---|---|
| `pnpm dev` / `pnpm build` / `pnpm start` | Servidor de desenvolvimento, build e servidor de produção |
| `pnpm lint` | ESLint |
| `pnpm typecheck` | TypeScript (`tsc --noEmit`, modo strict) |
| `pnpm format:check` / `pnpm format` | Verifica / aplica o Prettier |
| `pnpm test` | Testes unitários (Vitest) |
| `pnpm test:e2e` | Testes end-to-end (Playwright, sem JavaScript no navegador). Requer `pnpm exec playwright install chromium` na primeira vez; faz build próprio em `.next-e2e-*` |
| `pnpm validate` | Executa tudo acima em sequência |

### Variáveis de ambiente
Veja `.env.example`. Nunca commite `.env.local` nem valores reais.
- `NEXT_PUBLIC_SITE_URL`: origem pública do site, usada em canonical, sitemap e robots. Lida na hora do build.
- `SITE_INDEXING_ENABLED`: indexação desabilitada por padrão. Somente o valor exato `true` habilita, e exige URL `https`. Lida na hora do build. Habilitar apenas no deploy público de produção. Ambientes não públicos devem manter `false` e, quando hospedados, ficar atrás de autenticação.
