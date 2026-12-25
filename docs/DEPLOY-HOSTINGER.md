# Publicação na Hostinger (site público)

Aplicativo Node.js gerenciado, ligado ao GitHub. Nenhum banco de dados, segredo ou painel
administrativo é necessário. Nada aqui deve ser executado antes da autorização de merge e deploy.

Fontes: [guia de Node.js](https://www.hostinger.com/support/how-to-deploy-a-nodejs-website-in-hostinger/),
[variáveis de ambiente](https://www.hostinger.com/support/how-to-add-environment-variables-during-node-js-application-deployment/),
[redeploy](https://www.hostinger.com/support/how-to-redeploy-a-node-js-application/),
[domínio e SSL](https://www.hostinger.com/support/how-to-connect-a-custom-domain-to-a-node-js-application/).
Os nomes dos campos do hPanel podem variar; confira na tela.

## Antes

- Plano com aplicativos Node.js: Web Premium, Business, Cloud ou superior (ou Web Single, conforme o guia).
- O domínio `megagrupos.com` hoje mostra a página de estacionamento. O certificado SSL pode levar até
  24 horas depois de ligar o domínio: **ligue o domínio o quanto antes**.

## Criar o aplicativo

hPanel → **Websites** → **Add website** → **Node.js web app** → **Import Git repository** →
conectar o GitHub → `bigodeyx/megagrupos`.

| Campo | Valor |
|---|---|
| Branch | `main` |
| Framework | Next.js |
| Node.js | **22.x** |
| Gerenciador de pacotes | **pnpm** |
| Comando de instalação (se o campo existir) | `pnpm install --frozen-lockfile` |
| Comando de build | `pnpm build` |
| Comando de início (se o campo existir) | `pnpm start` |
| Diretório de saída | `.next` |
| Arquivo de entrada | deixar vazio |

## Variáveis de ambiente

Definir **antes do build** (mudar qualquer uma exige novo deploy):

```
NEXT_PUBLIC_SITE_URL=https://megagrupos.com
SITE_INDEXING_ENABLED=false
```

Não criar `DATABASE_URL`, `CATALOG_FILE`, `AUTH_*`, `ADMIN_*` nem `ADULT_*`. Não definir `PORT` nem
`NODE_ENV`.

## Depois do primeiro deploy

1. **Desligue o "Auto-deployment".** Ligado, todo push na `main` publica sozinho.
2. Redirecione `www.megagrupos.com` para `https://megagrupos.com` (redirecionamento no hPanel).
3. Confira, ainda sem indexação:
   - `https://megagrupos.com/` abre com cadeado;
   - `/grupos`, `/canais`, `/categorias`, `/sobre`, `/contato`, `/termos` respondem;
   - `/rota-que-nao-existe` e `/adultos` dão 404;
   - `/robots.txt` mostra `Disallow: /`.
4. Só então, **com o catálogo real publicado**: mude para `SITE_INDEXING_ENABLED=true` e faça novo deploy.
5. Confira: `/robots.txt` com `Allow: /`, `/sitemap.xml` com as URLs `https://megagrupos.com/...`.
6. Google Search Console: adicionar a propriedade de domínio (registro TXT no DNS) e enviar
   `https://megagrupos.com/sitemap.xml`.
7. Rodar o PageSpeed Insights (mobile) na home, numa lista e numa ficha.

## Compilação na Hostinger

O ambiente de build tem glibc anterior à 2.29, e o compilador nativo do Next não carrega. O Next usa
então a versão WebAssembly, que ele baixa do registro npm durante o build. O aviso `GLIBC_2.29 not
found` é **esperado** e não é erro. O Turbopack não funciona assim: por isso `pnpm build` executa
`next build --webpack`. O job `hostinger-build` do CI repete essa condição (AlmaLinux 8, Node 22).

## Se algo falhar

- **Build falha no pnpm:** o projeto fixa `pnpm@11.29.1`, que exige Node 22.13 ou mais novo. Veja no
  log qual versão foi usada; como alternativa, use o comando `npx pnpm@11.29.1 install --frozen-lockfile`.
- **Faltam `typescript` ou `tailwindcss`:** a instalação pulou `devDependencies`; elas são necessárias no build.
- **Voltar atrás:** a Hostinger guarda até 2 deploys anteriores (com disco abaixo de 80%).
- Páginas ficam em cache por 1 hora; após um deploy, uma CDN pode servir a versão anterior nesse período.

## Atualizar o catálogo

1. Preencher uma planilha com as colunas de `data/catalog.exemplo.csv`
   (`link;tipo;titulo;categorias;descricao`), salvar como CSV UTF-8.
2. `pnpm catalog:import caminho/arquivo.csv` (se uma linha estiver errada, nada é importado).
3. Pull request, CI, merge e redeploy.

Categorias aceitas: os nomes em `data/catalog.json`. Mais de uma: separar com `|`.
Só links públicos por nome de usuário; nada adulto, ilegal ou copiado de concorrentes.
