# Configurar Didit, banco e bot (ambiente de testes, no seu computador)

Tudo vai no arquivo `.env.local`, na pasta do projeto. **Nunca** cole chave, senha ou token no
chat, em commit ou em captura de tela. Nada disto publica a seção.

Abra o arquivo com:

```powershell
notepad .env.local
```

## 1. Banco (Supabase)

1. Em <https://supabase.com>, crie um **projeto novo** (não o do TeleGruposBrasil), região
   **South America (São Paulo)**. Guarde a senha do banco.
2. `Database Settings` → `SSL Configuration`: ligue `Enforce SSL on incoming connections` e use
   `Download Certificate`. Salve o arquivo como `db/adult/db-ca.crt` (é público, não é segredo).
3. `Connect` (topo) → **Session pooler**. Anote o host (`aws-...pooler.supabase.com`) e o código do
   projeto (o que vem depois de `postgres.` no usuário).
4. No `.env.local`, trocando `HOST`, `PROJETO` e a senha do banco (se ela tiver `@ : / # ?`,
   redefina por uma só com letras e números):

```
ADULT_ADMIN_DATABASE_URL=postgresql://postgres.PROJETO:SENHA@HOST:5432/postgres?sslmode=verify-full&sslrootcert=db/adult/db-ca.crt
```

5. Crie as tabelas e os dois logins:

```powershell
corepack pnpm adult:reports init
```

6. Gere **duas** senhas (rode duas vezes):

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

7. Entre no banco (pede a senha do administrador):

```powershell
& "C:\Program Files\PostgreSQL\17\bin\psql.exe" "host=HOST port=5432 dbname=postgres user=postgres.PROJETO sslmode=verify-full sslrootcert=db/adult/db-ca.crt"
```

Dentro dele, digite `\password adult_web`, depois `\password adult_moderator`, depois `\q`.

8. No `.env.local`:

```
ADULT_DATABASE_URL=postgresql://adult_web.PROJETO:SENHA_WEB@HOST:5432/postgres?sslmode=verify-full&sslrootcert=db/adult/db-ca.crt
ADULT_MODERATOR_DATABASE_URL=postgresql://adult_moderator.PROJETO:SENHA_MODERADOR@HOST:5432/postgres?sslmode=verify-full&sslrootcert=db/adult/db-ca.crt
ADULT_BACKUP_PASSPHRASE=uma frase longa sua, anotada também fora do computador
PG_DUMP=C:\Program Files\PostgreSQL\17\bin\pg_dump.exe
```

No plano gratuito do Supabase não há cópia automática: use `corepack pnpm adult:reports backup`.

## 2. Bot do Telegram

1. No Telegram, fale com **@BotFather**, mande `/newbot`, escolha nome e usuário (termina em `bot`).
2. Ponha o token em `ADULT_ALERT_BOT_TOKEN=` no `.env.local`.
3. Abra a conversa com o seu bot e mande `/start`.
4. Descubra o número da sua conversa e coloque em `ADULT_ALERT_CHAT_ID=`:

```powershell
$t = ((Get-Content .env.local) -match '^ADULT_ALERT_BOT_TOKEN=') -replace '^[^=]+=',''; (Invoke-RestMethod "https://api.telegram.org/bot$t/getUpdates").result.message.chat.id | Select-Object -Unique
```

5. Teste (deve chegar uma mensagem):

```powershell
corepack pnpm adult:reports test-alert
```

## 3. Didit (modo de teste)

1. Crie a conta em <https://business.didit.me>. No seletor de aplicação, ligue **Test mode**.
2. `Workflows` → `New workflow` → `Verifying users`: verificação de idade por selfie
   (`Age verification`, ou o tipo `Adaptive Age Verification`), idade mínima **18**, e **documento
   quando a estimativa ficar abaixo de 25**. Os nomes exatos desses campos no painel não estão na
   documentação; se não achar, me diga o que aparece na tela.
3. `Developers` → `API keys`: copie a chave de teste (`sk_test_...`; só aparece uma vez).
4. Na mesma tela, `Redirects and domains`: se preencher alguma lista, inclua
   `http://localhost:3130/adultos/idade/retorno`. A documentação não diz se aceitam `localhost`.
5. No `.env.local`:

```
ADULT_AGE_PROVIDER=didit
ADULT_DIDIT_API_KEY=sk_test_...
ADULT_DIDIT_WORKFLOW_ID=o código do fluxo criado
```

6. Gere o segredo dos cookies, direto para o arquivo:

```powershell
Add-Content .env.local "`nADULT_GATE_SECRET=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
```

## 4. Validar (faço com você)

Com o `.env.local` preenchido, me avise: eu rodo os testes sem ler nem mostrar os valores na conversa.

```powershell
corepack pnpm adult:dev
```

| Teste | Esperado |
| --- | --- |
| `Verificar minha idade` em `http://localhost:3130/adultos`, caso aprovado | volta com acesso |
| Caso recusado e caso em dúvida | volta sem acesso |
| Denunciar um registro fictício como `exploração`, texto `TESTE` | ficha some, chega aviso |
| `corepack pnpm adult:reports list`, depois `uphold <protocolo> --by <nome>` | denúncia aparece e fecha |
| `backup` e restauração em um banco vazio | dados de volta |

O ambiente de teste da Didit simula resultados (segundo a documentação, por idade só em alguns
tipos de fluxo) e **não verifica ninguém**. A conferência real é com chave `sk_live_`, com você
mesmo, antes de abrir.

Atenção: os testes de navegador deste projeto também leem o `.env.local`; comente as linhas
`ADULT_` antes de rodá-los, para não gravar no banco real.

## 5. Só no dia da publicação

No hPanel entram apenas: `ADULT_DATABASE_URL`, `ADULT_AGE_PROVIDER`, `ADULT_DIDIT_API_KEY`
(`sk_live_`), `ADULT_DIDIT_WORKFLOW_ID`, `ADULT_GATE_SECRET`, `ADULT_ALERT_BOT_TOKEN`,
`ADULT_ALERT_CHAT_ID`. Nunca as do administrador, do moderador ou a frase de cópia.

## Comunidades

Preencha, em `imports/adult-candidatos.csv`, as colunas de revisão de **cada** comunidade que você
examinar. Só linhas com todas confirmadas, revisor e data viram entrada em
`data/adult-catalog.json`. Na dúvida, não. Comece com poucas. Como o repositório é público, a
entrada fica visível quando for enviada: envie só perto da publicação.
