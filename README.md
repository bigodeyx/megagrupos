# MegaGrupos
Buscador independente de grupos e canais públicos do Telegram para o Brasil. Domínio planejado: megagrupos.com.
Objetivo: oferecer descoberta rápida, catálogo confiável e páginas úteis, com SEO técnico desde a fundação. Concorrente de referência: telegrupos.com.br. Sem garantia de ranking.
Estado: bootstrap técnico implementado (Next.js, TypeScript, SEO base, testes e CI) com uma home provisória. Catálogo, banco, busca e administração ainda não existem; veja o [roadmap](docs/ROADMAP.md).
## Documentação
- [Regras compartilhadas](AGENTS.md)
- [Claude Code](CLAUDE.md)
- [Arquitetura](docs/ARCHITECTURE.md)
- [Banco](docs/DATABASE.md)
- [SEO](docs/SEO.md)
- [Roadmap](docs/ROADMAP.md)
- [Decisões](docs/DECISIONS.md)

## Desenvolvimento local
Requisitos: Node.js 22 (use a versão 22.x mais recente com correções de segurança; veja `.nvmrc` e o campo `engines`) e o [corepack](https://nodejs.org/api/corepack.html), que acompanha o Node e fornece o pnpm na versão fixada em `package.json`. Nenhum banco de dados é necessário nesta etapa.

### Windows (PowerShell)
Não é preciso instalar o pnpm nem rodar `corepack enable` (que pode exigir PowerShell como administrador). Prefixe os comandos com `corepack pnpm`:

```powershell
corepack pnpm install --frozen-lockfile
Copy-Item .env.example .env.local
corepack pnpm exec playwright install chromium   # uma vez, só para os testes E2E
corepack pnpm dev                                # http://localhost:3000
```

Se o corepack perguntar sobre baixar o pnpm, confirme (ou defina `$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = "0"` na sessão).

### macOS, Linux e CI
```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env.local
pnpm exec playwright install chromium   # uma vez, só para os testes E2E
pnpm dev                                # http://localhost:3000
```

### Comandos
Os exemplos usam `pnpm`; no Windows/PowerShell sem `corepack enable`, escreva `corepack pnpm` no lugar.

| Comando | O que faz |
|---|---|
| `pnpm dev` / `pnpm build` / `pnpm start` | Servidor de desenvolvimento, build e servidor de produção |
| `pnpm lint` | ESLint |
| `pnpm typecheck` | TypeScript (`tsc --noEmit`, modo strict) |
| `pnpm format:check` / `pnpm format` | Verifica / aplica o Prettier |
| `pnpm test` | Testes unitários (Vitest) |
| `pnpm test:e2e` | Testes end-to-end (Playwright, com JavaScript desligado no navegador). Faz build próprio em `.next-e2e-*` |
| `pnpm validate` | Executa lint, typecheck, format:check, test, build e test:e2e em sequência e para na primeira falha |

### Variáveis de ambiente
Veja `.env.example`. Nunca commite `.env.local` nem valores reais. As duas variáveis são lidas **na hora do build**.
- `NEXT_PUBLIC_SITE_URL`: origem pública do site, usada em canonical, sitemap e robots.
- `SITE_INDEXING_ENABLED`: a indexação vem **desabilitada** por padrão e só o valor exato `true` a habilita. Não depende de `NODE_ENV`.

### Proteção contra indexação acidental
Habilite a indexação apenas no deploy público de produção. Quando `SITE_INDEXING_ENABLED=true`, o build **falha** se `NEXT_PUBLIC_SITE_URL`:
- não for `https`;
- for `localhost`, endereço IP ou nome sem ponto (ex.: `intranet`);
- tiver um rótulo de ambiente não público (`dev`, `staging`, `test`, `qa`, `preview`, `sandbox`, `homolog`, `local`, `internal`, entre outros), como em `staging.exemplo.com` ou `exemplo-dev.vercel.app`.

Essa checagem é uma salvaguarda de melhor esforço pelo nome do host. Ela **não substitui** a autenticação do staging nem o `noindex`; um staging com domínio sem esses rótulos ainda exige `SITE_INDEXING_ENABLED=false`. Com a indexação desabilitada, o site envia `noindex, nofollow` (HTML e `X-Robots-Tag`), `robots.txt` com `Disallow: /` e sitemap vazio.
