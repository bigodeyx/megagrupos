# Etapa 2, entrega 2: núcleo do catálogo (comunidades, categorias, classificação etária e moderação)

Status: **plano revisado após a revisão do ChatGPT no PR #6 (seção 13 consolida os ajustes; em conflito, vale a seção 13). Nada deste plano foi implementado.** Base: `docs/STAGE-2-DATABASE-PLAN.md` (seções 3, 4, 7, 11 e 16) e a fundação já integrada (PR #5). Restrições em vigor: não implementar antes de nova aprovação; não importar dados de outros projetos; não publicar conteúdo adulto; não contratar serviços; não fazer deploy; nenhuma migration destrutiva.

## 1. Estado da entrega 1 (relatório do merge)
- PR #5 integrado na `main` por merge commit `380dea3`, preservando os commits. Head confirmado em `a759ef1` e CI verde antes do merge.
- CI da `main` em `380dea3`: **success** ([execução 50441564932](https://github.com/bigodeyx/megagrupos/actions/runs/50441564932)).
- Entregue: PostgreSQL 17 local só em `localhost`, cliente Drizzle preguiçoso, guarda de host, bancos descartáveis protegidos, migration `0000_extensions`, 76 testes unitários, 10 E2E, 15 de integração, job de CI com `postgres:17`.
- `ADULT_SECTION_ENABLED` e `ADULT_INDEXING_ENABLED` continuam sem existir no código; a seção adulta segue desativada.

## 2. Escopo da entrega 2
**Dentro** (duas etapas de PR, seção 9):
- tabelas `communities`, `categories` (com subcategorias), `community_categories`, `moderation_events` e `slug_redirects`;
- classificação etária independente da categoria (`age_rating` e `age_scope`) com integridade referencial que impede mistura adulto/geral;
- estados de moderação e rastreabilidade das decisões;
- índices por categoria e por classificação etária;
- migrations, schema Drizzle e testes de integridade em Postgres real.

**Fora** (entregas seguintes, para manter cada PR revisável):
- `submissions`, `reports` e `verification_logs` (entrega 3, junto com as funções de domínio: normalização de URL do Telegram, geração de slug e máquina de estados);
- busca textual (`pt_unaccent`, `tsvector`, trigramas);
- `category_type_metadata` (nasce com as páginas por tipo, etapa de catálogo, porque nada a consome ainda);
- usuários, RBAC e `admin_audit_logs` (etapa 5);
- rotas, interface, portão etário, sitemaps e variáveis `ADULT_*` (etapas de catálogo e SEO);
- seeds de categorias reais (decisão editorial do proprietário) e qualquer dado real.

## 3. Verificação de viabilidade (feita agora, descartável)
Rodei um experimento em um banco descartável, apagado ao final (nada versionado; `megagrupos_dev` ficou intacto e sem sobras). Resultados reais:

| Verificação | Resultado |
|---|---|
| `ALTER TABLE ... ALTER CONSTRAINT ... DEFERRABLE INITIALLY DEFERRED` em FKs compostas | funciona |
| Comunidade geral em categoria geral | aceita |
| Comunidade adulta em categoria geral; geral em categoria adulta; cópia de `age_rating` divergente | rejeitadas (erro 23503) |
| Subcategoria com escopo diferente do pai | rejeitada |
| Reclassificar para adulta **sem** trocar as categorias | rejeitada no commit |
| Reclassificar e trocar a categoria na **mesma transação** | aceita; estado final coerente |
| Excluir categoria em uso | bloqueado (`RESTRICT`) |
| Papel não superusuário cria a configuração `pt_unaccent`, coluna `tsvector` gerada e coluna `search_text` com wrapper imutável de `unaccent` + índice trigrama | funciona (para a entrega de busca) |
| Busca "educacao grupo" encontra "Grupos de Educação" | funciona |
| Índice parcial com predicados literais, e com parâmetros vinculados em instrução não nomeada | **usado** pelo planejador (30 mil linhas sintéticas) |
| Índice parcial com plano **genérico** forçado (instrução preparada nomeada) | **não usado**, como esperado |

Consequências:
- **Correção a `STAGE-2-DATABASE-PLAN.md` (16.9):** o texto dizia que parâmetros vinculados podem impedir o uso de índices parciais. A medição mostra que só **planos genéricos** (instruções preparadas nomeadas) têm esse problema. O `pg` usa instruções não nomeadas por padrão; a regra passa a ser **não usar `prepare()` nomeado nas consultas que dependem de índice parcial**, e um teste de `EXPLAIN` protege isso.
- **O Drizzle 0.45 não modela `DEFERRABLE`** em chaves estrangeiras (só `onUpdate`/`onDelete`); suporta `check()`, índices parciais com `.where()`, FKs compostas e colunas geradas. Estratégia na seção 5.

## 4. Modelo de dados da entrega 2
Convenções: `bigint GENERATED ALWAYS AS IDENTITY`; `timestamptz`; valores enumerados como `text` + `CHECK`; `created_at`/`updated_at` com `DEFAULT now()` e `updated_at` mantido por trigger; nada é apagado pela aplicação.

### 4.1 `communities`
| Coluna | Regra |
|---|---|
| `id` | PK |
| `type` | `group` ou `channel` |
| `slug` | único, formato `^[a-z0-9]+(-[a-z0-9]+)*$`, até 80 caracteres, fora da lista de slugs reservados |
| `title` | não vazio, até 120 caracteres |
| `description` | nulo ou até 2000 caracteres |
| `telegram_username` | minúsculo; **CHECK `^[a-z0-9_]{5,32}# Etapa 2, entrega 2: núcleo do catálogo (comunidades, categorias, classificação etária e moderação)

Status: **plano revisado após a revisão do ChatGPT no PR #6 (seção 13 consolida os ajustes; em conflito, vale a seção 13). Nada deste plano foi implementado.** Base: `docs/STAGE-2-DATABASE-PLAN.md` (seções 3, 4, 7, 11 e 16) e a fundação já integrada (PR #5). Restrições em vigor: não implementar antes de nova aprovação; não importar dados de outros projetos; não publicar conteúdo adulto; não contratar serviços; não fazer deploy; nenhuma migration destrutiva.

## 1. Estado da entrega 1 (relatório do merge)
- PR #5 integrado na `main` por merge commit `380dea3`, preservando os commits. Head confirmado em `a759ef1` e CI verde antes do merge.
- CI da `main` em `380dea3`: **success** ([execução 50441564932](https://github.com/bigodeyx/megagrupos/actions/runs/50441564932)).
- Entregue: PostgreSQL 17 local só em `localhost`, cliente Drizzle preguiçoso, guarda de host, bancos descartáveis protegidos, migration `0000_extensions`, 76 testes unitários, 10 E2E, 15 de integração, job de CI com `postgres:17`.
- `ADULT_SECTION_ENABLED` e `ADULT_INDEXING_ENABLED` continuam sem existir no código; a seção adulta segue desativada.

## 2. Escopo da entrega 2
**Dentro** (duas etapas de PR, seção 9):
- tabelas `communities`, `categories` (com subcategorias), `community_categories`, `moderation_events` e `slug_redirects`;
- classificação etária independente da categoria (`age_rating` e `age_scope`) com integridade referencial que impede mistura adulto/geral;
- estados de moderação e rastreabilidade das decisões;
- índices por categoria e por classificação etária;
- migrations, schema Drizzle e testes de integridade em Postgres real.

**Fora** (entregas seguintes, para manter cada PR revisável):
- `submissions`, `reports` e `verification_logs` (entrega 3, junto com as funções de domínio: normalização de URL do Telegram, geração de slug e máquina de estados);
- busca textual (`pt_unaccent`, `tsvector`, trigramas);
- `category_type_metadata` (nasce com as páginas por tipo, etapa de catálogo, porque nada a consome ainda);
- usuários, RBAC e `admin_audit_logs` (etapa 5);
- rotas, interface, portão etário, sitemaps e variáveis `ADULT_*` (etapas de catálogo e SEO);
- seeds de categorias reais (decisão editorial do proprietário) e qualquer dado real.

## 3. Verificação de viabilidade (feita agora, descartável)
Rodei um experimento em um banco descartável, apagado ao final (nada versionado; `megagrupos_dev` ficou intacto e sem sobras). Resultados reais:

| Verificação | Resultado |
|---|---|
| `ALTER TABLE ... ALTER CONSTRAINT ... DEFERRABLE INITIALLY DEFERRED` em FKs compostas | funciona |
| Comunidade geral em categoria geral | aceita |
| Comunidade adulta em categoria geral; geral em categoria adulta; cópia de `age_rating` divergente | rejeitadas (erro 23503) |
| Subcategoria com escopo diferente do pai | rejeitada |
| Reclassificar para adulta **sem** trocar as categorias | rejeitada no commit |
| Reclassificar e trocar a categoria na **mesma transação** | aceita; estado final coerente |
| Excluir categoria em uso | bloqueado (`RESTRICT`) |
| Papel não superusuário cria a configuração `pt_unaccent`, coluna `tsvector` gerada e coluna `search_text` com wrapper imutável de `unaccent` + índice trigrama | funciona (para a entrega de busca) |
| Busca "educacao grupo" encontra "Grupos de Educação" | funciona |
| Índice parcial com predicados literais, e com parâmetros vinculados em instrução não nomeada | **usado** pelo planejador (30 mil linhas sintéticas) |
| Índice parcial com plano **genérico** forçado (instrução preparada nomeada) | **não usado**, como esperado |

Consequências:
- **Correção a `STAGE-2-DATABASE-PLAN.md` (16.9):** o texto dizia que parâmetros vinculados podem impedir o uso de índices parciais. A medição mostra que só **planos genéricos** (instruções preparadas nomeadas) têm esse problema. O `pg` usa instruções não nomeadas por padrão; a regra passa a ser **não usar `prepare()` nomeado nas consultas que dependem de índice parcial**, e um teste de `EXPLAIN` protege isso.
- **O Drizzle 0.45 não modela `DEFERRABLE`** em chaves estrangeiras (só `onUpdate`/`onDelete`); suporta `check()`, índices parciais com `.where()`, FKs compostas e colunas geradas. Estratégia na seção 5.

## 4. Modelo de dados da entrega 2
Convenções: `bigint GENERATED ALWAYS AS IDENTITY`; `timestamptz`; valores enumerados como `text` + `CHECK`; `created_at`/`updated_at` com `DEFAULT now()` e `updated_at` mantido por trigger; nada é apagado pela aplicação.

### 4.1 `communities`
| Coluna | Regra |
|---|---|
| `id` | PK |
| `type` | `group` ou `channel` |
| `slug` | único, formato `^[a-z0-9]+(-[a-z0-9]+)*$`, até 80 caracteres, fora da lista de slugs reservados |
| `title` | não vazio, até 120 caracteres |
| `description` | nulo ou até 2000 caracteres |
** (nome comum; ver seção 13.6) |
| `normalized_telegram_url` | único; `CHECK = 'https://t.me/' \|\| telegram_username` |
| `language` | padrão `pt-BR` |
| `status` | `pending`, `published`, `rejected`, `archived` ou `suspended`; padrão `pending` |
| `age_rating` | `general` ou `adult`; padrão `general`; `UNIQUE (id, age_rating)` |
| `age_rating_reviewed_at` | nulo até um moderador confirmar a classificação |
| `index_policy` | `default` ou `noindex` |
| `verification_status`, `last_verified_at` | `unknown`/`active`/`invalid`; padrão `unknown` |
| `members_count`, `members_count_source`, `members_count_at` | os três nulos ou os três preenchidos; contagem `>= 0` |
| `published_at` | obrigatório quando `status = 'published'` |
| `is_synthetic` | padrão `false` |
| `created_at`, `updated_at` | |

Regras de integridade em nível de linha (CHECK):
1. `status = 'published'` implica `published_at IS NOT NULL`.
2. `status = 'published'` implica `age_rating_reviewed_at IS NOT NULL` (nada é publicado sem confirmação humana da classificação etária).
3. **Trava de ativação adulta: `age_rating <> 'adult' OR is_synthetic`** e, ao contrário, **`NOT (is_synthetic AND status = 'published')`**: nenhum registro sintético pode ser publicado, adulto ou geral (seção 13.3). Enquanto esta restrição existir, **nenhuma comunidade adulta real pode existir no banco**; só linhas sintéticas de teste. Removê-la exige uma migration própria, revisada, que faz parte da ativação pública da seção adulta (seção 8). Decisão do proprietário no item 3 da seção 11.

**Superado pela seção 13.6 (fontes oficiais).** Texto anterior: o `CHECK` do username era `^[a-z][a-z0-9_]{3,30}[a-z0-9]$`. Pesquisei as regras do Telegram e **só encontrei fontes de terceiros** (tamanho de 5 a 32, caracteres `a-z`, `0-9` e `_`, sem distinção de maiúsculas; a regra de começar com letra **não foi confirmada**, e há menção a nomes de 4 caracteres para usernames de coleção). Para não rejeitar nomes válidos, o banco aceita o formato permissivo acima e a validação mais estrita fica na função de domínio, que será refinada quando a regra for confirmada na documentação oficial do Telegram (pendência).

### 4.2 `categories` (categorias e subcategorias)
| Coluna | Regra |
|---|---|
| `id`, `slug` (único, mesmas regras de formato e reservados), `name`, `description` | |
| `parent_id` | nulo (categoria) ou pai (subcategoria) |
| `age_scope` | `general` ou `adult`; `UNIQUE (id, age_scope)` |
| `status` | `draft`, `published` ou `hidden` |
| `position` | ordenação, padrão 0 |
| `index_policy` | `default` ou `noindex` |
| `meta_title`, `meta_description`, `h1`, `intro_text` | nulos ou com tamanho limitado |
| `created_at`, `updated_at` | |

- `FOREIGN KEY (parent_id, age_scope) REFERENCES categories (id, age_scope) ON DELETE RESTRICT`: a subcategoria **herda o escopo do pai** pelo banco.
- `CHECK (parent_id <> id)`.
- Profundidade máxima de dois níveis por trigger: o pai precisa ser raiz, e uma categoria que já tem filhas não pode receber pai. Isso também impossibilita ciclos.
- A raiz `adultos` (slug reservado) e suas subcategorias terão `age_scope = 'adult'`. **Nenhuma categoria real é criada** nesta entrega.

### 4.3 `community_categories`
- Colunas: `community_id`, `category_id`, `age_rating` (cópia usada só para a integridade), `is_primary`, `created_at`. PK (`community_id`, `category_id`).
- `FOREIGN KEY (community_id, age_rating) REFERENCES communities (id, age_rating) ON UPDATE CASCADE ON DELETE CASCADE` e `FOREIGN KEY (category_id, age_rating) REFERENCES categories (id, age_scope) ON DELETE RESTRICT`, **ambas `DEFERRABLE INITIALLY DEFERRED`**. Efeito comprovado em 3: adulto só em categoria adulta, geral só em geral, e reclassificar exige trocar as categorias na mesma transação.
- `UNIQUE (community_id) WHERE is_primary` (no máximo uma categoria principal).
- O limite de categorias por comunidade (sugestão: 3) é regra de serviço da entrega 3, com teste.
- **Regra obrigatória (seção 13.4):** comunidade `published` tem **exatamente uma** categoria principal, garantida por *constraint trigger* deferível com bloqueio de linha, segura sob concorrência.

### 4.4 `moderation_events` (somente acréscimo)
- Colunas: `id`, `community_id` ou `category_id` (exatamente um, por `CHECK (num_nonnulls(community_id, category_id) = 1)`), `action` (`approve`, `reject`, `suspend`, `restore`, `archive`, `confirm_age_rating`, `reclassify_age`, `move_category`, `change_slug`), `from_value`, `to_value` (limitados), `reason_code` (lista fechada), `actor_id` (**nulo, sem FK** até existir a tabela de usuários, na etapa 5), `created_at`.
- FKs com `ON DELETE RESTRICT`. Trigger bloqueia `UPDATE` e `DELETE` (append-only); na etapa de segurança isso é reforçado por privilégios do papel da aplicação.
- Índices: (`community_id`, `created_at DESC`) e (`category_id`, `created_at DESC`).

### 4.5 `slug_redirects`
- Colunas: `id`, `entity_type` (`community` ou `category`), `community_id` ou `category_id` (exatamente um, com FK), `old_slug`, `created_at`.
- `UNIQUE (entity_type, old_slug)`; mesmo `CHECK` de formato; **sem redirect entre escopos** (regra de serviço com teste, seção 16.5 do plano geral).
- Slugs históricos e vivos nunca colidem, **garantido no banco com concorrência** (seção 13.5).

### 4.6 Trigger e funções comuns
`set_updated_at()` (comunidades e categorias), `enforce_category_depth()` e `forbid_modification()` (append-only). Todas como SQL revisado em migration customizada, com `search_path` fixo.

## 5. Estratégia de migrations e Drizzle
1. `0001_catalog_core` **gerada pelo drizzle-kit** a partir do schema TypeScript em `src/db/schema/`: tabelas, colunas, `CHECK`, FKs compostas, `UNIQUE` e índices (incluindo parciais com `.where()`).
2. `0002_catalog_integrity` **SQL customizado revisado**: `ALTER CONSTRAINT ... DEFERRABLE INITIALLY DEFERRED` nas duas FKs de `community_categories`, funções e triggers (4.6) e, se aprovado, a constraint trigger de categoria obrigatória.
3. O snapshot do drizzle-kit não conhece `DEFERRABLE` nem triggers; os testes de integração leem `pg_constraint.condeferrable` e `pg_trigger` para garantir que existem, e `db:check` continua no CI.
4. Só migrations aditivas (criar tabelas, colunas, índices, triggers). Nenhum `DROP`, `TRUNCATE` ou reescrita de tabela. Nada roda no build nem no start.
5. Caches e rotas: sem alterações nesta entrega.

## 6. Índices da entrega
| Uso | Índice |
|---|---|
| Ficha por slug; dedupe por link | `UNIQUE (slug)`; `UNIQUE (normalized_telegram_url)` |
| Listagem geral por tipo e recência | parcial `(type, published_at DESC, id DESC) WHERE status = 'published' AND age_rating = 'general'` |
| Listagem adulta (apenas estrutura; sem dados reais) | parcial equivalente com `age_rating = 'adult'` |
| Moderação (fila) | `(age_rating, status, updated_at)` |
| Comunidades de uma categoria | `UNIQUE (community_id, category_id)` (PK) e `(category_id, community_id)` |
| Árvore de categorias | `(parent_id, position)`; `(age_scope, status)`; `UNIQUE (slug)` |
| Redirecionamentos | `UNIQUE (entity_type, old_slug)` |
| Eventos de moderação | (`community_id`, `created_at DESC`) e (`category_id`, `created_at DESC`) |
| FKs | índice em todas as colunas de FK que não sejam prefixo de PK/UNIQUE |

Cada índice precisa de uma consulta que o justifique, validada pelo método da seção 13.7 (sem rejeitar automaticamente qualquer `Seq Scan`). A contingência de desnormalizar `community_type` e `published_at` em `community_categories` só entra se o `EXPLAIN` mostrar custo de ordenação.

## 7. Testes de integridade (Postgres real, bancos descartáveis)
- **Unicidade:** slug duplicado em comunidades e em categorias; URL normalizada duplicada; username de formato inválido; `normalized_telegram_url` divergente do username.
- **CHECKs:** status, tipo, `age_rating`, `age_scope`, `index_policy` inválidos; `published` sem `published_at`; `published` sem `age_rating_reviewed_at`; contagem de membros sem fonte ou sem data; tamanhos máximos; slug reservado.
- **Trava adulta:** inserir comunidade `adult` com `is_synthetic = false` falha; com `true` passa.
- **Integridade etária:** os cenários A1 a A9 da seção 3, como testes permanentes; reclassificação com e sem troca de categoria; subcategoria com escopo diferente.
- **Hierarquia:** pai que não é raiz rejeitado; categoria com filhas não recebe pai; auto-referência rejeitada.
- **Remoções:** categoria em uso bloqueada; comunidade com eventos de moderação bloqueada.
- **Append-only:** `UPDATE` e `DELETE` em `moderation_events` falham.
- **Estrutura:** `condeferrable` verdadeiro nas duas FKs; existência dos triggers; `updated_at` muda no `UPDATE`.
- **Índices:** método da seção 13.7.
- **Migrations:** aplicar do zero em banco descartável, idempotência, journal com as três entradas; `db:check` no CI.
- Dados dos testes: **inteiramente sintéticos** e neutros (textos genéricos, sem links reais nem conteúdo adulto explícito), `is_synthetic = true` onde aplicável.

## 8. Adultos (+18): o que esta entrega faz e não faz
- **Faz:** garante no banco a separação adulto/geral, a confirmação humana da classificação, o histórico de decisões e a **trava `is_synthetic`**, de modo que a categoria adulta já está no desenho permanente do banco, sem que exista conteúdo adulto real.
- **Não faz:** rotas, páginas, portão etário, sitemaps, variáveis `ADULT_*`, categoria `adultos` real, nenhum dado adulto real e nenhuma indexação. Tudo isso continua exigindo as condições de ativação da seção 16.13 do plano geral.
- **Ativação futura:** uma migration própria remove a trava e só entra junto com parecer jurídico, aferição etária, moderação e aprovação do proprietário.

## 9. Divisão em PRs
1. **PR 2a**: schema Drizzle e `0001_catalog_core` (comunidades, categorias, vínculo), CHECKs, índices e testes de unicidade e CHECK.
2. **PR 2b**: `0002_catalog_integrity` (deferrable, triggers), `moderation_events`, `slug_redirects`, testes de integridade etária, hierarquia, append-only e `EXPLAIN`.

Cada PR com `pnpm validate`, `pnpm test:integration`, CI verde e revisão independente. Arquivos esperados: `src/db/schema/{communities,categories,community-categories,moderation-events,slug-redirects,index}.ts`, `drizzle/0001_*.sql`, `drizzle/0002_*.sql`, `tests/integration/catalog-*.test.ts`, atualização de `README.md` e `docs/DECISIONS.md`. Sem novas dependências.

## 10. Riscos
| Risco | Mitigação |
|---|---|
| `DEFERRABLE` não é modelado pelo Drizzle | Migration SQL customizada e testes que leem o catálogo do Postgres (viabilidade já comprovada) |
| O snapshot do drizzle-kit divergir do banco real | `db:check` no CI, testes de estrutura e revisão do SQL |
| Cascata de `age_rating` em `community_categories` surpreender o código | Reclassificação só pela função de serviço da entrega 3, em transação; teste dedicado |
| Regra de username do Telegram não confirmada | CHECK permissivo no banco, validação estrita no domínio depois da confirmação |
| Trava adulta esquecida na ativação | A remoção é uma migration explícita e faz parte da lista de condições de ativação |
| Slugs reservados ficarem desatualizados quando houver novas rotas | Teste que cruza a lista com as rotas de `src/app` quando existirem |
| Instruções preparadas nomeadas inutilizam índices parciais | Não usar `prepare()` nomeado nessas consultas; `EXPLAIN` em teste |

## 11. Decisões que dependem do proprietário
1. Dividir a entrega 2 em dois PRs (2a e 2b), com `submissions`, `reports` e `verification_logs` na entrega 3.
2. Adiar `category_type_metadata` para a etapa de catálogo.
3. **Adotar a trava `age_rating <> 'adult' OR is_synthetic`** (recomendado): impede dado adulto real até a ativação.
4. Exigir `age_rating_reviewed_at` para publicar qualquer comunidade (recomendado), e não só as adultas.
5. Exigir pelo menos uma categoria para publicar (constraint trigger deferível).
6. Garantir no banco que um slug antigo não coincida com um slug vivo (trigger), em vez de só no serviço.
7. Confirmar a regra de username do Telegram na documentação oficial antes de endurecer a validação.

## 12. Pendências herdadas
Consolidar as referências jurídicas (Lei 15.211/2025, Decreto 12.880/2026, ANPD, regras do Telegram); validar na implementação as restrições do banco (esta entrega cobre FKs compostas deferíveis e índices parciais; colunas geradas com `unaccent` ficam para a entrega de busca); reconfirmar preços e requisitos de provedores antes da etapa 8.

## Fontes consultadas
Regras de username do Telegram (terceiros, **não oficiais**; confirmar na documentação do Telegram): [validação de usernames](https://gist.github.com/Laiteux/bc6895e8e3dcfe7ffaa91cf2c1077031) e [rastreador de bugs do Telegram](https://bugs.telegram.org/c/1643).

## 13. Ajustes da revisão do ChatGPT (PR #6) — prevalecem sobre as seções anteriores
Decisões 1 a 7 da seção 11 aprovadas, com os ajustes abaixo. Continua valendo: nenhuma tabela, migration, dependência ou dado é criado por este PR.

### 13.1 Divisão em PR 2a e PR 2b
PR 2a: núcleo de comunidades, categorias e vínculo (migration `0001`). PR 2b: integridade avançada, `moderation_events`, `slug_redirects` e as regras de concorrência (migration `0002`). Cada PR tem revisão independente e CI verde antes do seguinte.

### 13.2 Adiado, conforme o plano
`category_type_metadata`, `submissions`, `reports`, `verification_logs` e busca textual ficam fora da entrega 2.

### 13.3 Travas de conteúdo
- Conteúdo adulto real: `CHECK (age_rating <> 'adult' OR is_synthetic)` (mantida).
- Sintético nunca publicado: `CHECK (NOT (is_synthetic AND status = 'published'))`, seja adulto ou geral. Consequência: testes que precisam de uma comunidade publicada usam linhas **não sintéticas e gerais** com texto neutro, criadas e apagadas só em banco descartável; a trava adulta continua impedindo adultos reais.
- A remoção da trava adulta é uma migration própria, parte da ativação pública (seção 8).
- Verificado no experimento: inserir sintético `published` falha (23514).

### 13.4 Publicação: classificação revisada e exatamente uma categoria principal
Publicar exige `age_rating_reviewed_at` (CHECK) e **exatamente uma** linha de `community_categories` com `is_primary` (índice único parcial garante no máximo uma; o mínimo vem do trigger). Desenho validado em banco descartável:
- *constraint trigger* `DEFERRABLE INITIALLY DEFERRED` em `communities` e em `community_categories` (insert, update e delete), chamando uma função que primeiro faz `SELECT ... FOR UPDATE` da linha da comunidade e só então conta as principais. O bloqueio serializa transações concorrentes sobre a mesma comunidade; no `READ COMMITTED` a contagem após o bloqueio enxerga o que a outra transação já confirmou.
- Resultados reais: publicar sem principal falha no commit; publicar com uma passa; apagar a única principal de uma comunidade publicada falha; em duas transações concorrentes tentando rebaixar a única principal, uma falhou (23514) e o estado final manteve **uma** principal.
- Os testes permanentes repetirão essas corridas com duas conexões reais e esperas controladas (sem `sleep` cego: coordenar por `pg_stat_activity`/estado de espera).

### 13.5 Slugs históricos sem reutilização, com concorrência
- Cada tabela mantém `UNIQUE` no slug vivo e `UNIQUE (entity_type, old_slug)` no histórico.
- Um *trigger* `BEFORE` em ambas as tabelas toma `pg_advisory_xact_lock(hashtextextended('slug:<tipo>:<slug>', 0))` e verifica as duas tabelas, o que cobre o cruzamento vivo × histórico que os índices únicos sozinhos não alcançam.
- Resultados reais: slug histórico não pode ser reaproveitado por nova comunidade; renomear para um slug histórico falha (23505); dois inserts concorrentes do mesmo slug: o segundo falha; redirect concorrente sobre slug que uma comunidade acabou de tomar falha.
- Limite conhecido: o par (hash de 64 bits) pode, em teoria, colidir e apenas serializar duas chaves distintas, sem efeito de correção. Categorias seguem o mesmo padrão com `entity_type = 'category'`. Proibido redirecionar entre escopos adulto/geral (regra de serviço com teste).

### 13.6 Usernames do Telegram: fontes oficiais (consultadas em 2026-12-19)
- [account.checkUsername](https://core.telegram.org/method/account.checkUsername): aceita A-z (sem distinção de maiúsculas), 0-9 e sublinhado; **5 a 32 caracteres**; erros `USERNAME_INVALID`, `USERNAME_OCCUPIED` e `USERNAME_PURCHASE_AVAILABLE` (comprável em fragment.com). Nada sobre início, fim ou sublinhados consecutivos.
- [FAQ](https://telegram.org/faq): "a-z, 0-9 e sublinhados"; maiúsculas e minúsculas são o mesmo usuário (Telegram guarda a capitalização escolhida); **comprimento e "começar com letra" não são declarados**; cita links públicos como `t.me/publictestgroup`.
- [API Fragment](https://core.telegram.org/api/fragment): usernames **colecionáveis** têm propriedade garantida por TON, funcionam como os comuns (busca global e links), e no esquema `Username` a flag `editable` marca o comum (sem ela, é colecionável) e `active` o ativo; quando há colecionável, `username` do canal/usuário pode vir vazio e vale o vetor `usernames`, cujo primeiro item é o principal. **Comprimento e caracteres dos colecionáveis não são declarados nessa página.**
- Decisão: o banco aceita `^[a-z0-9_]{5,32}$` para o username principal (comum). A regra de começar com letra, de não terminar em sublinhado e de sublinhados seguidos **não** consta nas fontes oficiais lidas e **não** vai para o banco; a função de domínio só normaliza para minúsculas e aplica esse formato.
- Colecionáveis: nomes curtos (4 caracteres ou menos) só aparecem nessa categoria segundo fontes de terceiros, **não confirmadas oficialmente**; por isso ficam fora do CHECK. O cadastro guarda só o username principal; a distinção comum/colecionável fica como coluna opcional futura (`username_kind`: `basic`, `collectible`, `unknown`) quando a verificação por API existir (etapa de verificação), nunca inferida pelo tamanho.
- Pendência: reconfirmar com teste real contra o Telegram antes de endurecer a validação.

### 13.7 Testes de EXPLAIN com critérios mensuráveis
Nada de "falhar em qualquer Seq Scan" (em tabelas pequenas o planejador escolhe varredura sequencial corretamente). Método:
1. Massa **reproduzível**: `generate_series` com semente fixa (`setseed`), distribuição declarada (por exemplo 90% geral/10% adulta sintética, 85% publicada) e `ANALYZE` antes de medir.
2. Dois tamanhos (10 mil e 100 mil linhas), tamanho maior só em execução local/benchmark, não no CI.
3. Critérios por consulta crítica, registrados no teste: (a) o plano contém o índice esperado **quando a seletividade é favorável** (listagem por tipo e escopo com `LIMIT`); (b) não há nó `Sort` sobre o conjunto completo quando o índice cobre a ordenação; (c) `Buffers` lidos abaixo de um limite fixado por consulta no primeiro teste e revisado por PR (medido, não adivinhado); (d) o tempo (`Execution Time`) vira **relatório**, não asserção, por variar entre máquinas.
4. `Seq Scan` é aceito quando o relatório mostra que a seletividade o justifica (consulta que lê a maior parte da tabela); fica documentado por consulta.
5. Sem `prepare()` nomeado nas consultas dependentes de índice parcial (seção 3).
6. O relatório (plano, buffers, tempo, tamanho do índice) é anexado ao PR, e a validação em 100 mil/1 milhão fica na entrega de benchmark.

### 13.8 Adultos (+18)
Decisão definitiva preservada: **megagrupos.com/adultos/**, sem domínio nem subdomínio separado. A ativação pública exige conformidade jurídica, aferição etária e moderação operante; até lá a seção segue desativada (`ADULT_SECTION_ENABLED=false`, `ADULT_INDEXING_ENABLED=false`).

### 13.9 Verificação desta revisão
Experimento descartável em banco temporário (apagado, sem sobras, script removido): 9 de 9 verificações passaram (itens 13.3 a 13.5). Isso prova a viabilidade do desenho, não substitui os testes permanentes da implementação.
