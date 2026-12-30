# Seção +18 na Hostinger: passo a passo

**Só execute a parte 3 depois que a verificação de idade estiver contratada e testada.** Antes disso
a seção fica desligada. Nunca cole valores no chat, em commit ou em captura de tela.

## 1. Agora (sem publicar nada da área adulta)

1. Supabase → projeto de São Paulo → `Database` → `Settings` → `SSL Configuration` → ligue
   **Enforce SSL on incoming connections**.
2. hPanel → `Websites` → megagrupos.com → aplicação Node.js → variáveis de ambiente: confirme que
   **não existe** `ADULT_SECTION_ENABLED` (ou que está `false`).

## 2. Indexação do catálogo geral (independe da área adulta)

1. Na mesma tela, confirme `NEXT_PUBLIC_SITE_URL=https://megagrupos.com` e defina
   `SITE_INDEXING_ENABLED=true`.
2. Faça um novo deploy (a variável vale no build).
3. No computador, esperado `0 problems` e 76 endereços no sitemap:

```powershell
node scripts/check-site.mjs https://megagrupos.com on
```

4. Google Search Console: adicione a propriedade de domínio `megagrupos.com` (registro TXT no DNS)
   e envie `https://megagrupos.com/sitemap.xml`.

`/adultos` continua com `noindex`, fora do sitemap e sem link no restante do site. Para voltar atrás:
`SITE_INDEXING_ENABLED=false` e novo deploy.

## 3. Área adulta (só no dia do lançamento)

Variáveis, todas na aplicação Node.js do hPanel:

| Variável | Valor | De onde vem |
| --- | --- | --- |
| `ADULT_AGE_PROVIDER` | `didit` | texto fixo (outro fornecedor exige código novo) |
| `ADULT_DIDIT_API_KEY` | começa com `sk_live_` | painel da Didit |
| `ADULT_DIDIT_WORKFLOW_ID` | código do fluxo | painel da Didit |
| `ADULT_GATE_SECRET` | 64 caracteres novos | comando abaixo |
| `ADULT_DATABASE_URL` | login `adult_web` | `.env.local`, comando abaixo |
| `ADULT_ALERT_BOT_TOKEN` | token do bot | `.env.local` |
| `ADULT_ALERT_CHAT_ID` | número da conversa | `.env.local` |
| `ADULT_SECTION_ENABLED` | `true` | **por último** |

Deixe sem criar: `ADULT_INDEXING_ENABLED`, `ADULT_CLIENT_ADDRESS` (até o cabeçalho ser conferido),
`ADULT_ADMIN_DATABASE_URL`, `ADULT_MODERATOR_DATABASE_URL`, `ADULT_BACKUP_PASSPHRASE`.

Os comandos copiam o valor para a área de transferência sem mostrá-lo. Cole no hPanel e depois copie
qualquer outro texto. Se o histórico da área de transferência do Windows estiver ligado, limpe-o.

Segredo novo dos cookies:

```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | Set-Clipboard
```

Endereço do banco:

```powershell
((Get-Content .env.local) -match '^ADULT_DATABASE_URL=') -replace '^[^=]+=','' | Set-Clipboard
```

Token do bot:

```powershell
((Get-Content .env.local) -match '^ADULT_ALERT_BOT_TOKEN=') -replace '^[^=]+=','' | Set-Clipboard
```

Número da conversa:

```powershell
((Get-Content .env.local) -match '^ADULT_ALERT_CHAT_ID=') -replace '^[^=]+=','' | Set-Clipboard
```

O endereço do banco precisa terminar em `sslmode=verify-full&sslrootcert=db/adult/db-ca.crt`.

### Ordem

1. Comunidades aprovadas, `pnpm adult:import`, PR com `data/adult-catalog.json`, merge (com sua
   autorização).
2. Variáveis acima e novo deploy.
3. Conferir: `/adultos` mostra a verificação; recusado não entra; uma denúncia de teste chega ao
   Telegram. Se `/adultos/grupos-18` der 404, o registro da aplicação diz o que falta
   (`Adult section closed, missing: ...`).

Para desligar: `ADULT_SECTION_ENABLED=false` e novo deploy.
