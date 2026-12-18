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
- `status` text NOT NULL DEFAULT `'pending'`, CHECK in (`pending`,`published`,`rejected`,`archived`,`suspended`)
- `age_rating` text NOT NULL DEFAULT `'general'`, CHECK in (`general`,`adult`); atributo próprio, independente da categoria (seção 16.3). `UNIQUE (id, age_rating)` para as FKs compostas.
- `index_policy` text NOT NULL DEFAULT `'default'`, CHECK in (`default`,`noindex`) (seção 16.8)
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
- `id` bigint identity PK; `slug` UNIQUE; `name` NOT NULL; `description` NULL; `parent_id` bigint NULL; `position` integer NOT NULL DEFAULT 0; `created_at`/`updated_at`.
- Acrescentado na seção 16: `status` (`draft`,`published`,`hidden`), `age_scope` (`general`,`adult`), `index_policy`, metadados (`meta_title`, `meta_description`, `h1`, `intro_text`). `UNIQUE (id, age_scope)` e FK composta `(parent_id, age_scope) → categories(id, age_scope)` `ON DELETE RESTRICT`: a subcategoria herda o escopo do pai.
- Hierarquia limitada a **2 níveis** (regra de domínio) e sem ciclos: CHECK `parent_id <> id` e validação no serviço/trigger. Índice em `parent_id`.

**`community_categories`**
- PK composta (`community_id`, `category_id`). Coluna extra `age_rating` com FKs compostas `(community_id, age_rating) → communities(id, age_rating)` e `(category_id, age_rating) → categories(id, age_scope)` (seção 16.3): comunidade adulta só em categoria adulta e vice-versa. `community_id` `ON DELETE CASCADE` (só se aplica a exclusão física, que é exceção); `category_id` `ON DELETE RESTRICT`. `is_primary` opcional (seção 16.2).
- Índice reverso (`category_id`, `community_id`) para listar por categoria.
- Limite de categorias por comunidade (por exemplo 3) como regra de serviço, para evitar páginas rasas e spam de categorização.

**`submissions`**
- `id`, `type`, `title`, `description`, `raw_telegram_url` (como enviado), `normalized_telegram_url` (resultado da normalização), `language`, `proposed_category_slugs` (text[]), `suggested_category_name` (opcional), `proposed_age_rating` (`general`/`adult`, proposta do submissor; a moderação decide), `status` (`received`,`approved`,`rejected`,`duplicate`,`spam`), `contact` (e-mail opcional, minimizado e privado), `reviewed_at`, `community_id` (FK nula, preenchida na aprovação), `created_at`.
- **UNIQUE parcial** em `normalized_telegram_url` onde `status = 'received'`: impede submissões pendentes duplicadas.
- Não armazenar IP nem user agent no banco nesta etapa (minimização LGPD); o rate limit fica na borda ou em memória (etapa de administração/segurança).
- `contact` tem prazo de retenção a definir **[DECISÃO DO PROPRIETÁRIO]** (sugestão: apagar o contato X dias após a decisão).

**`reports`**
- `id`, `community_id` FK, `reason` (CHECK em lista fechada: `dead_link`, `illegal`, `minors`, `non_consensual_intimate`, `wrong_age_rating`, `fraud`, `spam`, `copyright`, `other`), `details` (limitado), `reporter_contact` (opcional, privado), `status` (`open`,`reviewing`,`actioned`,`dismissed`), `created_at`, `resolved_at`.
- Índices: (`status`, `created_at`) e (`community_id`).

**`verification_logs`** (append-only)
- `id`, `community_id` FK, `outcome` (`active`,`invalid`,`unknown`,`error`), `method` (texto controlado, ex.: `manual`), `evidence_summary` (limitado, **sem dados pessoais**), `checked_at`.
- Índice (`community_id`, `checked_at DESC`). Candidata a particionamento por mês em escala alta (seção 9.4).

### 3.2 Fora da etapa 2
- **`users`, roles e `admin_audit_logs`**: dependem do provedor de autenticação, que ainda está pendente (`DECISIONS.md`). Ficam para a etapa 5. **[DIVERGÊNCIA leve]** `DATABASE.md` lista `admin_audit_logs` no modelo inicial; o plano adia a tabela para evitar um `actor_id` sem chave estrangeira. Alternativa: criar já com `actor_id` nulo e sem FK. **[DECISÃO DO PROPRIETÁRIO]** **Atualização (seção 16.8):** por causa da classificação etária e do conteúdo adulto, a tabela enxuta `moderation_events` (somente acréscimo, `actor_id` nulo e sem FK) passa a entrar na etapa 2; o `admin_audit_logs` completo continua na etapa 5.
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
    CHECK (status IN ('pending','published','rejected','archived','suspended')),
  age_rating text NOT NULL DEFAULT 'general' CHECK (age_rating IN ('general','adult')),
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
5. **Máquina de estados** de `status` (`pending → published | rejected`; `published ⇄ archived`; `published ⇄ suspended`; `rejected → pending` por revisão) validada no serviço e coberta por testes. O banco garante o estado inicial e as combinações inválidas via CHECK.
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
| Listagem pública por tipo, recência | parciais **por escopo etário** (geral e adulto): ver seção 16.9 (substitui os índices sem separação) |
| Listagem geral recente (todos os tipos) | parcial: `(published_at DESC, id DESC) WHERE status = 'published' AND age_rating = 'general'` |
| Moderação (fila) | `(age_rating, status, updated_at)` (seção 16.9) |
| Por categoria | `community_categories (category_id, community_id)`; detalhes e contingência na seção 16.9 |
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
- Classificação etária, `suspended`, `moderation_events` e a separação adulto/geral estão detalhados na **seção 16**.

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
2. Schema e migrations (comunidades, categorias com hierarquia e metadados, vínculo N:N) + testes de integridade.
2b. Classificação etária e separação adulto/geral (FKs compostas, `moderation_events`, `slug_redirects`, `category_type_metadata`) + testes (seção 16.11).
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
| FKs compostas `DEFERRABLE` para coerência etária podem complicar o ORM e as migrations | Isolar em SQL revisado; testes de reclassificação; alternativa: trigger/serviço (16.3) |
| Vazamento de conteúdo adulto para o espaço geral | Três camadas (banco, consulta com escopo obrigatório, rotas/cabeçalhos) e testes que varrem todas as funções e rotas públicas |
| Conformidade com o ECA Digital e regras do Google para conteúdo explícito | Seção adulta desligada por padrão e **bloqueios de lançamento** na seção 16.7; parecer jurídico antes de ligar |
| Rótulo `adult` aplicado a páginas gerais filtraria o site do SafeSearch | Rótulo só em `/adultos/**`, com teste automatizado |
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
9. Requisitos da seção 16: escopo etário estrito (comunidade `adult` só em categorias `adult`), categoria principal, limite de categorias por comunidade, política de indexação adulta (opções A/B/C; recomendação B), entrada única para `/adultos` no rodapé, dupla aprovação adulta, `moderation_events` já na etapa 2, e revisão jurídica antes de ligar `ADULT_SECTION_ENABLED`.

## 16. Requisitos adicionais: categorias dinâmicas, classificação etária e conteúdo adulto

Requisitos do proprietário acrescentados ao plano (proposta; nada implementado):
categorias e subcategorias dinâmicas; comunidade em várias categorias; categoria **Adultos (+18)** com estrutura dedicada; classificação etária independente da categoria; separação entre conteúdo adulto e geral; controle de visibilidade, aprovação e moderação; slugs únicos e estáveis; metadados por categoria; índices para consultas por categoria e classificação etária; preparação para páginas de grupos e canais por categoria. A categoria Adultos recebe atenção especial em arquitetura, SEO, segurança e moderação. **Decisão definitiva:** Adultos (+18) fica dentro de `megagrupos.com`, em `/adultos/`, sem domínio ou subdomínio separado; ativação pública condicionada a conformidade jurídica, aferição etária e moderação (16.13).

**Princípio:** a separação adulto/geral é garantida em **três camadas independentes**: (1) o banco impede combinações inválidas; (2) a camada de consulta exige um escopo explícito em toda leitura pública; (3) as rotas, os cabeçalhos e o sitemap tratam o conteúdo adulto num espaço de URLs próprio. Falha em uma camada não deve expor conteúdo adulto ao público geral.

### 16.1 Categorias e subcategorias dinâmicas
- "Dinâmicas" = **orientadas a dados**: criadas, editadas, reordenadas, ocultadas e movidas por administradores sem deploy. Visitantes e submissores **não criam categorias**; escolhem entre as existentes e podem **sugerir** um nome (`suggested_category_name` na submissão), que a moderação decide.
- Hierarquia de **2 níveis** (categoria e subcategoria), suficiente para o catálogo e fácil de rastrear no SEO; mais níveis só com evidência de necessidade.
- Cada categoria tem:
  - `status`: `draft`, `published` ou `hidden` (visibilidade independente do conteúdo);
  - `age_scope`: `general` ou `adult`;
  - `slug` único e estável (16.5);
  - metadados próprios (16.6).
- **A subcategoria herda o `age_scope` do pai**, garantido pelo banco: `UNIQUE (id, age_scope)` na tabela e FK composta `(parent_id, age_scope) → categories(id, age_scope)`. Não existe subcategoria "geral" sob uma categoria adulta.
- Categoria raiz **Adultos (+18)**: `age_scope = 'adult'`, slug reservado `adultos`. Suas subcategorias são todas adultas.
- Mover uma categoria entre pais é operação administrativa que preserva o slug (ou gera redirect, 16.5) e é auditada.

### 16.2 Várias categorias por comunidade
- Relação N:N em `community_categories`, sem limite técnico, com **limite de serviço** (sugestão: até 3 categorias por comunidade) para evitar categorização oportunista e páginas inchadas.
- Opcionalmente, uma categoria **principal** (`is_primary`, no máximo uma por comunidade, índice único parcial `WHERE is_primary`) para breadcrumb, canonical interno e links relacionados. **[DECISÃO DO PROPRIETÁRIO]**

### 16.3 Classificação etária independente da categoria
- `communities.age_rating`: `general` ou `adult`. É um **atributo próprio da comunidade**, definido pela moderação e não deduzido da categoria. Começa como **proposta do submissor** (`submissions.proposed_age_rating`) e a **moderação confirma ou reclassifica** (a decisão do moderador sempre prevalece).
- O `CHECK` é uma lista fechada e extensível por migration (por exemplo, para uma faixa intermediária no futuro, se o produto pedir).
- **Regra de coerência garantida pelo banco** (separação adulto/geral): `community_categories` carrega uma cópia de `age_rating` e tem duas FKs compostas:
  - `(community_id, age_rating) → communities(id, age_rating)`, com `ON UPDATE CASCADE`;
  - `(category_id, age_rating) → categories(id, age_scope)`.
  Resultado: uma comunidade `adult` só pode estar em categorias `adult`, e uma `general` só em categorias `general`. Reclassificar uma comunidade só é aceito se as categorias forem trocadas **na mesma transação**; por isso as FKs são `DEFERRABLE INITIALLY DEFERRED`. Isso precisa de testes específicos (riscos, seção 14).
- **Moderação reclassifica**: ao mudar `age_rating`, o serviço troca as categorias, registra o evento (16.8) e invalida os caches das duas áreas.
- Regra de produto a confirmar: a "independência" é do **atributo**, e não da combinação: não existe categoria "mista". **[DECISÃO DO PROPRIETÁRIO]** se preferir categorias que aceitem os dois escopos, a garantia passa de FK composta para trigger/serviço.

### 16.4 Separação adulto x geral (consulta e rotas)
- **Camada de consulta:** toda função pública de leitura do catálogo recebe `scope: 'general' | 'adult'` **obrigatório, sem valor padrão**, e aplica `age_rating = scope`. Não existe função pública "sem escopo". Busca, listagens, relacionados, sitemap, feeds e contadores seguem a mesma regra. Teste automatizado percorre todas as funções públicas e falha se alguma puder devolver `adult` quando o escopo é `general`.
- **Defesa em profundidade opcional (avaliar na etapa de segurança):** o papel do banco usado pelo código público lê só de *views* que já filtram por escopo. Linha de segurança por linha (RLS) foi considerada e **não é proposta agora** por complexidade.
- **Rotas:** o conteúdo adulto vive em um espaço de URLs próprio, `/adultos/...`:
  - geral: `/categoria/[slug]`, `/grupo/[slug]`, `/canal/[slug]` (como em `SEO.md`);
  - adulto: `/adultos`, `/adultos/categoria/[slug]`, `/adultos/grupo/[slug]`, `/adultos/canal/[slug]`.
  Um slug de comunidade adulta aberto no caminho geral responde **404** (não redireciona nem revela existência). Um espaço de URLs próprio permite aplicar por caminho: portão etário, cabeçalhos, política de indexação e rate limit, sem lógica espalhada em cada página. **Decisão definitiva do proprietário:** esse espaço de URLs fica no domínio principal; sem domínio separado nem subdomínio (16.13).
- **Slugs reservados** (`adultos`, `grupos`, `canais`, `categorias`, `categoria`, `grupo`, `canal`, `guias`, `adicionar`, `sobre`, `contato`, `politica-de-privacidade`, `termos`, `api`, `admin`, entre outros) não podem ser usados por categorias nem comunidades: validação no serviço, com teste que cruza a lista com as rotas existentes.
- **Nada adulto no espaço geral:** busca geral, páginas iniciais, relacionados, "recentes", sitemap geral, Open Graph, mensagens de erro e contadores públicos. Um único link de entrada para a área adulta (por exemplo, no rodapé) é decisão do proprietário, e o texto do link é neutro.
- **Interruptor de seção:** `ADULT_SECTION_ENABLED` (padrão `false`). Desligado, `/adultos/**` responde 404 e nada adulto aparece em lugar algum, mesmo que existam dados no banco. Mesmo padrão de segurança do `SITE_INDEXING_ENABLED` (padrão fechado, valor exato `true`, lido no build). A seção adulta **permanece desligada até a revisão jurídica** (16.7).

### 16.5 Slugs únicos e estáveis
- `communities.slug` e `categories.slug` são `UNIQUE` **globalmente** (não por escopo), com CHECK de formato; assim nunca há duas entidades disputando o mesmo slug em rotas diferentes.
- **Estabilidade:** o slug de uma entidade publicada **não muda** por operações normais. O sistema não regenera slug quando o título muda.
- Mudança excepcional (erro, fusão ou renomeação aprovada): operação administrativa auditada que grava o slug antigo em **`slug_redirects`** (`entity_type`, `old_slug`, `entity_id`, `created_at`; `UNIQUE (entity_type, old_slug)`), servido como **301** para o slug novo. Esta tabela entra na etapa 2 (antes estava prevista para uma etapa posterior).
- Remoção: comunidades não são apagadas; `archived`/`rejected` e conteúdo ilegal respondem **410** ou 404 conforme o caso (decisão por motivo, definida na etapa de SEO). Categorias com comunidades não podem ser removidas (`ON DELETE RESTRICT`); só `hidden`.
- Redirects entre escopos são **proibidos** (uma comunidade reclassificada como adulta não deixa 301 do caminho geral para `/adultos/...`: o caminho antigo passa a 404 ou 410, para não vazar a relação).

### 16.6 Metadados personalizados por categoria
Em `categories`: `meta_title`, `meta_description`, `h1` (opcional), `intro_text` (texto editorial **original**, opcional) e `index_policy` (`default` ou `noindex`). Regras:
- Tamanhos limitados por CHECK; valores nulos usam um **modelo padrão** gerado pela aplicação (por exemplo, "Grupos de {categoria} no Telegram | MegaGrupos"), sempre único por página.
- `intro_text` só é exibido quando existe; **não se gera texto em massa** nem por sinônimos (`SEO.md`).
- Metadados específicos de **grupos** e **canais** dentro da categoria, em `category_type_metadata` (`category_id`, `community_type`, `meta_title`, `meta_description`, `intro_text`; PK composta). Opcional; sem linha, usa o modelo padrão.
- **Metadados de categoria adulta** seguem as mesmas colunas, porém com regras mais estritas (16.7): sem descrições explícitas, sem imagens, sem termos que descrevam conteúdo sexual explícito.

### 16.7 Adultos (+18): SEO, segurança e conformidade
Itens marcados **[BLOQUEIO DE LANÇAMENTO]** devem estar resolvidos antes de ligar `ADULT_SECTION_ENABLED` em produção.

**Arquitetura e SEO (verificado em fonte oficial do Google; reconfirmar o texto original na implementação):**
- Segundo as diretrizes do Google para conteúdo explícito, páginas com conteúdo sexualmente explícito devem ser marcadas com `<meta name="rating" content="adult">` ou o cabeçalho `Rating: adult` (o rótulo RTA também é aceito). Usar **um** dos dois, e **somente** em páginas adultas: o Google filtra do SafeSearch **todas** as páginas com o rótulo, então aplicá-lo ao conteúdo geral prejudicaria o restante do site. Teste automatizado: nenhuma página geral emite o rótulo, e toda página `/adultos/**` o emite.
- **Portão etário e rastreadores:** as diretrizes dizem que o Googlebot precisa conseguir ler o conteúdo atrás de um portão, e que um portão que bloqueia o Googlebot pode levar o Google a tratar o site inteiro como explícito. Fazer o portão acessível ao Googlebot implica verificar o rastreador e servir sem portão, o que tem custo técnico e risco de ser visto como camuflagem se mal feito.
- **Política proposta de indexação (decisão do proprietário):**
  - **Opção B (recomendada para o lançamento):** `/adultos/**` com `noindex, nofollow` (HTML e `X-Robots-Tag`), **fora** do sitemap, sem bloquear no `robots.txt` (para o Google poder ler o `noindex`, como em `SEO.md`), até a revisão jurídica e a decisão de produto. Controlada por `ADULT_INDEXING_ENABLED` (padrão `false`, valor exato `true`).
  - Opção A: indexável, com rótulo, sitemap próprio e portão compatível com o Googlebot, depois da revisão jurídica.
  - Opção C: nunca indexável.
- Sitemap: adulto **nunca** no sitemap geral; se indexável, em índice de sitemaps **separado** (`sitemap-adultos-*.xml`), referenciado em um índice próprio.
- JSON-LD apenas `BreadcrumbList`, sem texto adulto; sem imagens nem miniaturas de comunidades adultas; Open Graph genérico e neutro.
- Estrutura de URLs e links: páginas gerais **não** linkam para páginas adultas (exceto a entrada única, se aprovada); páginas adultas não aparecem em "relacionados" de páginas gerais.

**Segurança:**
- Cookies e sessão da área adulta com escopo de caminho e sem rastreamento de terceiros; sem scripts externos.
- Limite de taxa mais estrito em submissões e denúncias de categorias adultas.
- Links de saída para o Telegram com `rel="noopener noreferrer nofollow"`.
- Nenhum conteúdo adulto em logs de acesso públicos nem em mensagens de erro; logs sem segredos.
- Proibido **armazenar, copiar ou reproduzir** material ilícito (por exemplo, capturas de tela de conteúdo envolvendo menores) como "evidência": o banco guarda apenas códigos de motivo e a URL pública. Procedimento de encaminhamento a autoridades e ao canal oficial de denúncia a definir com assessoria jurídica. **[BLOQUEIO DE LANÇAMENTO]**

**Conformidade (BR) — achados de pesquisa, sem parecer jurídico:**
- A **Lei 15.211/2025 (ECA Digital)** está em vigor desde **17/03/2026**, regulamentada pelo Decreto 12.880/2026; a ANPD fiscaliza e publicou cronograma de aferição etária em fases, com a última a partir de **janeiro de 2027** segundo as fontes encontradas. Fontes secundárias afirmam que a lei exige verificação de idade eficaz e veda a mera autodeclaração, mas **não localizei** o texto aplicável a um diretório de links como o MegaGrupos.
- Por isso **um simples "tenho 18 anos" não deve ser tratado como suficiente** sem parecer jurídico. A interface do portão etário fica atrás de uma abstração (`AgeGate`) para trocar o método sem refatorar rotas. **[BLOQUEIO DE LANÇAMENTO]**: revisar com advogado a Lei 15.211/2025, o Decreto 12.880/2026 e as orientações da ANPD, e definir método de aferição, retenção e política de privacidade correspondentes (LGPD).
- Regras permanentes do `AGENTS.md` valem integralmente: nada de conteúdo ilegal, fraudulento ou íntimo não consensual; proteção de menores; respeito às regras do Telegram (a conferir quais categorias de canais adultos o Telegram permite divulgar em diretórios).

### 16.8 Visibilidade, aprovação e moderação
- `communities.status` passa a ter também `suspended` (retirada imediata da área pública, sem decisão final, por exemplo após denúncia grave): `pending`, `published`, `rejected`, `archived`, `suspended`.
- `communities.index_policy` (`default` ou `noindex`): permite retirar uma ficha do índice sem despublicá-la. A **indexabilidade efetiva** é calculada em código: publicada, escopo permitido, política da categoria e da comunidade, política adulta (16.7) e verificação.
- **Aprovação:** nada vai ao ar sem aprovação humana. Para `adult`: nunca aprovação automática; o moderador confirma explicitamente a classificação etária; submissões gerais com termos de uma lista de sinais (a definir) recebem a marca `needs_age_review`. Dupla aprovação em conteúdo adulto é uma opção conforme o tamanho da equipe. **[DECISÃO DO PROPRIETÁRIO]**
- **`moderation_events`** (somente acréscimo; **entra na etapa 2**, revisando a recomendação 4 da seção 15): `id`, `community_id` ou `category_id`, `action` (`approve`, `reject`, `suspend`, `restore`, `archive`, `reclassify_age`, `move_category`, `change_slug`), `from_value`, `to_value`, `reason_code`, `actor_id` (**nulo e sem FK** até existir a tabela de usuários, na etapa 5), `created_at`. O motivo é rastreabilidade das decisões de classificação etária e remoção. A tabela completa `admin_audit_logs` continua na etapa 5.
- **Denúncias:** acrescentar motivos `non_consensual_intimate` e `wrong_age_rating`; os motivos `minors`, `illegal` e `non_consensual_intimate` têm **prioridade máxima** e suspendem automaticamente a ficha até decisão humana (regra de serviço, com teste).
- **Fila de moderação** com índices próprios por escopo (16.9), para que a fila adulta tenha prioridade e permissões separadas quando houver RBAC (etapa 5).

### 16.9 Índices e consultas por categoria e classificação etária
Substituem e detalham os índices de listagem da seção 7 (os predicados usam **constantes literais** `'published'`, `'general'`, `'adult'`; com parâmetros vinculados o planejador pode não escolher índices parciais, então estas consultas usam literais no SQL e são verificadas com `EXPLAIN`):

| Uso | Índice (proposto) |
|---|---|
| Listagem geral por tipo e recência | parcial `(type, published_at DESC, id DESC) WHERE status = 'published' AND age_rating = 'general'` |
| Listagem adulta por tipo e recência | parcial `(type, published_at DESC, id DESC) WHERE status = 'published' AND age_rating = 'adult'` |
| Comunidades de uma categoria | `community_categories (category_id, community_id)`; `UNIQUE (community_id, category_id)` |
| Página de categoria (grupos ou canais, por recência) | junção com a listagem acima; **contingência** se o `EXPLAIN` mostrar ordenação cara em categorias grandes: copiar `community_type` e `published_at` para `community_categories` (mantidos por trigger) com índice `(category_id, community_type, published_at DESC, community_id DESC)` parcial por publicado |
| Árvore de categorias | `categories (parent_id, position)`; `categories (age_scope, status)`; `UNIQUE (slug)` |
| Busca geral | **índices GIN parciais** `WHERE status = 'published' AND age_rating = 'general'` (um para `search_vector`, um trigrama); busca adulta usa seus próprios índices parciais |
| Fila de moderação | `communities (age_rating, status, updated_at)`; `submissions (proposed_age_rating, status, created_at)`; `reports (status, reason, created_at)` |
| Redirecionamentos | `slug_redirects UNIQUE (entity_type, old_slug)` |

Índices parciais por escopo reduzem tamanho e impedem, por construção, que consultas gerais varram linhas adultas. Cada um só fica se o benchmark (seção 9) mostrar ganho.

### 16.10 Preparação para páginas de grupos e canais por categoria
- Rotas planejadas (**não implementadas** na etapa 2; só o suporte de dados e consultas):
  - geral: `/categoria/[slug]` (visão da categoria), `/categoria/[slug]/grupos`, `/categoria/[slug]/canais`;
  - adulto: `/adultos/categoria/[slug]`, `/adultos/categoria/[slug]/grupos`, `/adultos/categoria/[slug]/canais`.
- Consultas de dados: lista paginada por (categoria, tipo, escopo) e contagem **publicada** por (categoria, tipo), usadas para decidir indexação.
- **Anti-conteúdo-raso:** uma página `/categoria/[slug]/grupos` só é indexável e entra no sitemap quando a contagem publicada ≥ um **limiar configurável** (valor a definir com medição; sugestão inicial a calibrar, não um dado). Abaixo do limiar, a página pode existir para navegação com `noindex`, ou não existir.
- Canonical: a página de categoria geral e as páginas por tipo têm canonicals próprios (intenções distintas: grupos e canais, como em `SEO.md`); paginação com links rastreáveis e canonical por página.

### 16.11 Testes adicionais (Postgres real)
- FKs compostas: comunidade `adult` não entra em categoria `general` e vice-versa; subcategoria não herda escopo diferente; reclassificar comunidade sem trocar categorias falha e com troca na mesma transação passa.
- Slugs: unicidade global, formato, slugs reservados, `slug_redirects` (unicidade, 301 do slug antigo, sem redirect entre escopos).
- Estados: transições válidas e inválidas incluindo `suspended`; denúncia prioritária suspende.
- Camada de consulta: nenhuma função pública devolve `adult` com escopo `general`, nem a busca; com `ADULT_SECTION_ENABLED=false` nenhuma rota adulta existe.
- SEO: rótulo `adult` apenas em `/adultos/**`; `noindex` adulto por padrão; sitemap geral sem URL adulta; metadados nulos usam modelo padrão único.
- `EXPLAIN` nas consultas por categoria e escopo, com 10k linhas sintéticas (sem varredura sequencial).
- Dados sintéticos adultos usam **apenas texto neutro e sintético** ("Comunidade sintética adulta 0001"), sem conteúdo real nem explícito.

### 16.12 Impacto nas etapas e no escopo
- **Etapa 2 (banco):** modelo e restrições de 16.1 a 16.9, `slug_redirects`, `moderation_events`, `category_type_metadata`, índices e testes. **Sem interface, sem rotas, sem portão etário, sem páginas.**
- **Etapa 3 (catálogo):** rotas por categoria e por tipo; escopo geral; área adulta atrás de `ADULT_SECTION_ENABLED=false`.
- **Etapa 5 (administração):** RBAC com permissão separada para moderação adulta; fila adulta; `admin_audit_logs` completo.
- **Etapa 6 (SEO):** política de indexação adulta, sitemaps separados, rótulos e testes.
- **Etapa 8 (lançamento):** **não** ligar a seção adulta sem fechar os bloqueios de lançamento de 16.7.

### 16.13 Decisão definitiva do proprietário: Adultos (+18) dentro de megagrupos.com

**Decisão:** a categoria Adultos (+18) permanece **dentro do domínio principal** `megagrupos.com`, no espaço de URLs `/adultos/`. **Não** serão criados domínio separado nem subdomínio para ela. A categoria adulta faz parte do planejamento **permanente** do MegaGrupos; sua **ativação pública** continua condicionada a (1) conformidade jurídica, (2) aferição etária adequada e (3) moderação operante. Enquanto as três condições não forem atendidas, `ADULT_SECTION_ENABLED` permanece `false`.

Consequência: como domínio, subdomínio e hospedagem **não** isolam o conteúdo adulto, o isolamento é **técnico e interno**, em todas as camadas abaixo. A decisão não altera o modelo de dados de 16.1 a 16.12.

**Separação mantida em cada camada**

| Camada | Medida |
|---|---|
| Banco de dados | `age_rating` na comunidade, `age_scope` na categoria, FKs compostas, índices parciais por escopo (16.3 e 16.9). Sem tabelas duplicadas: o isolamento é por restrição, não por cópia. |
| Consultas | Escopo obrigatório em toda leitura pública, sem valor padrão; teste que varre todas as funções públicas (16.4). |
| Rotas | Tudo que é adulto sob `/adultos/**`; o mesmo slug fora desse prefixo responde 404; interruptor `ADULT_SECTION_ENABLED` (16.4). |
| Caches | Ver abaixo. |
| Segurança | Ver abaixo. |
| Indexação | `noindex` por padrão, rótulo `adult` só em `/adultos/**`, sitemap separado ou ausente (16.7). |

**Caches (cache de dados, cache de páginas e CDN)**
- **Chaves e tags separadas por escopo:** toda entrada de cache de dados e de páginas usa o escopo na chave e nas tags de revalidação (`scope:general`, `scope:adult`, além das tags por entidade). Uma reclassificação invalida as duas tags. Nenhuma tag, chave ou entrada é compartilhada entre os escopos.
- **CDN e caches compartilhados:** `/adultos/**` **não** é servido de cache compartilhado a visitantes que ainda não passaram pela aferição etária: respostas com `Cache-Control: private, no-store` até o método de aferição ser definido (o resultado da aferição é por usuário). Com o portão definido, só então se avalia cache por caminho, nunca misturado às regras do conteúdo geral. Regras de cache da CDN, quando houver, são configuradas **por prefixo de caminho** e testadas.
- **Cache de busca e de contadores:** buscas e contagens usam o escopo na chave; contadores públicos gerais não somam conteúdo adulto.
- **Sitemaps e feeds:** gerados por escopo, em arquivos distintos.
- **Testes:** com cache ligado, uma entidade reclassificada some do escopo antigo e não aparece em respostas em cache do geral; resposta de `/adultos/**` nunca carrega cabeçalho de cache compartilhável.

**Políticas de segurança e indexação (reforço, mesmo domínio)**
- **Cookies e sessão** da aferição etária com `Path=/adultos`, `Secure`, `HttpOnly`, `SameSite`, sem identificadores de rastreamento; não enviados às rotas gerais.
- **Cabeçalhos por prefixo:** em `/adultos/**`: `X-Robots-Tag: noindex, nofollow` (enquanto a opção B valer), `Rating: adult` (ou meta equivalente), `Referrer-Policy: no-referrer` e `Cache-Control` privado. Fora do prefixo: nenhum desses.
- **Limites de taxa, logs e métricas** com dimensão de escopo; alertas separados; nenhum conteúdo adulto em logs públicos ou mensagens de erro.
- **Robots.txt:** não bloquear `/adultos/` (o Google precisa ler o `noindex`); a proteção é `noindex` mais portão.
- **Nada compartilhado por engano:** testes de contrato garantem que páginas gerais não contêm links, títulos, miniaturas nem metadados adultos (16.4).

**Registro de riscos: SafeSearch e conteúdo adulto no mesmo domínio**

| # | Risco | Probabilidade/impacto (avaliação qualitativa) | Mitigações |
|---|---|---|---|
| R1 | O Google **classificar o domínio inteiro** como explícito por haver conteúdo adulto no mesmo site, filtrando também o conteúdo geral do SafeSearch. Pesquisa nas diretrizes do Google indica que um portão que bloqueia o Googlebot pode levar o site todo a ser tratado como explícito, e que o rótulo `adult` filtra todas as páginas que o usam. **Como o conteúdo adulto estará no mesmo domínio, não há garantia de que a separação por caminho evite isso.** | Incerta; impacto **alto** no SEO geral | (a) **Opção B:** `/adultos/**` com `noindex`, fora do sitemap e sem links a partir do conteúdo geral, até a decisão jurídica e de produto; (b) rótulo `adult` somente em `/adultos/**` e nunca no geral, com teste; (c) portão que **não bloqueia** o Googlebot verificado, se um dia for indexável, com validação no teste ao vivo da Search Console; (d) nenhum link adulto no conteúdo geral, exceto uma entrada neutra única, se aprovada; (e) sem imagens, miniaturas, descrições explícitas ou texto adulto em páginas gerais; (f) monitoramento do SafeSearch e da cobertura na Search Console antes e depois de ligar a seção. |
| R2 | Páginas gerais **filtradas por engano** (rótulo aplicado a conteúdo geral) | Baixa se houver testes; impacto alto | Teste automatizado: nenhuma página geral emite o rótulo; revisão do cabeçalho em CI; procedimento de correção descrito nas diretrizes do Google para sites sinalizados incorretamente. |
| R3 | **Vazamento** de conteúdo adulto no geral (busca, relacionados, Open Graph, caches, sitemap) | Média sem testes; impacto alto | Três camadas (banco, consulta, rotas) mais caches separados e testes de varredura (16.4, 16.11 e esta seção). |
| R4 | Associação de marca: o domínio principal passa a ser associado a conteúdo adulto (impacto em parceiros, anunciantes, links editoriais e plataformas) | Média; impacto de reputação e de aquisição de links | Decisão consciente do proprietário; nomenclatura e entrada neutras; avaliar impacto em parcerias antes de ligar a seção; plano de contingência (R5). |
| R5 | Necessidade futura de **mover** a seção adulta para outro domínio, se R1 ou R4 se materializarem | Possível; custo médio | A separação por prefixo, escopo e cache **reduz o custo de migração**: bastaria rota/host novo, redirects 301 de `/adultos/**` e atualização de sitemap. **Nenhum domínio ou subdomínio separado é criado ou planejado agora**; o item registra apenas a viabilidade técnica de recuo, sem alterar a decisão. |
| R6 | Não conformidade (ECA Digital, LGPD, regras do Telegram) | Incerta; impacto alto | Seção desligada até a revisão jurídica e o método de aferição etária aprovado (16.7); retenção mínima de dados; procedimento para material ilícito. |
| R7 | Menores acessando a área adulta | Depende da aferição | Aferição etária **eficaz** (abstração `AgeGate`, método definido com a assessoria jurídica); a seção só liga quando houver; nenhuma preferência de idade herdada da área geral. |
| R8 | Moderação insuficiente do volume adulto | Média | Fila adulta separada e priorizada, `suspended`, dupla aprovação opcional, rate limit, e a seção permanece desligada se não houver capacidade de moderar. |

Limitação deste registro: as avaliações de probabilidade e impacto são **qualitativas**; a base são as diretrizes públicas do Google e análises de terceiros consultadas por busca, não observação do comportamento do Google com este site. Nenhuma garantia de ranking ou de classificação pelo SafeSearch é prometida. Os riscos serão reavaliados antes de ligar `ADULT_SECTION_ENABLED` e acompanhados na Search Console depois.

**Condições de ativação pública (todas obrigatórias)**
1. Parecer jurídico sobre a Lei 15.211/2025, o Decreto 12.880/2026 e as orientações da ANPD, e sobre as regras do Telegram.
2. Método de aferição etária eficaz implementado e testado, com política de privacidade e retenção definidas.
3. Moderação operante: fila adulta, `suspended`, procedimento para material ilícito e capacidade humana de revisar antes de publicar.
4. Testes de separação (consulta, rota, cache, cabeçalhos, sitemap) verdes no CI.
5. Revisão dos riscos R1 a R8 e aprovação explícita do proprietário.

## Fontes consultadas (pesquisa web; qualidade mista, confirmar nas páginas oficiais)
- Neon: [preços](https://neon.com/pricing) e [plano gratuito](https://neon.com/docs/introduction/free-plan)
- Supabase: [preços](https://supabase.com/pricing)
- Docker: [instalação no Windows](https://docs.docker.com/desktop/setup/install/windows-install/)
- PostgreSQL: [instaladores para Windows](https://www.postgresql.org/download/windows/)
- Google: [diretrizes para sites com conteúdo explícito](https://developers.google.com/search/docs/specialty/explicit/guidelines) e [tags meta suportadas](https://developers.google.com/search/docs/crawling-indexing/special-tags)
- Brasil: [ANPD, ECA Digital](https://www.gov.br/anpd/pt-br/assuntos/eca-digital/eca-digital-english) (pesquisa de notícias e análises; sem parecer jurídico)
- Drizzle: [versões](https://orm.drizzle.team/docs/latest-releases) e [busca textual com colunas geradas](https://orm.drizzle.team/docs/guides/full-text-search-with-generated-columns)
