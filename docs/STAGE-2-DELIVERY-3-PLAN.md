# Etapa 2, entrega 3: submissões, denúncias, verificação, URLs do Telegram, slugs e estados

Status: **plano revisado após a revisão do ChatGPT no PR #9 (a seção 14 consolida os ajustes; em conflito, prevalece a seção 14). Nada deste plano foi implementado.** Base: `docs/STAGE-2-DATABASE-PLAN.md` (seções 3, 4 e 16), `docs/STAGE-2-DELIVERY-2-PLAN.md` e a fundação já integrada (PRs 5, 7 e 8). Restrições em vigor: não publicar o site; não ativar cadastro nem moderação pública; não importar dados de outros projetos; não ativar Adultos (+18), que permanece exclusivamente em megagrupos.com/adultos/ e desativado; não contratar serviços; nenhuma migration destrutiva; não implementar sem nova autorização.

## 1. Estado após a entrega 2b (relatório da integração)
- PR #8 integrado na `main` por merge commit `6795d80` (head `4dec8d1`, CI verde antes do merge). O CI da `main` está registrado no relatório da sessão.
- Entregue na 2: `communities`, `categories`, `community_categories`, `moderation_events`, `slug_redirects`; chaves compostas adiáveis; exatamente uma categoria principal para comunidades publicadas, com bloqueio de linha; `updated_at` por trigger; profundidade de categorias; slugs vivos e históricos sem colisão. 164 testes de integração.

### 1.1 Pendências obrigatórias registradas (revisão do ChatGPT no PR #8)
| # | Pendência | Onde entra neste plano |
|---|---|---|
| P1 | A resolução de `slug_redirects` deve verificar o escopo etário **atual** da entidade; nunca redirecionar URL geral para conteúdo adulto nem vazar entre escopos. | Entrega 3c (seção 7.4): função de resolução com testes, sem rotas. |
| P2 | Antes de habilitar qualquer função de moderação: autenticação, RBAC e identificação confiável do moderador. `actor_id` nulo só é tolerado nesta etapa estrutural. | Nenhuma função de moderação é exposta (seção 8); `reviewed_by` e `actor_id` nascem nulos e sem FK. Habilitar depende da etapa 5. |
| P3 | Na etapa de segurança, restringir os privilégios de `megagrupos_app` e impedir que a aplicação altere ou desabilite triggers e estruturas. | Etapa de segurança. Esta entrega **não** concede nada a `megagrupos_app`; a lista de privilégios necessários sai das tabelas novas (seção 6.5). |

## 2. Escopo
**Dentro (três PRs, seção 9):**
- funções puras de domínio, sem banco: normalização de URLs do Telegram, geração de slugs, tabelas de transição de estado e resolução de slugs históricos;
- tabelas `submissions`, `submission_categories`, `reports` e `verification_logs`, com restrições, índices e triggers de transição;
- serviços de domínio (aprovar submissão, tratar denúncia, registrar verificação) que **não são chamados por nenhuma rota**;
- testes unitários e de integração em PostgreSQL real, incluindo concorrência.

**Fora:** rotas, formulários, interface, autenticação, RBAC, rate limit, painel, e-mail, busca textual, `category_type_metadata`, verificação **automática** na rede (seção 5.3), seeds reais e qualquer dado real. Nenhuma dependência nova (o Zod continua para a etapa do formulário).

## 3. Verificação de viabilidade desta preparação
Feita agora, somente leitura e descartável.

### 3.1 Fontes oficiais de links do Telegram
Lido em [core.telegram.org/api/links](https://core.telegram.org/api/links) (a página tem 70 mil caracteres e só a primeira parte foi lida na íntegra; o restante não foi verificado):
- Link público: `t.me/<username>`, com os domínios equivalentes `telegram.me`, `telegram.dog` e o domínio de `me_url_prefix`; também `tg://resolve?domain=<username>`. Os formatos aceitam `http://` e `https://`, e o fragmento `#...` é ignorado.
- Convites privados: `t.me/+<hash>`, `t.me/joinchat/<hash>` (legado) e `tg://join?invite=<hash>`.
- Mensagens: `t.me/<username>/<id>`, `t.me/c/<channel>/<id>` e `tg://resolve?domain=<username>&post=<id>`.
- Nomes reservados para subdomínios `<username>.t.me`: letras únicas, `www`, `joinchat`, `addstickers`, `login`, `proxy`, `share`, `web`.
- **Não confirmado** nas fontes lidas: a forma `t.me/s/<username>` (visualização pública) e qualquer regra de formato de username nessa página (a regra de formato vem da seção 13.6 do plano da entrega 2: 5 a 32 caracteres de `a-z`, `0-9` e `_`).

### 3.2 Comportamento do analisador de URL do Node 22 (medido, 31 entradas)
O `new URL()` **não normaliza** o que precisamos; o plano deve tratá-lo só como analisador sintático:
| Entrada | O que o `new URL()` faz | Regra decorrente |
|---|---|---|
| `t.me/X` sem esquema | exige esquema; precisa de prefixo `https://` | prefixar quando não houver esquema |
| `@Canal_Exemplo` | vira host `canal_exemplo` | tratar `@usuario` **antes** de analisar como URL |
| `https://T.ME./x` | mantém o ponto final (`t.me.`) | remover ponto final do host |
| `https://user:pw@t.me/x` | aceita credenciais | **rejeitar** userinfo |
| `https://t.me:8443/x` | aceita porta | rejeitar porta que não seja a padrão |
| `https://t.me/canal%5Fexemplo`, `...%0A` | mantém a codificação | **não decodificar**; rejeitar `%` no caminho |
| `https://t.mе/x` (letra cirílica) | converte para punycode `t.xn--m-jtb` | host fora da lista é rejeitado |
| `https://ｔ.ｍｅ/x` (largura total) | normaliza para `t.me` | rejeitar entrada com caractere não ASCII, antes de analisar (defesa contra homógrafos) |
| `https://t.me/ｃanal` | codifica o caractere | rejeitado pelo formato do username |
| `https://t.me.evil.com/x`, `https://evil.com/t.me/x` | hosts diferentes | rejeitados pela lista de hosts |
| `https://t.me//x`, `https://t.me/canal exemplo` | aceita | caminho precisa ter exatamente um segmento válido |
| `javascript:alert(1)` | aceita como URL | só esquemas `http`, `https` e `tg` |
| `https://t.me/s/x`, `/x/123`, `/c/1/2`, `/+hash`, `/joinchat/h`, `/addstickers/p`, `/share/url`, `/proxy` | aceita | rejeitar com erro **tipado e específico** |
| `?start=1`, `#x` | mantém a consulta | descartar consulta e fragmento |

### 3.3 O que já está provado no banco
Os padrões usados abaixo (chaves compostas adiáveis, restrições de coerência, triggers `BEFORE`/`AFTER`, bloqueio por `FOR UPDATE` e bloqueio consultivo, tabelas append-only) foram exercitados e testados com concorrência nos PRs 7 e 8. Nada novo de PostgreSQL precisa de experimento prévio, salvo o item 6.3 (trigger de verificação), que terá teste dedicado.

## 4. Funções puras de domínio (PR 3a, sem banco)
Local sugerido: `src/domain/` (módulos TypeScript sem dependências, testados com Vitest; só dependem de `node:` e da plataforma).

### 4.1 `normalizeTelegramUrl(input): Result`
- Retorna `{ ok: true, username, url }` com `url = "https://t.me/" + username` em minúsculas, ou `{ ok: false, error }` com erro **tipado**, nunca lançando e nunca "adivinhando".
- Aceita: `t.me/x`, `http(s)://t.me/x`, `telegram.me`, `telegram.dog`, `www.` dessas, barra final, `?consulta`, `#fragmento`, `@x` e `tg://resolve?domain=x` (sem `post`). Espaços nas pontas são removidos.
- Rejeita, com código próprio: `EMPTY`, `TOO_LONG` (entrada acima de 300 caracteres), `NON_ASCII`, `UNSUPPORTED_SCHEME`, `HOST_NOT_ALLOWED`, `HAS_CREDENTIALS`, `HAS_PORT`, `PRIVATE_INVITE` (`+`, `joinchat`, `tg://join`), `MESSAGE_LINK`, `PREVIEW_LINK` (`/s/`), `RESERVED_PATH` (`addstickers`, `share`, `proxy`, `login`, `web`, `c`, `socks`, `addlist`...), `PERCENT_ENCODING`, `EXTRA_PATH_SEGMENTS`, `USERNAME_INVALID` (formato `^[a-z0-9_]{5,32}$` após minúsculas). **Convites privados, links de mensagem e `/s/` ficam fora da v1 por política do produto MegaGrupos, e não porque sejam inválidos no Telegram** (a documentação oficial os descreve como formatos válidos, e a forma `/s/` nem foi confirmada); o erro tipado informa que o formato é válido no Telegram, mas não é aceito pelo MegaGrupos.
- **Dois níveis de teste, que não se confundem (seção 14.1):** (a) a função rejeita ou aceita a **entrada original**, verificada por uma tabela de casos (entrada → resultado esperado) nos testes unitários; (b) os `CHECK` do PostgreSQL validam apenas **valores já normalizados** (`telegram_username`, `normalized_telegram_url`) e não conhecem a entrada original. Portanto, **nem toda entrada rejeitada pelo normalizador viola um `CHECK`**: por exemplo, `https://t.me/+AbC` ou `https://t.me/x/123` são rejeitadas pela função, mas o banco nunca as vê. O teste de integração comprova só duas coisas: todo `url` **aceito** pela função satisfaz os `CHECK` de `communities` e de `submissions`; e valores **normalizados malformados** inseridos diretamente (por exemplo um username de 4 caracteres ou com maiúsculas) são recusados pelo banco.
- Usernames de 4 caracteres ou menos ficam fora da v1 (`USERNAME_INVALID`). Isso é uma **escolha de produto conservadora**: a documentação oficial lida indica 5 a 32 caracteres para nomes comuns, e nomes mais curtos podem existir como **colecionáveis** (Fragment), categoria que o Telegram trata à parte. O código **não** infere colecionável pelo tamanho; a distinção comum/colecionável fica para a coluna futura `username_kind` (`basic`, `collectible`, `unknown`) quando houver verificação por API.

### 4.2 `generateSlug(title, options): string`
- Pipeline: normalização NFD, remoção de marcas diacríticas, minúsculas, qualquer sequência fora de `a-z0-9` vira um hífen, hífens repetidos e das pontas são removidos, corte em 80 caracteres no limite de um hífen. `ç`, `ã`, `é` etc. funcionam por NFD (`educação` → `educacao`).
- Título sem nenhum caractere latino aproveitável (ex.: só emojis ou outro alfabeto) usa o fallback `grupo-<username>` ou `canal-<username>`, nunca um slug vazio.
- Slug reservado (`RESERVED_SLUGS`) ou curto demais (menos de 3 caracteres) recebe o sufixo do tipo (`grupo-`, `canal-`).
- **Colisões:** a função só propõe candidatos (`base`, `base-2`, `base-3`, ...). A **unicidade quem garante é o banco** (índice único e guarda de slugs históricos): o serviço tenta inserir e, diante de `23505`, passa ao próximo candidato, com limite de tentativas. Nunca se confia em "consultar antes e inserir depois".
- O slug **não** é regenerado quando o título muda (URLs estáveis). Mudança de slug é uma ação explícita de moderação que grava o histórico (já garantido pelo trigger da 2b).

### 4.3 Estados: tabelas de transição como dado
Um módulo exporta, para cada máquina, a tabela `de → [para...]`. O teste unitário valida a tabela; o teste de integração **cruza** a tabela com os triggers do banco (para cada par possível de estados, a transição é aceita no banco se, e somente se, a tabela a aceita). Assim código e banco não divergem em silêncio.

### 4.4 `resolveSlug(...)` (pendência P1)
Função pura que recebe o resultado de uma consulta (entidade atual, se achada por slug vivo; ou a entidade apontada por um slug histórico) e o **escopo da rota** (`general` ou `adult`), e decide: `found`, `redirect(slug atual)`, `gone` ou `not_found`. Regras: (a) redirecionamento só se o escopo **atual** da entidade for igual ao da rota; (b) um slug histórico cuja entidade hoje é adulta, pedido por uma rota geral, resulta em `not_found` (sem 301 e sem revelar existência); (c) entidade não publicada resulta em `not_found` (ou `gone` quando arquivada, a definir com SEO); (d) nunca há correntes de redirecionamento: o destino é sempre o slug **vivo** atual.

## 5. Modelo de dados (PR 3b)
Convenções iguais às da 2: `bigint GENERATED ALWAYS AS IDENTITY`, `timestamptz`, `text` + `CHECK` para enumerações, `created_at` e `updated_at` por trigger, nada apagado pela aplicação, dados de teste sintéticos.

### 5.1 `submissions`
| Coluna | Regra |
|---|---|
| `id` | PK |
| `type` | `group` ou `channel` |
| `title`, `description` | mesmos limites de `communities` (1 a 120; até 2000) |
| `raw_telegram_url` | como enviado, até 300 caracteres (evidência; **nunca** exibido sem escape) |
| `telegram_username`, `normalized_telegram_url` | preenchidos pelo serviço com a função 4.1; mesmos `CHECK` de formato e de igualdade de `communities` |
| `language` | padrão `pt-BR`, mesmo formato |
| `proposed_age_rating` | `general` ou `adult`; **proposta** do submissor, a moderação decide |
| `suggested_category_name` | opcional, até 80 caracteres |
| `contact` | e-mail opcional, até 254 caracteres, privado |
| `contact_purged_at` | preenchido quando o contato for apagado (seção 5.6) |
| `status` | `received`, `approved`, `rejected`, `duplicate`, `spam`; padrão `received` |
| `reviewed_at`, `reviewed_by` | `reviewed_at` obrigatório quando `status <> 'received'`; `reviewed_by` nulo e **sem FK** até existir a tabela de usuários |
| `community_id` | FK `RESTRICT`; **obrigatório se e somente se** `status = 'approved'` |
| `rejection_reason` | lista fechada (`policy`, `invalid_link`, `not_public`, `wrong_type`, `low_quality`, `other`), só para `rejected` |
| `created_at`, `updated_at` | |

- **Dedupe:** `UNIQUE (normalized_telegram_url) WHERE status = 'received'`: no máximo uma submissão pendente por link.
- **Concorrência na aprovação:** a aprovação trava a submissão `FOR UPDATE`, confere o estado e cria a comunidade; duas aprovações simultâneas do mesmo link ou uma aprovação de link já cadastrado terminam em `23505`, tratado pelo serviço como `duplicate`, e não em duas linhas.
- Índices: `(status, created_at)` para a fila; `(proposed_age_rating, status, created_at)` para a fila por escopo etário.
- **Sem IP e sem user agent** no banco (minimização da LGPD); limite de envios fica para a borda (etapa de segurança).

### 5.2 `submission_categories`
Categorias propostas, em tabela e não em `text[]`, para que a integridade seja do banco: PK (`submission_id`, `category_id`), FK para `submissions` (`CASCADE`, só vale para exclusão física excepcional) e para `categories` (`RESTRICT`). **Sem** FK composta de escopo etário: a classificação final é da moderação, e a coerência é exigida na aprovação, onde `community_categories` já impõe o escopo. Limite de 3 categorias por submissão (trigger de contagem, regra do plano da 2).

### 5.3 `verification_logs` (append-only)
`id`, `community_id` (FK `RESTRICT`), `outcome` (`active`, `invalid`, `unknown`, `error`), `method` (`manual`, `format_check`; `automated_http` só quando houver decisão do proprietário, seção 10), `evidence_summary` (até 280 caracteres, **sem dados pessoais**), `actor_id` (nulo, sem FK), `checked_at` (padrão `now()`, **não pode estar no futuro**), `created_at`. Índice (`community_id`, `checked_at DESC`). Triggers de somente acréscimo, como nas tabelas de histórico da 2b.

### 5.4 `reports`
`id`; `community_id` (FK `RESTRICT`); `reason` em lista fechada (`dead_link`, `illegal`, `minors`, `non_consensual_intimate`, `wrong_age_rating`, `fraud`, `spam`, `copyright`, `other`); `details` até 1000 caracteres; `reporter_contact` opcional, até 254, privado; `status` (`open`, `reviewing`, `actioned`, `dismissed`); `resolution_note` até 500; `resolved_at` (**obrigatório se e somente se** `status` for `actioned` ou `dismissed`); `legal_hold` (seção 5.6; obrigatório para motivos graves); `reviewed_by` (nulo, sem FK); `created_at`, `updated_at`.
- Índices: (`status`, `created_at`); (`community_id`, `status`); índice parcial dos motivos **graves** (`illegal`, `minors`, `non_consensual_intimate`) com `status IN ('open','reviewing')`, para a fila priorizada.
- Segurança do conteúdo: `details` é texto livre e pode conter material sensível; nunca é exibido publicamente, fica apenas na área restrita. **Denúncias graves exigem procedimento específico, aprovado juridicamente, antes de qualquer operação pública de denúncias** (seção 14.4); até lá a tabela existe apenas como estrutura.

### 5.5 Transições de estado impostas pelo banco
Triggers `BEFORE UPDATE OF status` com a tabela acima (seção 4.3). Estados terminais de submissões e denúncias não voltam atrás (apenas o campo de contato pode ser apagado).
| Máquina | Transições permitidas |
|---|---|
| `submissions` | `received → approved` \| `rejected` \| `duplicate` \| `spam` |
| `reports` | `open → reviewing`; `open → actioned` \| `dismissed`; `reviewing → actioned` \| `dismissed` |
| `communities` | `pending → published` \| `rejected`; `published → suspended` \| `archived`; `suspended → published` \| `archived`; `rejected → pending`; `archived → pending` |
- A tabela de `communities` é **nova** (a 2 não restringia transições). Não afeta inserções: um `INSERT` pode nascer em qualquer estado (as fixtures e a regra de publicação continuam valendo); a restrição vale para `UPDATE` de `status`.
- Publicar continua exigindo `age_rating_reviewed_at`, `published_at` e exatamente uma categoria principal (já garantidos).
- **Eventos obrigatórios (decisão 6):** desenho detalhado na seção 14.3. Resumo: cada mudança real de `status` ou de `age_rating` de uma comunidade cria, por trigger, **um registro pendente** numa tabela auxiliar transitória; **exatamente um** evento de `moderation_events`, inserido depois na mesma transação, **consome** esse registro e precisa corresponder a ele (ação, entidade, valor anterior e valor novo). Duas mudanças do mesmo tipo na mesma transação, inclusive mudança seguida de reversão, e o reaproveitamento de um evento são impossíveis. Nenhum evento genérico vale.
- `age_rating_reviewed_at` **não comprova revisão humana**: é só um carimbo preenchido por quem tem acesso ao banco. A confirmação humana de classificação etária só passa a ter valor depois de autenticação, RBAC e identificação confiável do responsável (seção 14.2); até lá ela é um dado estrutural, sem força de decisão.

### 5.6 Retenção e privacidade (LGPD)
Todos os prazos abaixo são **propostas provisórias, pendentes de análise jurídica**, e nenhuma rotina de apagamento é agendada nesta entrega (seção 14.4).
- **Três políticas separadas**, cada uma com prazo e função próprios: (1) contato do **submissor** (`submissions.contact`); (2) contato do **denunciante** (`reports.reporter_contact`); (3) **evidências necessárias para apuração** (`reports.details`, `resolution_note` e o histórico). Funções `purge_submission_contacts(older_than interval)` e `purge_reporter_contacts(older_than interval)`, ambas testadas e ninguém as agenda; as evidências **não** são apagadas por nenhuma rotina automática.
- Registros de denúncias com motivo grave (`illegal`, `minors`, `non_consensual_intimate`) nascem com `legal_hold = true` (`CHECK`: motivo grave implica `legal_hold`). Nenhuma função de limpeza toca registros em `legal_hold`; liberar exige decisão humana identificada, depois de autenticação e parecer jurídico.
- Uma submissão ou denúncia **aberta** nunca tem o contato apagado. O `UPDATE` que zera o contato é a única alteração permitida em registros terminais.
- Nada de IP, user agent, geolocalização ou identificadores de dispositivo.
- `raw_telegram_url` pode conter dados do submissor; limite de tamanho e tratamento como dado não confiável.
- Logs de verificação não guardam dados pessoais por construção (campo curto e livre de contato).

## 6. Verificação de links
### 6.1 O que esta entrega faz
Somente **verificação estrutural** (`format_check`, usando 4.1) e **registro** de verificações manuais (`manual`) feitas por uma pessoa. O serviço `recordVerification` insere o log e atualiza `communities.verification_status` e `last_verified_at` **na mesma transação**.

### 6.2 O que não faz
Nenhuma chamada de rede ao Telegram. Verificar automaticamente se um link existe exige decidir com o proprietário: o uso de requisições a `t.me` por robô, limites de taxa, a fragilidade de depender do HTML público (não há API oficial de consulta anônima para isso), e o risco de bloqueio. **Decisão 4.**

### 6.3 Consistência entre log e ficha
Um trigger `AFTER INSERT` em `verification_logs` atualiza `communities.verification_status` e `last_verified_at` **somente se** `checked_at` for mais recente que o `last_verified_at` atual e o `outcome` for `active` ou `invalid` (`error` e `unknown` registram o fato sem alterar a ficha). Duas verificações simultâneas da mesma comunidade resolvem pelo mais recente graças ao bloqueio de linha do `UPDATE`. Teste de concorrência dedicado.

## 7. Serviços de domínio (PR 3c)
Funções TypeScript que recebem o **ator como parâmetro** (nulo por enquanto) e uma conexão/transação. **Nenhuma é importada por rota ou página**, e o teste de arquitetura da seção 8 impede que passe a ser.
1. `createSubmission`: normaliza a URL, valida os campos, insere; `23505` vira `duplicate_pending`.
2. `approveSubmission`: em uma transação, trava a submissão, cria a comunidade (`pending`, `age_rating` **definido pelo moderador**, nunca copiado cegamente da proposta), gera o slug com tentativas, cria os vínculos de categoria (com principal), registra `moderation_events` e marca a submissão `approved`. Qualquer falha desfaz tudo.
3. `rejectSubmission`, `markDuplicate`, `markSpam`.
4. `createReport` e `resolveReport` (`actioned` pode disparar `suspend` da comunidade na mesma transação, com evento).
5. `recordVerification` (6.1).
6. `findBySlug` com `resolveSlug` (4.4), consultando slug vivo e histórico.
**Os serviços da 3c ficam completamente inacessíveis por rotas** e são exercitados somente por testes. Eles **não** tomam decisões reais de moderação nem de classificação etária: nenhum dado real é criado, e a classificação etária confirmada por um responsável identificado só existe depois da etapa 5 (seção 14.2). Toda função que cria ou classifica comunidade respeita as travas já no banco (adulto real impossível; sintético nunca publicado). Nenhuma lista ou consulta pública é criada. Adultos (+18) continua exclusivamente em megagrupos.com/adultos/, desativado.

## 8. Arquitetura e segurança
- Teste de arquitetura: nenhum arquivo em `src/app/**`, `middleware`, `route handlers` ou ações de servidor importa `src/domain/**` ou `src/services/**` (cobre P2); o teste falha se qualquer importação, direta ou transitiva, aparecer. Quando a etapa 5 existir, a exposição passa por autenticação, RBAC e identificação confiável do responsável.
- Nenhum privilégio novo para `megagrupos_app` (P3). Lista prevista para a etapa de segurança: `INSERT` em `submissions`, `submission_categories`, `reports`; `SELECT` nas tabelas públicas; **nenhum** `UPDATE`, `DELETE` ou `TRUNCATE` nas tabelas de histórico; nenhuma permissão de DDL ou de alterar triggers.
- Entradas externas (`raw_telegram_url`, `details`, títulos) são tratadas como não confiáveis: parâmetros vinculados sempre, escape na saída (quando houver saída), sem concatenação de SQL.

## 9. Divisão em PRs (cada um com revisão independente)
1. **PR 3a:** `src/domain/` com 4.1, 4.2, 4.3 e 4.4; testes unitários extensos (tabelas de casos), teste de arquitetura. **Sem migration** e sem banco.
2. **PR 3b:** migrations `0004_submissions_reports_verification` (gerada) e `0005_workflow_integrity` (SQL revisado: transições, trigger de verificação, eventos obrigatórios com a tabela auxiliar `community_change_pending`, limite de categorias, `purge_submission_contacts e purge_reporter_contacts`); testes de integridade e concorrência.
3. **PR 3c:** serviços de domínio (7) com testes de integração ponta a ponta no banco, incluindo corridas de aprovação, geração de slug sob colisão e resolução de redirecionamentos entre escopos.
Arquivos esperados: `src/domain/*`, `src/db/schema/{submissions,submission-categories,reports,verification-logs}.ts`, `drizzle/0004_*.sql`, `drizzle/0005_*.sql`, `src/services/*`, `tests/unit/domain-*.test.ts`, `tests/integration/workflow-*.test.ts`, atualização de `README.md` e `docs/DECISIONS.md`.

## 10. Testes planejados (resumo)
- **URLs:** (a) tabela de pelo menos 60 casos de **entrada original → resultado do normalizador** (as 31 entradas medidas mais variações) e propriedade de idempotência (normalizar o resultado dá o mesmo resultado); (b) integração: todo valor aceito pela função satisfaz os `CHECK`, e valores **já normalizados** malformados são recusados pelo banco. Nenhum teste afirma que toda entrada rejeitada pela função viola um `CHECK`.
- **Slugs:** acentos, emojis, títulos vazios, só símbolos, reservados, limite de 80, colisão com slug vivo e histórico, 20 criações simultâneas do mesmo título (todas com slugs distintos).
- **Estados:** todos os pares de estados (aceitos e recusados) cruzados com o banco; terminais imutáveis; `community_id` só em `approved`; `resolved_at` coerente. Eventos obrigatórios: os nove grupos de testes da seção 14.3, incluindo mudança seguida de reversão, evento reaproveitado, concorrência e rollback sem resíduo.
- **Concorrência:** duas aprovações do mesmo link; aprovação contra submissão duplicada de comunidade existente; denúncia resolvida duas vezes; duas verificações simultâneas; mudança de estado sem evento (recusada).
- **Escopo etário:** resolução de slug histórico de entidade que passou de geral para adulta (sem vazamento); aprovação com categoria de escopo diferente da classificação (recusada pelo banco).
- **Privacidade e retenção:** cada função de limpeza zera só os contatos da sua política, só de registros terminais e mais antigos que o prazo informado; nunca toca registros abertos nem em `legal_hold`; evidências e histórico permanecem.
- **Estrutura:** triggers presentes e habilitados, funções com `search_path` fixo, migrations só aditivas.
- Todos os dados são sintéticos e fictícios, sem links reais.

## 11. Riscos
| Risco | Mitigação |
|---|---|
| Normalização aceitar algo que o Telegram trata de outro modo | Aceitar só formatos documentados; rejeitar o resto com erro tipado; revisar quando a documentação mudar |
| Divergência entre tabela de estados do código e do banco | Teste que cruza todos os pares |
| Verificação automática violar regras do Telegram ou ser bloqueada | Fora de escopo; decisão do proprietário |
| Texto livre de denúncia conter material ilegal ou dados pessoais | Limites, acesso restrito, `legal_hold` para motivos graves, retenção definida por parecer jurídico e procedimento específico antes de operar publicamente |
| Trigger de eventos obrigatórios complicar fluxos futuros | Isolado numa migration própria, com testes; reversível por nova migration |
| `reviewed_by`/`actor_id` nulos esquecidos na ativação | P2 vira condição de ativação; teste de arquitetura impede exposição |
| Vazamento entre escopos por redirecionamento | `resolveSlug` com regra explícita e teste de regressão |
| Concorrência em geração de slug esgotar tentativas | Limite de tentativas, erro tipado e teste com 20 inserções simultâneas |

## 12. Decisões que dependem do proprietário
1. Dividir a entrega 3 em 3a (domínio puro), 3b (banco) e 3c (serviços).
2. **Política do produto:** a v1 aceita somente links públicos por username (`t.me/<username>`, `telegram.me`, `telegram.dog`, `tg://resolve`). Convites privados, links de mensagem e `/s/` ficam fora **por escolha do MegaGrupos**, e não por serem inválidos no Telegram.
3. Prazos de retenção: **propostas provisórias, pendentes de análise jurídica**, separadas em contato de submissores, contato de denunciantes e evidências de apuração (seção 5.6; sugestão inicial de 90 dias apenas para os contatos).
4. Verificação automática de links na rede: **fora** desta entrega; decidir mais tarde se e como (recomendação: só depois da etapa de segurança e com limites de taxa).
5. Slug automático a partir do título, com sufixo numérico em colisão e fallback `grupo-<username>`/`canal-<username>`, nunca regenerado.
6. Exigir, no banco, um evento de moderação **correspondente** para toda mudança de `status` e de `age_rating` de comunidade, conforme o desenho da seção 14.3 (recomendado).
7. Tabela de transições de `communities` imposta por trigger (seção 5.5), incluindo `rejected → pending` e `archived → pending`.
8. Usernames de até 4 caracteres rejeitados na v1 como escolha conservadora de produto (a distinção entre comum e colecionável fica para `username_kind`).
9. Confirmar que nenhuma função de moderação é exposta por rota antes da etapa 5 (P2), que nenhuma decisão real de moderação ou de classificação etária ocorre antes de autenticação, RBAC e responsável identificado, e que a lista de privilégios de `megagrupos_app` (P3) é só planejamento nesta entrega.

## 13. Pendências herdadas
Consolidar as referências jurídicas (Lei 15.211/2025, Decreto 12.880/2026, ANPD, regras do Telegram) e o procedimento para denúncias graves; reconfirmar a regra de username e os formatos de link diretamente com o Telegram antes de endurecer ou relaxar a validação; medir desempenho com 100 mil e 1 milhão de linhas na entrega de benchmark; atualizar o Node local (22.14.0); P1, P2 e P3 da seção 1.1.

## 14. Ajustes da revisão do ChatGPT (PR #9): prevalecem sobre as seções anteriores
A divisão em 3a, 3b e 3c foi aprovada. Continua valendo: nenhuma implementação, migration, dependência, rota, dado real ou ativação de Adultos (+18).

### 14.1 Testes de URLs
Há duas camadas distintas. (a) `normalizeTelegramUrl` decide sobre a **entrada original** (texto digitado ou colado). (b) Os `CHECK` do PostgreSQL decidem sobre os **valores normalizados** gravados. Entradas como convites privados, links de mensagem, `/s/`, credenciais, porta ou `%` no caminho são rejeitadas pela função e **nunca chegam ao banco**; por isso não há (e não se afirma haver) um `CHECK` correspondente. A garantia de integração é a inversa: tudo que a função aceita é aceito pelo banco, e valores normalizados inválidos inseridos diretamente são recusados.

### 14.2 Moderação e identidade
- Os serviços da 3c ficam **inacessíveis por rotas**, páginas, ações de servidor e `middleware`, garantido por teste de arquitetura (P2).
- Não ocorrem decisões reais de moderação nem de classificação etária antes de autenticação, RBAC e identificação confiável do responsável. Nesta entrega, `actor_id` e `reviewed_by` são nulos e sem chave estrangeira, e os testes usam apenas dados sintéticos.
- `age_rating_reviewed_at` **isoladamente não comprova revisão humana**. A regra de publicação que o exige permanece como **barreira estrutural**, mas a revisão só é considerada válida quando existir um evento de moderação de `confirm_age_rating` com ator identificado (etapa 5). Até lá, publicar de verdade segue impossível porque não há rota nem papel de moderação.

### 14.3 Eventos obrigatórios: desenho (revisado)
**Objetivo:** cada mudança **real** de `status` ou de `age_rating` de uma comunidade corresponde, de forma individual e inequívoca, a **um único** evento de `moderation_events`, e nenhuma mudança acontece sem ele. Implementação exclusiva do PR 3b.

**Por que o índice único parcial sozinho não basta:** um índice em `moderation_events (community_id, txid)` só limita quantos *eventos* existem; ele não observa as mudanças em `communities`. Uma sequência como `published → suspended → published` pode ter o primeiro `UPDATE` coberto por um evento e o segundo por nenhum, ou, pior, um mesmo evento ser interpretado como justificativa de mais de uma mudança. A correspondência precisa ser feita **entre a mudança e o evento**, e não só contando eventos. Por isso este desenho substitui o índice único parcial e a coluna `txid` como mecanismo (o `txid` pode continuar existindo apenas como dado informativo de auditoria).

**Mecanismo: tabela auxiliar transitória `community_change_pending`.** Ela nunca guarda histórico: o histórico fica só em `moderation_events`.
- Colunas: `id`, `community_id` (FK `RESTRICT`), `kind` (`status` ou `age_rating`), `from_value`, `to_value`, `matched` (booleano, padrão `false`), `created_at`.
- **`UNIQUE (community_id, kind)`**: no máximo um registro pendente por comunidade e por tipo. Como o registro só desaparece no commit (ou some no rollback), isto garante, **de forma imediata e no PostgreSQL**, no máximo **uma mudança real de status e uma de classificação etária por comunidade por transação**.
- **Trigger 1, `BEFORE UPDATE` em `communities`** (`WHEN OLD.status IS DISTINCT FROM NEW.status`, e outro para `age_rating`), depois da validação da tabela de transições: insere o registro pendente (`from_value = OLD`, `to_value = NEW`). Um segundo `UPDATE` real do mesmo tipo na mesma transação viola o índice único no ato, e a transação inteira é recusada. Mudança seguida de reversão (`A → B → A`) é uma segunda mudança real e cai na mesma recusa, porque a regra conta **mudanças reais**, não o efeito líquido. Um `UPDATE` que não altera o valor não cria registro.
- **Trigger 2, `BEFORE INSERT` em `moderation_events`** (ações de mudança de estado ou de classificação): localiza com `SELECT ... FOR UPDATE` o registro pendente da comunidade para o tipo correspondente à ação, com `matched = false`. Se não houver, **recusa** (evento sem mudança real, ou evento além do primeiro). Exige `action` igual à ação do mapa fixo para o par (`from_value`, `to_value`) **do registro pendente**, e `from_value` e `to_value` do evento iguais aos do registro; qualquer diferença (ação, comunidade, valores) é recusada. Se tudo confere, marca `matched = true` na mesma operação. Resultado: **um evento consome um registro, uma única vez**; um segundo evento para a mesma mudança não encontra registro livre e é recusado, e um evento não pode ser reaproveitado para outra transição.
- **Trigger 3, *constraint trigger* deferido** (`AFTER INSERT` em `community_change_pending`, `DEFERRABLE INITIALLY DEFERRED`): no commit, exige `matched = true` (uma mudança sem evento aborta a transação) e então **apaga** o registro. Ao fim de toda transação confirmada a tabela volta a estar **vazia**.
- **Mapa fixo de ações por transição** (único, testado e usado também pelo código): `pending → published`: `approve`; `pending → rejected`: `reject`; `published → suspended`: `suspend`; `published → archived` e `suspended → archived`: `archive`; `suspended → published`, `rejected → pending` e `archived → pending`: `restore`; mudança de `age_rating`: `reclassify_age`. Ações de outro tipo (`change_slug`, `move_category`, `confirm_age_rating`) não participam deste mecanismo.
- **Ordem exigida:** o evento é inserido **depois** do `UPDATE` na mesma transação (o `UPDATE` cria o pendente e o evento o consome). Evento inserido antes é recusado, e isso faz parte do contrato dos serviços da 3c.
- **Eventos de categorias** (`category_id`) ficam fora deste mecanismo na entrega 3; podem ganhar o mesmo padrão depois, sem mudar o desenho.

**Rollback:** o registro pendente e o evento nascem na mesma transação; um `ROLLBACK` descarta ambos, sem histórico residual.

**Concorrência (corrigida pelo experimento da seção 14.3.1):** o `UPDATE` trava a linha da comunidade, e duas transações que mudam o mesmo registro são serializadas. Depois que a primeira confirma, o `UPDATE` da segunda é reavaliado sobre a linha já confirmada: (a) se o destino é **o mesmo** (dois `suspend` simultâneos), ele vira um **no-op inofensivo**, sem pendente nem evento, e o **evento** da perdedora é recusado por não haver pendente; (b) se o destino é **outro** (`suspend` contra `archive` a partir do mesmo estado antigo), a transição é validada a partir do estado novo, e o evento montado com o estado antigo é recusado por divergir do pendente. Em ambos os casos há exatamente um vencedor e um evento. (A frase anterior, de que a segunda falharia pela tabela de transições, estava imprecisa.)

**Justificativa da escolha:** (a) usar `txid` como chave permanente de um livro-razão poderia repetir valores após a restauração de uma cópia em outro cluster e gerar falsos conflitos; a tabela transitória não depende de identificadores de transação. (b) A verificação imediata do `UNIQUE` falha no momento do segundo `UPDATE`, com mensagem clara, em vez de só no commit. (c) O histórico permanente continua um só: `moderation_events`. (d) Custo: uma gravação e uma exclusão extras por mudança de estado, aceitável porque mudanças de estado são raras. (e) Alternativas descartadas: contador de transições em coluna de `communities` (precisaria ser zerado e não detecta a reversão na mesma transação sem estado extra) e verificação só por contagem de eventos (não faz a correspondência individual).

**Testes permanentes (PR 3b):**
1. Duas mudanças de `status` da mesma comunidade na mesma transação: a segunda é recusada no ato.
2. Mudança seguida de reversão na mesma transação (`published → suspended → published`; `pending → rejected → pending`): recusada.
3. Evento reaproveitado: um só evento para duas transições (inclusive de comunidades diferentes), e dois eventos para a mesma mudança: recusados.
4. Evento correto aceito; evento incorreto em cada campo (ação fora do mapa, ação genérica, comunidade errada, `from_value`, `to_value`) recusado.
5. Mudança sem evento: o commit falha; evento sem mudança: recusado; evento antes do `UPDATE`: recusado.
6. Reclassificação etária: uma por transação; reclassificação seguida de reversão recusada; mudança de status e de classificação na mesma transação aceitas, cada uma com o seu evento.
7. Concorrência com conexões reais, já exercitada no experimento da seção 14.3.1: mesma comunidade com o mesmo destino (no-op e evento recusado), com destinos diferentes, comunidades diferentes sem interferência, 15 corridas repetidas, e o mesmo cenário em `REPEATABLE READ` (erro `40001`).
8. Rollback: depois de `ROLLBACK`, não restam registros pendentes nem eventos; depois de `COMMIT`, a tabela auxiliar está vazia.
9. Estrutura: triggers presentes, habilitados e com `search_path` fixo; a tabela auxiliar fica vazia ao fim de cada teste.

**Limites conhecidos:** o mecanismo prova que **houve** um evento para cada mudança, mas **não prova quem agiu**; a identidade do ator depende da etapa 5 (P2). Um superusuário pode desabilitar triggers (P3). Inserções diretas de comunidades (`INSERT`) não geram mudança de estado e ficam fora deste mecanismo.

### 14.3.1 Validação experimental do mecanismo (resultado)
Experimento isolado, **sem arquivos no repositório e sem migrations oficiais**, executado em um banco descartável criado pelo helper protegido dos testes (nome `megagrupos_test_` seguido de 16 hexadecimais, removido ao final). O script foi apagado; o `megagrupos_dev` foi comparado antes e depois (bancos, tabelas, extensões) e permaneceu **idêntico**, sem bancos de teste restantes. Nada na configuração ou nas credenciais do PostgreSQL foi alterado. PostgreSQL 17.12 local, nível de isolamento `READ COMMITTED`, esquema reduzido (`communities` com `status` e `age_rating`, `moderation_events`, `community_change_pending`, tabela de transições por função e os três triggers do desenho). Dados puramente sintéticos.

**Resultado: 37 verificações, 37 aprovadas, 0 reprovadas** (rodado duas vezes; a segunda execução repetiu 37 de 37). Uma verificação inicial reprovou por erro **do próprio teste** (contava eventos acumulados em vez de comparar com o total anterior) e uma segunda expôs uma **imprecisão do desenho**, corrigida no parágrafo de concorrência acima.
| Cenário | Resultado observado |
|---|---|
| Mudança com evento correto | confirma; tabela auxiliar vazia; um evento permanente |
| Mudança sem evento | falha no commit (`23514`, `communities_change_has_event`); estado inalterado |
| Evento sem mudança | recusado no ato (`moderation_events_has_pending_change`) |
| Evento antes do `UPDATE` | recusado (a ordem é um contrato) |
| Evento com ação errada, ação genérica fora do mapa, `from_value` ou `to_value` errados, valores nulos, ação de tipo errado, comunidade errada | todos recusados; estado inalterado |
| Duas mudanças de status na mesma transação | o segundo `UPDATE` falha **imediatamente** (`23505`, `community_change_pending_one_per_kind`); transação desfeita |
| Mudança seguida de reversão (status e classificação etária), com ou sem evento | recusada da mesma forma |
| Status e classificação etária na mesma transação | aceitos, cada um com o seu evento; um evento de status sozinho **não** cobre a mudança etária |
| Mesmo evento usado duas vezes; um evento para duas mudanças | o segundo não encontra pendente livre e é recusado |
| Rollback | pendente e evento existem dentro da transação e desaparecem no `ROLLBACK`, sem resíduo |
| Tabela auxiliar após todos os commits | vazia |
| `SET CONSTRAINTS ALL IMMEDIATE` | **falha de forma segura** (a verificação roda cedo e reprova), não permite burlar |
| `SET CONSTRAINTS ALL DEFERRED` | continua funcionando |
| Transação abortada antes | a mesma mudança funciona depois, sem pendente residual |
| Concorrência: mesma comunidade | a segunda transação **bloqueia** na trava da linha (observado em `pg_stat_activity`); depois, no-op do `UPDATE` e evento recusado (seção 14.3) |
| Concorrência: destinos diferentes a partir do mesmo estado | evento da perdedora recusado por divergir do pendente; estado final é o do vencedor |
| Concorrência: comunidades diferentes | as duas confirmam, sem interferência |
| 15 corridas diretas pela mesma transição | em todas, exatamente um vencedor, um erro `23514` e um evento |
| `INSERT` simples de comunidade | não cria pendente (fora do mecanismo, como documentado) |

**Comportamento do constraint trigger deferido sobre a linha que o disparou** (sondagem dedicada): o gatilho consegue **ler** a linha com as alterações já feitas pela mesma transação, **atualizá-la** e **removê-la**, e depois enxerga a remoção; a tabela fica vazia após o commit. O gatilho **também dispara para uma linha que a transação já apagou** (nesse caso a consulta não encontra nada). Por isso a função final do desenho trata `NOT FOUND` como "nada a fazer" (o desenho já previa a leitura por `id`).

**Limitações do experimento:**
- Esquema reduzido: não inclui as demais restrições de `communities`, a chave estrangeira de categorias nem as tabelas reais; a integração com elas é testada no PR 3b.
- Apenas `READ COMMITTED`. Em `REPEATABLE READ` ou `SERIALIZABLE`, uma atualização concorrente do mesmo registro falha com erro de serialização (`40001`) em vez de virar no-op; o PR 3b inclui esse teste e os serviços tratam `40001` como "tentar de novo".
- Concorrência com **duas** conexões por cenário (as corridas repetidas foram 15); não é prova de ausência de falhas sob carga.
- Uma função com `SECURITY DEFINER`, `session_replication_role = replica` ou desabilitar triggers (superusuário) contornam qualquer trigger: continua sendo a pendência **P3**.
- Mensagens de erro saem no idioma do servidor (português); os testes devem comparar `code` e `constraint`, nunca o texto.
- O experimento valida o **mecanismo**, não o código final: nomes, mensagens e o mapa de ações serão revistos na implementação.

### 14.3.2 Correção do mecanismo após a revisão do PR #11 (prevalece sobre 14.3 e 14.3.1)
**Falha encontrada e reproduzida:** no desenho original o *constraint trigger* adiado apagava o registro pendente. `SET CONSTRAINTS ALL IMMEDIATE` executa esse gatilho antes do commit; o registro, que também era a garantia de "uma mudança por transação", era apagado, e uma segunda mudança da mesma comunidade na mesma transação passava (`UPDATE` + evento, `SET CONSTRAINTS ALL IMMEDIATE`, `SET CONSTRAINTS ALL DEFERRED`, segundo `UPDATE` + evento, `COMMIT`: aceito, com dois eventos). O teste real, em banco descartável, confirmou o contorno antes da correção.

**Correção (apenas migrations; o schema Drizzle ganhou a coluna `txid`):**
- O registro pendente carrega `txid` (`txid_current()`, gravado pelo trigger; um cliente não consegue forjá-lo) e **nada o apaga dentro da transação**: o gatilho adiado agora apenas **verifica** `matched`. Executá-lo cedo (`IMMEDIATE`) não consome a garantia de unicidade; um registro sem evento naquele momento falha com segurança.
- Ao registrar uma nova mudança, o trigger primeiro apaga os registros **de transações anteriores** da mesma comunidade e do mesmo tipo (`txid <> txid_current()`) e então insere o novo; a restrição `UNIQUE (community_id, kind)` continua sendo a trava imediata, agora contra o registro da **própria** transação. A remoção direta de um registro da transação corrente é recusada.
- O evento só consome registros da transação corrente (`txid = txid_current()`) e ainda não correspondidos, então um registro antigo nunca justifica um evento novo.
- **Consequência de projeto:** a tabela deixa de ficar vazia depois do commit. Fica no máximo um registro, já correspondido e inerte, por comunidade e tipo, até a próxima mudança. A garantia observável passou a ser: **nenhum registro aguardando evento fora de uma transação**. O identificador de transação não é usado como chave permanente de histórico, e um `txid` repetido depois de uma restauração só poderia causar uma recusa indevida, nunca uma aceitação indevida.
- Testes permanentes: `SET CONSTRAINTS ALL` e por nome, `IMMEDIATE` e `DEFERRED` em qualquer ordem, reversão após alternar o modo (status e classificação etária), evento reaproveitado ou antigo, corridas com alternância no meio, rollback e savepoint, e falsificação do `txid`.

### 14.4 Retenção e denúncias
- Os 90 dias são **proposta provisória**, pendente de análise jurídica, e valem somente como ponto de partida para os contatos.
- Três políticas separadas (contato de submissores, contato de denunciantes e evidências para apuração), detalhadas na seção 5.6, com `legal_hold` para motivos graves.
- **Denúncias graves exigem procedimento específico, aprovado juridicamente, antes de qualquer operação pública** (recebimento, triagem prioritária, preservação de evidências, comunicações obrigatórias e canais oficiais). Esta entrega não abre canal público de denúncias.

### 14.5 Links do Telegram
- Aceitar apenas links públicos por username é **decisão de produto do MegaGrupos**, não afirmação de validade do Telegram. Convites privados, links de mensagem e `/s/` estão fora da v1 por essa política (e `/s/` nem foi confirmada na documentação oficial lida).
- A distinção entre usernames **comuns** e **colecionáveis** é preservada: os colecionáveis existem oficialmente (API Fragment), mas o seu formato não está documentado nas páginas lidas; a v1 aceita apenas o formato documentado para nomes comuns (5 a 32 caracteres `a-z`, `0-9`, `_`) e não infere colecionável pelo tamanho.

### 14.6 Escopo preservado
Adultos (+18) permanece **exclusivamente em megagrupos.com/adultos/**, sem domínio ou subdomínio separado, e **desativado** (`ADULT_SECTION_ENABLED=false`, `ADULT_INDEXING_ENABLED=false`). As pendências **P1** (resolução de redirecionamentos respeita o escopo etário atual), **P2** (autenticação, RBAC e responsável identificável antes de qualquer moderação) e **P3** (privilégios restritos para `megagrupos_app` e proteção contra alteração de triggers) continuam valendo, nos termos da seção 1.1.

## Fontes consultadas
[Telegram: links](https://core.telegram.org/api/links) (leitura parcial, ver 3.1) e as fontes de username já listadas na seção 13.6 de `docs/STAGE-2-DELIVERY-2-PLAN.md`.
