# Lançamento do catálogo geral

Cada etapa precisa de autorização própria. **Publicar o site e ligar a indexação são duas decisões.**

## Fichas bloqueadas

`data/blocked.json` guarda o SHA-256 do nome de usuário, em minúsculas, de endereços que não podem
ser listados. Vale para todo ambiente que rode este código: o importador recusa e o catálogo não
carrega. Para bloquear outro, acrescente o código:

```bash
node -e "console.log(require('node:crypto').createHash('sha256').update(process.argv[1].toLowerCase()).digest('hex'))" NOME_DE_USUARIO
```

Limites: não reconhece a mesma comunidade com outro endereço; ramos antigos, sem este arquivo, não
têm a trava; o histórico público do Git continua mostrando o que foi retirado. O formulário de
sugestões (PR #42) precisa usar a mesma lista antes de ser habilitado.

## A. Merge e publicação (indexação desligada)

1. Conferir o CI: `gh pr checks 45`.
2. Merge: `gh pr merge 45 --merge`. A Hostinger publica sozinha se o "Auto-deployment" estiver
   ligado; desligado, fazer o redeploy no hPanel.
3. Depois de o deploy terminar, atualizar a cópia local (`git switch main`, `git pull`) e rodar
   `node scripts/check-site.mjs https://megagrupos.com off 881f486` (`881f486` é a `main` anterior).
   Esperado: `0 problems`, com as três fichas retiradas respondendo 404.
4. Se uma ficha retirada ainda responder 200, limpar o cache da CDN no hPanel e repetir.

**Voltar atrás:** um redeploy anterior ou a reversão do PR traria as três fichas de volta. Preferir
corrigir para a frente; se precisar reverter, retirar as fichas de novo no mesmo commit.

## B. Indexação (só depois de A conferido)

1. hPanel → site → aplicação Node.js → variáveis de ambiente: confirmar
   `NEXT_PUBLIC_SITE_URL=https://megagrupos.com` e definir `SITE_INDEXING_ENABLED=true`.
2. Novo deploy (a variável vale no build).
3. `node scripts/check-site.mjs https://megagrupos.com on` — esperado: `0 problems`, 76 URLs no
   sitemap. As páginas ficam até 1 hora em cache.
4. Google Search Console: verificar o domínio e enviar `https://megagrupos.com/sitemap.xml`.

**Voltar atrás:** `SITE_INDEXING_ENABLED=false` e novo deploy. O que já foi indexado sai aos poucos.

Não definir `ADULT_SECTION_ENABLED` nem `ADULT_INDEXING_ENABLED` em produção.
