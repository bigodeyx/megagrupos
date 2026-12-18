# Etapa 2 — Plano técnico do banco de dados

Status: **proposta para revisão. Nada deste plano foi implementado.** Nenhum serviço foi contratado, nenhum banco foi instalado e o site não foi publicado.
Base: `docs/DATABASE.md`, `docs/ARCHITECTURE.md`, `docs/SEO.md`, `docs/ROADMAP.md` e `AGENTS.md`. Onde este plano refina ou diverge dos documentos, a divergência está marcada como **[DIVERGÊNCIA]** e deve ser decidida pelo proprietário (`CLAUDE.md`).

## 0. Decisão estratégica do proprietário (registrada)

O MegaGrupos será desenvolvido **integralmente do zero, incluindo a sua base de comunidades**. **Não haverá importação nem migração de dados do TeleGruposBrasil**; os dois projetos permanecem independentes. Consequências para esta etapa:

- Não existem, e não serão criados, scripts, tabelas, colunas ou formatos de importação de outro catálogo (nem de dumps, exportações ou raspagem de outro site). O schema não carrega campos de origem externa.
- **Nenhuma deduplicação contra outro projeto**: a unicidade vale apenas dentro do próprio banco do MegaGrupos.
- Toda comunidade real entra por **submissão** (formulário público, etapa 5) ou por **curadoria editorial** própria, sempre com moderação. Os únicos dados em massa são os **sintéticos** de desenvolvimento e benchmark (`is_synthetic = true`), que nunca são publicados.
- Em produção o catálogo **começa vazio**. Impactos já considerados: sitemap e páginas indexáveis só com conteúdo real e publicado (`SEO.md`: sem páginas rasas); a estratégia de aquisição das primeiras comunidades é decisão de produto, fora do escopo do banco (ver riscos, seção 14).
- A regra anterior de `DATABASE.md` ("Nunca importar registros do outro projeto automaticamente") fica **superada por uma regra mais forte**: nenhuma importação, automática ou manual.

Convenção de confiança: o que foi **medido ou verificado** neste ambiente está dito como tal. O que é **hipótese** (tamanhos, desempenho, custos) está marcado como hipótese e só vira fato com os benchmarks da seção 9.

---

## 1. Ambiente verificado (fatos)

| Item | Valor |
|---|---|
| SO da máquina de desenvolvimento | Windows 11 Home Single Language, build 26200 (não é Windows 10; ver seção 8.3) |
| CPU / RAM | Intel i3-1115G4, 2 núcleos / **7,7 GB de RAM** |
| Disco livre em C: | cerca de 68 GB |
| WSL 2 | presente (distribuição padrão: kali-linux, versão 2); hypervisor ativo |
| Docker, psql, PostgreSQL | **não instalados** |
| Node / pnpm | Node 22.14.0 (desatualizado; 22.24.0 disponível) / pnpm 11.29.1 via corepack |
| Drizzle no registro npm | `drizzle-orm` **0.45.4** e `drizzle-kit` **0.31.11** são as versões estáveis (`latest`). A linha 1.0 só existe como beta/RC (`rc`: 1.0.0-rc.6). |

A RAM de 7,7 GB pesa na escolha do banco local (seção 8).

## 2. Decisões técnicas propostas

| Tema | Proposta | Motivo |
|---|---|---|
| Versão do PostgreSQL | **17** como alvo de compatibilidade; validar também na 18. Não usar recursos exclusivos da 18 (por exemplo `uuidv7()` nativo). | Maximiza compatibilidade com provedores gerenciados e com o instalador do Windows. Confirmar a versão suportada por cada provedor na hora da escolha. |
| ORM | **Drizzle `drizzle-orm@0.45.4` + `drizzle-kit@0.31.11`**, versões exatas. Não adotar 1.0 RC em produção. Reavaliar quando a 1.0 for estável. | Estável. A linha 1.0 muda a forma como as migrations são identificadas e outros detalhes; adotá-la antes de estabilizar custaria retrabalho. |
| Driver | **`pg` (node-postgres)** com `Pool`. Alternativa: `postgres` (postgres.js). | `pg` é o mais compatível com poolers e provedores, e é suportado de primeira classe pelo Drizzle. |
| Validação | Sem Zod nesta etapa. Normalização de URL e validações de domínio como funções puras testadas. | "Evitar dependências desnecessárias". Zod entra na etapa de submissões (formulário). |
| Chave primária | `bigint GENERATED ALWAYS AS IDENTITY` interno; **slug** como identificador público. | Compacta, ordenada, ótima para paginação por cursor e índices. Slug evita expor contagem de registros. |
| Enumerações | `text` + `CHECK (... IN (...))`, e não `CREATE TYPE ... ENUM`. | Alterar enum no Postgres é pior de migrar; CHECK é trivial de evoluir por migration. |
| Tempo | `timestamptz` sempre, em UTC. `created_at`/`updated_at` com `DEFAULT now()`; `updated_at` mantido por **trigger** (não depende de cada caminho de código). | Consistência e prevenção de esquecimento. |
| Exclusão | Comunidades **não** são apagadas pela aplicação: usam `status` (`archived`/`rejected`). Exclusão física só por exigência LGPD ou ordem legal, via procedimento documentado. | Preserva URLs e permite responder 410/301 no SEO; mantém auditoria. |
| Seeds | Apenas sintéticos, marcados (`is_synthetic`), bloqueados fora de ambiente local. Nenhum dado real de outro projeto. | `AGENTS.md`: não inventar comunidades; decisão estratégica do proprietário (seção 0): base construída do zero, sem importação. |

## 3. Modelo de dados

Nomes de tabelas e colunas em inglês, `snake_case`. A interface pública permanece em pt-BR (decisão do bootstrap).

### 3.1 Tabelas da etapa 2

**`communities`**
- `id` bigint identity PK
- `type` text NOT NULL, CHECK in (`group`,`channel`)
- `slug` text NOT NULL **UNIQUE**, CHECK de formato `^[a-z0-9]+(-[a-z0-9]+)*$` e tamanho máximo
- `title` text NOT NULL (CHECK de tamanho e `btrim(title) <> ''`)
- `description` text NULL (CHECK de tamanho máximo)
- `telegram_username` text NOT NULL, minúsculo, CHECK de formato (`^[a-z][a-z0-9_]{3,30}[a-z0-9]$`, a confirmar contra a regra vigente do Telegram)
- `normalized_telegram_url` text NOT NULL **UNIQUE**, CHECK `= 'https://t.me/' || telegram_username`
- `language` text NOT NULL DEFAULT `'pt-BR'`
- `status` text NOT NULL DEFAULT `'pending'`, CHECK in (`pending`,`published`,`rejected`,`archived`)
- `verification_status` text NOT NULL DEFAULT `'unknown'`, CHECK in (`unknown`,`active`,`invalid`)
- `last_verified_at` timestamptz NULL
- `members_count` integer NULL CHECK `>= 0`; `members_count_source` text NULL; `members_count_at` timestamptz NULL. CHECK: os três são todos nulos ou todos preenchidos (contagem **sempre** com fonte e data; nunca inventada).
- `published_at` timestamptz NULL. CHECK: `status = 'published'` implica `published_at IS NOT NULL`.
- `is_synthetic` boolean NOT NULL DEFAULT false
- `created_at`, `updated_at` timestamptz NOT NULL
- `search_vector` tsvector **GENERATED ALWAYS ... STORED** (seção 6)
- `search_text` text **GENERATED ALWAYS ... STORED** (título normalizado sem acento, para trigramas; seção 6)

Escopo de links: o modelo aceita **apenas** links públicos `https://t.me/<username>`. Convites privados (`t.me/+...`, `joinchat`) ficam fora, porque são segredos de acesso e não são indexáveis. **[DECISÃO DO PROPRIETÁRIO]** confirmar essa restrição.

**`categories`**
- `id` bigint identity PK; `slug` UNIQUE; `name` NOT NULL; `description` NULL; `parent_id` bigint NULL FK para `categories(id)` `ON DELETE RESTRICT`; `position` integer NOT NULL DEFAULT 0; `created_at`/`updated_at`.
- Hierarquia limitada a **2 níveis** (regra de domínio) e sem ciclos: CHECK `parent_id <> id` e validação no serviço/trigger. Índice em `parent_id`.

**`community_categories`**
- PK composta (`community_id`, `category_id`), ambas FK. `community_id` `ON DELETE CASCADE` (só se aplica a exclusão física, que é exceção); `category_id` `ON DELETE RESTRICT`.
- Índice reverso (`category_id`, `community_id`) para listar por categoria.
- Limite de categorias por comunidade (por exemplo 3) como regra de serviço, para evitar páginas rasas e spam de categorização.

**`submissions`**
- `id`, `type`, `title`, `description`, `raw_telegram_url` (como enviado), `normalized_telegram_url` (resultado da normalização), `language`, `proposed_category_slugs` (text[]), `status` (`received`,`approved`,`rejected`,`duplicate`,`spam`), `contact` (e-mail opcional, minimizado e privado), `reviewed_at`, `community_id` (FK nula, preenchida na aprovação), `created_at`.
- **UNIQUE parcial** em `normalized_telegram_url` onde `status = 'received'`: impede submissões pendentes duplicadas.
- Não armazenar IP nem user agent no banco nesta etapa (minimização LGPD); o rate limit fica na borda ou em memória (etapa de administração/segurança).
- `contact` tem prazo de retenção a definir **[DECISÃO DO PROPRIETÁRIO]** (sugestão: apagar o contato X dias após a decisão).

**`reports`**
- `id`, `community_id` FK, `reason` (CHECK em lista fechada: `dead_link`, `illegal`, `minors`, `fraud`, `spam`, `copyright`, `other`), `details` (limitado), `reporter_contact` (opcional, privado), `status` (`open`,`reviewing`,`actioned`,`dismissed`), `created_at`, `resolved_at`.
- Índices: (`status`, `created_at`) e (`community_id`).

**`verification_logs`** (append-only)
- `id`, `community_id` FK, `outcome` (`active`,`invalid`,`unknown`,`error`), `method` (texto controlado, ex.: `manual`), `evidence_summary` (limitado, **sem dados pessoais**), `checked_at`.
- Índice (`community_id`, `checked_at DESC`). Candidata a particionamento por mês em escala alta (seção 9.4).

### 3.2 Fora da etapa 2
- **`users`, roles e `admin_audit_logs`**: dependem do provedor de autenticação, que ainda está pendente (`DECISIONS.md`). Ficam para a etapa 5. **[DIVERGÊNCIA leve]** `DATABASE.md` lista `admin_audit_logs` no modelo inicial; o plano adia a tabela para evitar um `actor_id` sem chave estrangeira. Alternativa: criar já com `actor_id` nulo e sem FK. **[DECISÃO DO PROPRIETÁRIO]**
- Contadores materializados, favoritos, avaliações e métricas de cliques.
- **Qualquer mecanismo de importação** de dados de outro projeto ou site (decisão estratégica, seção 0).

### 3.3 Esboço do DDL central (ilustrativo)

```sql
CREATE TABLE communities (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('group','channel')),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80),
  title text NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
  description text CHECK (length(description) <= 2000),
  telegram_username text NOT NULL CHECK (telegram_username ~ '^[a-z][a-z0-9_]{3,30}[a-z0-9]$'),
  normalized_telegram_url text NOT NULL UNIQUE
    CHECK (normalized_telegram_url = 'https://t.me/' || telegram_username),
  language text NOT NULL DEFAULT 'pt-BR',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','published','rejected','archived')),
  verification_status text NOT NULL DEFAULT 'unknown'
    CHECK (verification_status IN ('unknown','active','invalid')),
  last_verified_at timestamptz,
  members_count integer CHECK (members_count >= 0),
  members_count_source text,
  members_count_at timestamptz,
  published_at timestamptz,
  is_synthetic boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((members_count IS NULL) = (members_count_source IS NULL)
     AND (members_count IS NULL) = (members_count_at IS NULL)),
  CHECK (status <> 'published' OR published_at IS NOT NULL)
);
```

As colunas geradas e os índices de busca estão na seção 6. O DDL final sai do schema Drizzle e de migrations SQL revisadas, não deste esboço.

## 4. Integridade e prevenção de duplicidades

1. **Normalização única e testada** de URLs do Telegram, em função pura (`normalizeTelegramUrl`): aceita `t.me/x`, `https://t.me/x`, `http://t.me/x`, `telegram.me/x`, `www.`, `@x`, barra final, `?query` e `#fragmento`; converte o usuário para minúsculas; rejeita convites privados, caminhos extras, hosts diferentes e usuário fora do formato. Retorna erro tipado, nunca "tenta adivinhar".
2. **Defesa em camadas**: a aplicação normaliza e consulta; o banco é a fonte final da verdade com `UNIQUE (normalized_telegram_url)` e CHECK que amarra a URL ao `telegram_username`. Concorrência: duas submissões simultâneas do mesmo link resultam em uma violação de unicidade tratada como "duplicado", e não em duas linhas.
3. **Slug**: gerado de forma determinística a partir do título, com sufixo numérico em colisão, dentro de transação com retry em violação de `UNIQUE`. O slug de comunidade publicada **não muda** (URL estável); se mudar, gera redirect 301 (tabela `slug_redirects`, em etapa posterior).
4. Um `username` do Telegram é único no Telegram: a unicidade vale **entre grupos e canais**, e não por tipo.
5. **Máquina de estados** de `status` (`pending → published | rejected`; `published ⇄ archived`; `rejected → pending` por revisão) validada no serviço e coberta por testes. O banco garante o estado inicial e as combinações inválidas via CHECK.
6. Transações: aprovar uma submissão cria a comunidade, vincula categorias e marca a submissão, tudo na mesma transação.
7. FKs com `ON DELETE RESTRICT` por padrão; `CASCADE` só onde a exclusão física é exceção documentada.

## 5. Migrations

- `drizzle-kit generate` produz SQL versionado e commitado; **`drizzle-kit push` não é usado** além de experimentos locais descartáveis.
- Toda migration é revisada como SQL (PR). Migrations destrutivas (DROP, perda de dados, reescrita de tabela grande) exigem autorização explícita, conforme `AGENTS.md`.
- Extensões (`pg_trgm`, `unaccent`) e a configuração de busca em português entram como **migration SQL customizada** (`drizzle-kit generate --custom`), pois o Drizzle não modela configurações de busca textual.
- Estratégia **expand/contract** para alterações futuras sem indisponibilidade: adicionar, migrar dados, trocar uso, remover depois.
- Sem rollback automático "para baixo": correção por nova migration e por backup/restauração (seção 10).
- CI: sobe um PostgreSQL efêmero como service container, aplica todas as migrations a partir do zero, roda `drizzle-kit check` e os testes de integração. Credenciais de teste descartáveis ficam no workflow (valores de teste, nunca de produção).
- Um script `db:migrate` explícito; **nenhuma migration roda automaticamente no build ou no start**.
- Tabelas, colunas e índices criados fora do schema Drizzle (colunas geradas, config de busca) ficam documentados para que `drizzle-kit` não os remova.

## 6. Busca textual em português

### 6.1 Configuração
- Extensões: `unaccent` e `pg_trgm` (ambas do pacote contrib; verificar disponibilidade em cada provedor).
- Configuração própria `pt_unaccent`: cópia de `portuguese` com `unaccent` aplicado antes do `portuguese_stem`, para "educacao" encontrar "educação". Criada em migration SQL.
- `search_vector` (coluna gerada, armazenada): `setweight(to_tsvector('pt_unaccent', title), 'A') || setweight(to_tsvector('pt_unaccent', coalesce(description, '')), 'B')`.
- `search_text` (coluna gerada): título em minúsculas e sem acento, usando uma função `IMMUTABLE` de envoltório sobre `unaccent` (necessária porque `unaccent` não é imutável por padrão). Essa função precisa de `search_path` fixo por segurança. É um **risco técnico conhecido** e será validado nos testes.

### 6.2 Índices de busca
- `GIN (search_vector)`.
- `GIN (search_text gin_trgm_ops)` para tolerância a erros de digitação e busca por prefixo/similaridade.

### 6.3 Consulta
- Entrada do usuário via `websearch_to_tsquery('pt_unaccent', $1)` (aceita texto livre sem erro de sintaxe) com parâmetros sempre vinculados.
- Ordenação por `ts_rank_cd` com pesos, com desempate por `id`. Filtro obrigatório `status = 'published'`.
- Se a busca textual devolver poucos resultados, complementar com `similarity(search_text, $1)`.
- Páginas de busca interna são `noindex` (já definido em `SEO.md`) e limitadas em profundidade (por exemplo, no máximo N páginas), o que torna `OFFSET` limitado aceitável nelas.
- **Sem sinal de popularidade inventado**: a ordenação padrão é por relevância na busca, e por recência de publicação nas listagens. Contagem de membros só quando houver fonte e data.

### 6.4 Limites e alternativas
Ver seção 9.5 sobre quando considerar Typesense/Meilisearch (não agora).

## 7. Índices e paginação

| Uso | Índice (proposto) |
|---|---|
| Ficha por slug | `UNIQUE (slug)` |
| Dedupe por link | `UNIQUE (normalized_telegram_url)` |
| Listagem pública por tipo, recência | parcial: `(type, published_at DESC, id DESC) WHERE status = 'published'` |
| Listagem geral recente | parcial: `(published_at DESC, id DESC) WHERE status = 'published'` |
| Moderação (fila) | `(status, updated_at)` |
| Por categoria | `community_categories (category_id, community_id)` |
| Busca | `GIN(search_vector)`, `GIN(search_text gin_trgm_ops)` |
| FKs | índice em todas as colunas de FK que não sejam o prefixo de uma PK/UNIQUE |
| Logs | `verification_logs (community_id, checked_at DESC)` |

Regras:
- **Cada índice precisa de uma consulta que o justifique**, validada com `EXPLAIN (ANALYZE, BUFFERS)` em dados sintéticos; índice sem uso é removido.
- **Paginação por cursor (keyset)** em APIs e feeds: `WHERE (published_at, id) < ($1, $2) ORDER BY published_at DESC, id DESC LIMIT n`.
- **Páginas públicas numeradas** (`/grupos?pagina=2`, necessárias para SEO com links rastreáveis): `OFFSET` com **limite de profundidade** definido, e `COUNT(*)` evitado em tempo real; totais por categoria vêm de contadores mantidos separadamente (etapa de catálogo). **[Risco]** `OFFSET` fundo e `COUNT(*)` em 1M de linhas são os pontos de custo previsíveis.
- Sem `SELECT *` em listagens; colunas projetadas e listagens sem `description` completa.

## 8. Banco local e hospedado: comparação

Todos os preços e requisitos abaixo vêm de buscas na web feitas hoje, **de qualidade mista**. Nenhum foi confirmado na página oficial de cada provedor. Valores de preço **devem ser reconfirmados no momento da decisão** e não são cotação.

### 8.1 Local (desenvolvimento e testes)

| Opção | Custo | Desempenho / peso | Windows | Observações |
|---|---|---|---|---|
| **A. PostgreSQL nativo (instalador EDB)** | Gratuito | Leve (processo nativo, sem virtualização). Bom para 7,7 GB de RAM | O instalador é hospedado pela EDB e o site oficial lista como testadas versões de Windows Server; versões desktop costumam funcionar, mas **não são listadas como testadas** | Inclui contrib. Versão pode diferir da do CI/produção. Exige instalação com privilégios |
| **B. Docker Desktop + WSL 2** | Gratuito para empresa com menos de 250 funcionários e menos de US$ 10 milhões de receita (termos citados nas fontes; confirmar) | Mais pesado: VM do WSL 2 consome RAM; com 7,7 GB convém limitar via `.wslconfig` | Windows 10/11 Home usam o backend WSL 2; Docker só suporta versões do Windows ainda dentro do ciclo de suporte da Microsoft | Paridade exata com CI e produção (imagem `postgres:17`), bancos descartáveis por teste, fácil de recriar |
| **C. Postgres em contêiner dentro do WSL 2 sem Docker Desktop (Docker Engine/Podman)** | Gratuito, sem licença do Desktop | Menos overhead que o Desktop | Há WSL 2 e uma distro (kali) já presente | Manual; sem interface gráfica |
| **D. PGlite (Postgres em WASM, em processo)** | Gratuito | Muito leve e rápido para testes | Funciona onde Node roda | **Só para testes de lógica.** Fidelidade de versão e extensões precisa de verificação; **não serve para benchmarks de desempenho** |

**Recomendação local:** **A (PostgreSQL 17 nativo)** para o desenvolvimento diário nesta máquina (7,7 GB de RAM, 2 núcleos), e o **CI com contêiner `postgres:17`** para paridade. B vira opção se a RAM aumentar ou se o proprietário valorizar contêineres descartáveis; não é necessário agora. Não depender de PGlite para validar busca ou desempenho.

### 8.2 Hospedado (staging/produção, ainda sem contratação)

| Opção | Custo (fontes, a confirmar) | Pontos fortes | Pontos fracos / riscos para este projeto |
|---|---|---|---|
| **Neon** (Postgres serverless) | Plano Free; pago por uso: o texto de preços encontrado cita US$ 0,106 por CU-hora (Launch) e US$ 0,35 por GB-mês | Ramificação (branches) por PR, escala a zero, bom para staging. Fonte de terceiros cita região de São Paulo (`aws-sa-east-1`) | Escala a zero pode causar **partida a frio** no primeiro acesso (impacto em TTFB quando o cache ISR não cobrir); evitar suspensão em produção custa mais. Conexões exigem atenção com pooler |
| **Supabase** | Plano Pro citado a US$ 25/mês com 8 GB de disco incluídos (excedente: fontes divergem, US$ 0,125 a 0,195/GB) | Postgres completo com extensões, painel e backups | Pacote inclui serviços não necessários (auth, storage, APIs); plano gratuito pausa por inatividade. Região e extensões `pg_trgm`/`unaccent` não confirmadas nas buscas |
| **AWS RDS / Aurora (sa-east-1)** | A cotar | Maduro, PITR, região no Brasil | Custo e operação mais altos para um projeto pequeno; complexidade de rede |
| **VPS com Postgres próprio** (qualquer provedor) | A cotar; geralmente o menor custo por recurso | Controle total, previsível | **Nós operamos tudo**: backup, restauração testada, atualização de segurança, monitoramento. Latência depende da região do VPS |
| **Postgres gerenciado do provedor da aplicação** (Railway, Render, Fly etc.) | A cotar | Colocalizado com a aplicação, simples | A hospedagem da aplicação ainda **não foi decidida** (`DECISIONS.md`); a escolha do banco deve acompanhar a dela |

**Recomendação hospedada (sem contratar agora):** decidir banco e hospedagem **juntos** na etapa 8. Critérios: região no Brasil ou latência medida, backups com **restauração testada**, PITR, extensões `pg_trgm` e `unaccent`, preço previsível, sem partida a frio em produção, e uma saída de portabilidade (Postgres padrão, sem recursos proprietários). Nesta etapa, nenhum serviço é contratado e `DATABASE_URL` aponta apenas para o Postgres local ou de CI.

### 8.3 Windows 10
A máquina de desenvolvimento detectada é **Windows 11 Home**, e não Windows 10. Se existir outra máquina com Windows 10: o instalador do PostgreSQL não lista Windows 10 como plataforma testada (só versões Server); o Docker Desktop só suporta versões do Windows ainda dentro do ciclo de suporte da Microsoft; Node 22, pnpm e Next.js não dependem do SO. Portanto, **não contar com Windows 10** como ambiente suportado. A validação oficial de compatibilidade fica no CI (Linux), com o SO local usado só para desenvolvimento.

## 9. Escalabilidade: 100 mil e, no futuro, 1 milhão de comunidades

Todas as estimativas abaixo são **hipóteses a medir**, não resultados.

### 9.1 Ordem de grandeza (hipótese)
Com linhas de cerca de 1 a 2 KB (título, descrição curta, metadados), 1 milhão de comunidades teria da ordem de 1 a 2 GB de tabela, mais índices GIN e trigramas que costumam somar de uma a duas vezes o tamanho da tabela. É uma carga **pequena para o Postgres**; a faixa de risco é a **memória disponível** para manter índices quentes em cache e o custo de consultas sem índice adequado, e não o volume bruto.

### 9.2 Plano de benchmark sintético (cenários 10k, 100k, 1M)
- Gerador em **SQL com `generate_series`** (não via ORM) para criar volumes grandes rapidamente, com texto em português sintético variado (distribuição de palavras realista, acentos, categorias distribuídas de forma não uniforme).
- Dados **inteiramente gerados**, sem nomes, textos ou links copiados de nenhum site ou projeto. Todas as linhas com `is_synthetic = true`; o script **recusa executar** se `DATABASE_URL` não for local/CI.
- Consultas medidas: ficha por slug; listagem recente por tipo e por categoria (primeira página e páginas profundas); busca por termo comum, raro, com acento e com erro de digitação; fila de moderação.
- Instrumentos: `EXPLAIN (ANALYZE, BUFFERS)`, `pg_stat_statements`, tamanhos de tabelas/índices (`pg_total_relation_size`), tempo de `INSERT` em lote e de `VACUUM`/`ANALYZE`.
- Carga: ferramenta de carga leve (`autocannon` ou `k6`; **dependência de desenvolvimento a aprovar**) com concorrência e duração definidas no relatório. Meta de referência já documentada: **p95 ≤ 200 ms** na busca sob carga definida.
- Entrega: relatório com hardware, versão do Postgres, parâmetros e resultados **reais**, sem extrapolar de 100k para 1M.

### 9.3 Mitigações previstas (aplicadas só se a medição pedir)
- Contadores por categoria e totais mantidos em tabela própria (atualização por job), em vez de `COUNT(*)`.
- Profundidade máxima de paginação pública; cursor em APIs.
- Índices parciais para o recorte publicado (já previstos); `fillfactor` e ajuste de autovacuum em tabelas com muita escrita.
- `pg_stat_statements` e logs de consultas lentas habilitados em staging.

### 9.4 Crescimento de logs
`verification_logs` e, depois, `admin_audit_logs` crescem sem parar: política de **retenção** (resumo antigo agregado ou removido) e, se necessário, **particionamento mensal** por `checked_at`. Particionar só quando a medição justificar, pois adiciona complexidade a chaves e unicidades.

### 9.5 Quando considerar outros componentes
Em linha com `ARCHITECTURE.md` e a decisão do proprietário: **Redis, Typesense, Meilisearch ou Elasticsearch não entram** agora. Reavaliar quando, depois do ajuste de índices e de consultas, a busca real ficar acima da meta de p95 sob a carga prevista, ou quando surgirem requisitos de busca (facetas complexas, tolerância a erro de digitação avançada) que o Postgres não atenda de forma razoável. Réplica de leitura e pooler (PgBouncer ou o do provedor) entram antes de um motor de busca separado.

## 10. Segurança, privacidade, backup e conformidade

- Papéis separados no banco quando houver mais de um ambiente: `migrator` (DDL) e `app` (DML apenas). Em produção, o papel da aplicação **não** é dono do schema.
- `verification_logs` e a futura tabela de auditoria são **append-only** para o papel da aplicação (`REVOKE UPDATE, DELETE`).
- Consultas sempre parametrizadas (Drizzle ou parâmetros do `pg`); nenhum SQL montado por concatenação com entrada do usuário.
- `DATABASE_URL` só em variáveis de ambiente, nunca no repositório; `.env.example` mantém apenas um exemplo local sem segredo. Logs nunca imprimem a string de conexão.
- Conexão TLS obrigatória em ambientes hospedados.
- LGPD: dados pessoais limitados a `contact` em submissões e denúncias; minimização, prazo de retenção e procedimento de exclusão sob pedido do titular. Nenhum dado de menores; denúncias de conteúdo ilegal ou de menores têm prioridade no fluxo de moderação (etapa 5).
- Backups: política por ambiente, com **teste de restauração** documentado antes do lançamento (`ARCHITECTURE.md`). Local não precisa de backup; staging e produção sim.

## 11. Moderação (no que o banco precisa suportar nesta etapa)
- Estados e transições de `communities`, `submissions` e `reports` (seções 3 e 4) e a fila de revisão com índice dedicado.
- `verification_logs` como evidência temporal; `verification_status` e `last_verified_at` na ficha são atualizados na mesma transação que insere o log.
- A interface de moderação, a autenticação, o RBAC e a auditoria completa pertencem à **etapa 5**.

## 12. Testes (reais, contra PostgreSQL de verdade)

- **Integração com Postgres real** (local ou service container no CI), nunca mocks de banco, cobrindo:
  - migrations aplicadas do zero e em ordem;
  - violações esperadas: slug duplicado, URL duplicada (todas as variações de escrita), CHECKs de status, formato de slug e de username, contagem de membros sem fonte, `published` sem `published_at`, FKs;
  - transação de aprovação de submissão (atomicidade);
  - concorrência: duas inserções simultâneas do mesmo link resultam em uma só linha;
  - busca em português: acento, plural/singular (stemming), prefixo, erro de digitação, ordenação por peso, `status <> 'published'` nunca retorna;
  - o seed recusa execução fora de ambiente local.
- **Unitários**: `normalizeTelegramUrl` (tabela extensa de casos), geração de slug, máquina de estados.
- **Verificação de uso de índices**: teste que roda `EXPLAIN` em 10k linhas sintéticas e falha se uma consulta crítica fizer varredura sequencial (os números de 100k/1M ficam no relatório de benchmark, não no CI, para não deixar o CI lento).
- O CI continua sem segredos de produção.

## 13. Estrutura de código e entregas da etapa 2 (quando aprovada)

Criado **somente** na etapa 2 (sem nenhum código de importação):
```
src/db/
  schema/            # tabelas Drizzle (communities, categories, ...)
  client.ts          # Pool do pg + drizzle()
  migrate.ts         # script explícito de migração
drizzle/             # migrations SQL geradas e revisadas (+ migration custom de busca)
drizzle.config.ts
scripts/seed.ts      # seeds sintéticos (bloqueado fora de local)
scripts/bench/       # gerador sintético e consultas de benchmark
src/modules/catalog/domain/  # normalizeTelegramUrl, slug, estados (só o necessário)
tests/integration/
```
Scripts novos: `db:generate`, `db:migrate`, `db:seed`, `db:check`, `test:integration`. Dependências novas (a aprovar): `drizzle-orm`, `pg` e `@types/pg`; em desenvolvimento, `drizzle-kit` e (opcional) uma ferramenta de carga. Cada uma com versão exata e justificativa no PR.

Divisão sugerida em PRs pequenos (cada um com testes reais e revisão):
1. Ambiente: banco local, `DATABASE_URL` de exemplo, CI com service container, cliente e health check do banco.
2. Schema e migrations (comunidades, categorias, vínculo) + testes de integridade.
3. Domínio: normalização de URL, slug, estados + testes.
4. Busca: extensões, configuração `pt_unaccent`, colunas geradas, índices + testes de busca.
5. Submissões, denúncias e logs de verificação (somente tabelas e regras de dados).
6. Seeds sintéticos e benchmark 10k/100k/1M com relatório de resultados.

Critérios de aceitação da etapa: migrations reproduzíveis do zero; todas as restrições de integridade cobertas por testes que falham sem elas; relatório de benchmark real com 10k e 100k (1M se o hardware permitir, ou declarado como não executado); nenhuma credencial no repositório; nenhuma migration destrutiva; documentação atualizada.

## 14. Riscos e pontos em aberto

| Risco | Mitigação |
|---|---|
| Colunas geradas com `unaccent` exigem função imutável de envoltório | Testar cedo; alternativa: coluna normalizada preenchida por trigger |
| `drizzle-kit` pode tentar remover objetos criados por SQL customizado | Documentar e testar `drizzle-kit check` no CI |
| Drizzle 1.0 em RC | Fixar 0.45.4/0.31.11; reavaliar quando a 1.0 for estável |
| RAM local limitada (7,7 GB) | Postgres nativo; benchmarks de 1M podem exigir máquina maior ou serem adiados e declarados |
| Regras de formato de username do Telegram | Confirmar na documentação oficial antes de fixar o CHECK |
| Dados sintéticos com usernames reais por coincidência | `is_synthetic`, nunca renderizar em produção, sem requisição de rede; faixa de nomes claramente sintética |
| Catálogo começa vazio em produção (sem importação) | Aquisição das primeiras comunidades por submissões e curadoria própria é decisão de produto/editorial (fora do banco); até lá, publicar só páginas com conteúdo real, home e institucionais indexáveis, e sitemap só com URLs populadas; planejar conteúdo original e curadoria na etapa 9 |
| Escolha de hospedagem ainda aberta | Decidir banco e hospedagem juntos na etapa 8; nada contratado agora |
| Preços e requisitos desta pesquisa são de fontes mistas | Reconfirmar nas páginas oficiais na hora da decisão |

## 15. Decisões que dependem do proprietário

1. Banco local: **PostgreSQL 17 nativo** (recomendado para esta máquina) ou Docker Desktop.
2. Escopo de links: aceitar **apenas** `t.me/<username>` públicos, rejeitando convites privados.
3. Retenção do contato em submissões e denúncias (prazo).
4. `admin_audit_logs`: adiar para a etapa 5 (recomendado) ou criar agora sem FK de ator.
5. Autorizar as dependências novas listadas na seção 13 e uma ferramenta de carga de desenvolvimento.
6. Confirmar que o Drizzle permanece na linha estável 0.45.x até a 1.0 ser estável.
7. Instalar o PostgreSQL local (a instalação só ocorre após a aprovação deste plano).
8. **Já decidido (seção 0):** base de comunidades construída do zero, sem importação de dados do TeleGruposBrasil. Em aberto apenas a estratégia de curadoria e submissões iniciais (produto).

## Fontes consultadas (pesquisa web; qualidade mista, confirmar nas páginas oficiais)
- Neon: [preços](https://neon.com/pricing) e [plano gratuito](https://neon.com/docs/introduction/free-plan)
- Supabase: [preços](https://supabase.com/pricing)
- Docker: [instalação no Windows](https://docs.docker.com/desktop/setup/install/windows-install/)
- PostgreSQL: [instaladores para Windows](https://www.postgresql.org/download/windows/)
- Drizzle: [versões](https://orm.drizzle.team/docs/latest-releases) e [busca textual com colunas geradas](https://orm.drizzle.team/docs/guides/full-text-search-with-generated-columns)
