# Etapa 2, entrega 1: PostgreSQL local, conexão Drizzle e testes de integração

Status: **plano para aprovação. Nada foi instalado, baixado ou implementado.** Base: `docs/STAGE-2-DATABASE-PLAN.md` (aprovado e integrado). Esta entrega é **somente a fundação**: sem tabelas de domínio (comunidades, categorias etc.), sem busca, sem seção adulta. `ADULT_SECTION_ENABLED=false` e `ADULT_INDEXING_ENABLED=false` permanecem como padrão; essas variáveis ainda não existem no código e nada nesta entrega as lê ou habilita.

## 1. Pendências registradas
1. **Consolidar as referências jurídicas** (Lei 15.211/2025, Decreto 12.880/2026, orientações da ANPD, regras do Telegram) com assessoria jurídica; as buscas feitas até aqui não são parecer.
2. **Validar as restrições do banco durante a implementação:** FKs compostas `DEFERRABLE` (coerência etária), colunas geradas com `unaccent` (função imutável), índices parciais com literais, `drizzle-kit check` com SQL customizado, regra de formato de username do Telegram.
3. Reconfirmar nas páginas oficiais os preços e requisitos dos provedores antes de decidir hospedagem (etapa 8).

## 2. Verificações já feitas (somente leitura)
| Item | Resultado |
|---|---|
| Pacote winget | `PostgreSQL.PostgreSQL.17`, versão **17.12-4** (lançada em 2026-12-10), fornecedor PostgreSQL Global Development Group |
| Instalador | `https://get.enterprisedb.com/postgresql/postgresql-17.12-4-windows-x64.exe`, **416.766.016 bytes (cerca de 398 MiB)**, SHA-256 `26f260324a9e78330f8d7b2d5cac2e2aab32c6662cf38a9f11bb78f1e20315e2` (o winget confere o hash) |
| Máquina | Windows 11 Home, 7,7 GB de RAM, cerca de 68 GB livres, sem PostgreSQL, sem serviço `postgres*`, porta 5432 livre |
| Privilégios | A sessão **não** é administrador; o instalador exigirá elevação (UAC), que **só o proprietário pode aprovar** |
| npm (versões estáveis) | `drizzle-orm` 0.45.4, `drizzle-kit` 0.31.11, `pg` 8.23.1, `@types/pg` 8.23.1 |
| CI da `main` | success em `dca2d73` |

## 3. Instalação do PostgreSQL local (exige autorização explícita)
Para executar, preciso de **autorização para baixar o instalador** (arquivo `postgresql-17.12-4-windows-x64.exe`, fonte EDB/PostgreSQL via winget, ~398 MiB) e de **você presente para aprovar o UAC e digitar a senha do superusuário**. Uma senha que você digita no instalador não passa por mim.

Passos:
1. `winget install PostgreSQL.PostgreSQL.17 --source winget --interactive` (instalador gráfico, para você definir a senha de `postgres`).
2. No instalador: componentes **PostgreSQL Server** e **Command Line Tools**; desmarcar **pgAdmin 4** e **Stack Builder** (menos peso e menos superfície); porta **5432**; locale padrão do sistema; pasta de dados padrão.
3. Serviço `postgresql-x64-17`, início automático.
4. Segurança local: conferir `SHOW listen_addresses;` e, se não for `localhost`, definir `listen_addresses = 'localhost'` em `postgresql.conf` e reiniciar o serviço (exige administrador; faço o comando e você aprova). Conferir que `pg_hba.conf` só aceita `127.0.0.1/32` e `::1/128` com `scram-sha-256`. Nenhuma regra de firewall de entrada será criada.
5. Adicionar `C:\Program Files\PostgreSQL\17\bin` ao PATH **do usuário** (`psql`).
6. **Papéis e bancos** por script SQL que **você** executa com `psql -U postgres` (a senha é digitada por você no prompt): 
   - papel `megagrupos_migrator` (login, `CREATEDB`, dono de `megagrupos_dev`);
   - papel `megagrupos_app` (login, sem DDL; receberá apenas DML);
   - bancos `megagrupos_dev` e (criado dinamicamente pelos testes) `megagrupos_test_<id>`;
   - `CREATE EXTENSION pg_trgm; CREATE EXTENSION unaccent;` em `megagrupos_dev`.
   As senhas dos dois papéis são **geradas aleatoriamente por mim**, gravadas apenas em `.env.local` (ignorado pelo git) e no script de preparo gerado **fora do repositório**; não aparecem em commits, logs nem no chat.
7. Verificação: `psql` conecta; `SELECT version();`; `SELECT extname FROM pg_extension;` mostra `pg_trgm` e `unaccent`. **Se as extensões não estiverem disponíveis no instalador, a entrega para e o problema é reportado** (hipótese a validar: o pacote EDB inclui os módulos contrib).

Reversão: `winget uninstall PostgreSQL.PostgreSQL.17` e remover a pasta de dados, **somente com sua autorização** (apaga dados locais).

## 4. Implementação (branch `feat/db-foundation`, a partir da `main`)

### 4.1 Dependências (quatro, versões exatas, justificadas)
| Pacote | Tipo | Versão | Motivo |
|---|---|---|---|
| `drizzle-orm` | runtime | 0.45.4 | ORM e migrator aprovados |
| `pg` | runtime | 8.23.1 | driver node-postgres aprovado |
| `drizzle-kit` | dev | 0.31.11 | geração e verificação de migrations |
| `@types/pg` | dev | 8.23.1 | tipos |

Sem `dotenv` (Node 22 tem `process.loadEnvFile`), sem `tsx` (scripts em `.mjs`), sem Zod, sem ferramenta de carga. Se o pnpm 11 bloquear scripts de build de alguma dependência, a aprovação será explícita e mínima (`onlyBuiltDependencies`), nunca em massa. Sem `--force`; peers conferidos.

### 4.2 Arquivos
```
drizzle.config.ts              # dialect postgresql, out: ./drizzle, schema: ./src/db/schema
drizzle/0000_extensions.sql    # migration SQL customizada: CREATE EXTENSION IF NOT EXISTS pg_trgm, unaccent
drizzle/meta/                  # journal gerado pelo drizzle-kit
src/db/schema/index.ts         # vazio de tabelas de domínio nesta entrega (só o ponto de entrada)
src/db/config.ts               # lê DATABASE_URL; guarda "somente local" (abaixo)
src/db/client.ts               # Pool do pg + drizzle(); criação preguiçosa (sem conexão no import/build)
scripts/db-migrate.mjs         # aplica as migrations (explícito; nunca no build nem no start)
scripts/db-ping.mjs            # SELECT 1 e lista de extensões; sem endpoint HTTP público
tests/integration/*.test.ts    # testes contra PostgreSQL real
vitest.integration.config.ts   # projeto separado dos testes unitários
tests/integration/global-setup.ts
```
Sem rota HTTP de health check (evita expor informação do banco); o `db:ping` é script local.

### 4.3 Segurança e comportamento
- `DATABASE_URL` só por variável de ambiente (`.env.local`, ignorado pelo git). `.env.example` ganha **placeholders sem segredo** (`CHANGE_ME`).
- **Guarda de ambiente:** `src/db/config.ts` recusa host que não seja `localhost`, `127.0.0.1` ou `::1` (o serviço do CI usa `localhost`), a menos que `DATABASE_ALLOW_REMOTE=true`, padrão `false`, valor exato. Mesmo princípio fechado por padrão do `SITE_INDEXING_ENABLED`. Impede apontar testes ou migrations para um banco hospedado por engano.
- O **build e o `test:e2e` não dependem de banco** (cliente preguiçoso, sem import no app público).
- Logs nunca imprimem a string de conexão; erros mascaram a senha.
- Migrations só por `db:migrate`, nunca automáticas; nenhuma migration destrutiva.
- Scripts: `db:generate`, `db:migrate`, `db:check`, `db:ping`, `test:integration`. O `validate` roda `test:integration` **apenas se `DATABASE_URL_TEST` (ou equivalente) estiver definido**, e avisa claramente quando ignora; no CI ele sempre roda.

### 4.4 Testes de integração (reais, sem mocks de banco)
1. Conexão: `SELECT 1`; versão do servidor é 17.x.
2. Extensões `pg_trgm` e `unaccent` presentes e utilizáveis (`similarity('educacao','educação')`, `unaccent('ação')`).
3. **Migrations do zero:** cria um banco descartável `megagrupos_test_<id>` (papel com `CREATEDB`), aplica todas as migrations, confere o journal e **derruba o banco** ao final. Reaplicar é idempotente.
4. `drizzle-kit check` sem divergências.
5. A guarda recusa hosts remotos e aceita locais (teste unitário puro, sem banco).
6. Isolamento: o banco descartável nunca coincide com `megagrupos_dev`.

### 4.5 CI
Novo job (ou etapa) com `services: postgres:17` (healthcheck), credenciais **descartáveis** de teste no workflow (nunca de produção), `pnpm test:integration` após o build. Actions continuam fixadas por SHA; a imagem do serviço ficará por tag `17` nesta entrega (fixar por digest é melhoria futura). Permissões continuam `contents: read`.

### 4.6 Documentação
README: seção "Banco de dados local (Windows)", com instalação, variáveis e comandos; `docs/DECISIONS.md` com as escolhas desta entrega; `docs/ARCHITECTURE.md` (estrutura `src/db` agora existente).

### 4.7 Critérios de aceitação
- `pnpm validate` (lint, typecheck, format:check, test, build, test:e2e) e `pnpm test:integration` passam localmente; CI verde com o serviço PostgreSQL.
- Banco local acessível apenas em `localhost`; extensões disponíveis.
- Nenhuma credencial em arquivos versionados; `git grep` por senhas e por `DATABASE_URL` com valores reais sem resultados.
- Nenhuma tabela de domínio criada; nenhuma migration destrutiva.
- Relatório com versões instaladas, resultados reais, limitações e próximos passos.

## 5. Riscos desta entrega
| Risco | Mitigação |
|---|---|
| UAC e senha exigem sua presença | O passo 3 é feito com você acompanhando |
| Instalador EDB sem `pg_trgm`/`unaccent` | Teste do passo 7; se faltar, parar e reportar |
| PostgreSQL ouvindo além de `localhost` | Passo 4 de segurança |
| RAM de 7,7 GB com Next dev, Chromium e PostgreSQL ao mesmo tempo | Serviço ocioso é leve; se necessário, início manual do serviço |
| Scripts de build do pnpm 11 bloqueados | Aprovação explícita e mínima |
| Banco local divergir da versão do CI | Ambos 17; a versão é verificada no teste |
| `drizzle-kit` com SQL customizado | `db:check` no CI |

## 6. Autorizações necessárias para executar
1. Baixar e instalar `PostgreSQL.PostgreSQL.17` (417 MB), com você aprovando o UAC e definindo a senha do superusuário.
2. Instalar as quatro dependências listadas.
3. Criar papéis e bancos locais pelo script SQL, executado por você.
4. Criar a branch `feat/db-foundation`, abrir PR e usar o CI com serviço PostgreSQL.
