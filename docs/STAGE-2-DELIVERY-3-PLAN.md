# Etapa 2, entrega 3: submissões, denúncias, verificação, URLs do Telegram, slugs e estados

Status: **plano para revisão. Nada deste plano foi implementado.** Base: `docs/STAGE-2-DATABASE-PLAN.md` (seções 3, 4 e 16), `docs/STAGE-2-DELIVERY-2-PLAN.md` e a fundação já integrada (PRs 5, 7 e 8). Restrições em vigor: não publicar o site; não ativar cadastro nem moderação pública; não importar dados de outros projetos; não ativar Adultos (+18); não contratar serviços; nenhuma migration destrutiva; não implementar sem nova autorização.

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
- Rejeita, com código próprio: `EMPTY`, `TOO_LONG` (entrada acima de 300 caracteres), `NON_ASCII`, `UNSUPPORTED_SCHEME`, `HOST_NOT_ALLOWED`, `HAS_CREDENTIALS`, `HAS_PORT`, `PRIVATE_INVITE` (`+`, `joinchat`, `tg://join`), `MESSAGE_LINK`, `PREVIEW_LINK` (`/s/`), `RESERVED_PATH` (`addstickers`, `share`, `proxy`, `login`, `web`, `c`, `socks`, `addlist`...), `PERCENT_ENCODING`, `EXTRA_PATH_SEGMENTS`, `USERNAME_INVALID` (formato `^[a-z0-9_]{5,32}$` após minúsculas).
- Uma tabela de casos **compartilhada** (entrada → resultado esperado) alimenta o teste unitário e o teste de integração, que comprova que todo `url` aceito satisfaz o `CHECK` de `communities` e todo `url` rejeitado é recusado também por quem quer que tente inseri-lo diretamente (teste de propriedade com entradas geradas de forma determinística).
- Usernames de 4 caracteres ou menos (colecionáveis, não confirmados oficialmente) são rejeitados em `USERNAME_INVALID` na v1.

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
`id`; `community_id` (FK `RESTRICT`); `reason` em lista fechada (`dead_link`, `illegal`, `minors`, `non_consensual_intimate`, `wrong_age_rating`, `fraud`, `spam`, `copyright`, `other`); `details` até 1000 caracteres; `reporter_contact` opcional, até 254, privado; `status` (`open`, `reviewing`, `actioned`, `dismissed`); `resolution_note` até 500; `resolved_at` (**obrigatório se e somente se** `status` for `actioned` ou `dismissed`); `reviewed_by` (nulo, sem FK); `created_at`, `updated_at`.
- Índices: (`status`, `created_at`); (`community_id`, `status`); índice parcial dos motivos **graves** (`illegal`, `minors`, `non_consensual_intimate`) com `status IN ('open','reviewing')`, para a fila priorizada.
- Segurança do conteúdo: `details` é texto livre e pode conter material sensível; nunca é exibido publicamente, fica apenas na área restrita, e o limite de tamanho e a exclusão do contato (5.6) valem aqui também. Denúncias de motivos graves entram na fila prioritária; o procedimento de resposta (inclusive comunicações obrigatórias) depende de parecer jurídico, **pendência herdada**.

### 5.5 Transições de estado impostas pelo banco
Triggers `BEFORE UPDATE OF status` com a tabela acima (seção 4.3). Estados terminais de submissões e denúncias não voltam atrás (apenas o campo de contato pode ser apagado).
| Máquina | Transições permitidas |
|---|---|
| `submissions` | `received → approved` \| `rejected` \| `duplicate` \| `spam` |
| `reports` | `open → reviewing`; `open → actioned` \| `dismissed`; `reviewing → actioned` \| `dismissed` |
| `communities` | `pending → published` \| `rejected`; `published → suspended` \| `archived`; `suspended → published` \| `archived`; `rejected → pending`; `archived → pending` |
- A tabela de `communities` é **nova** (a 2 não restringia transições). Não afeta inserções: um `INSERT` pode nascer em qualquer estado (as fixtures e a regra de publicação continuam valendo); a restrição vale para `UPDATE` de `status`.
- Publicar continua exigindo `age_rating_reviewed_at`, `published_at` e exatamente uma categoria principal (já garantidos).
- **Eventos obrigatórios (decisão 6, seção 10):** um *constraint trigger* deferido exige que toda mudança de `status` de uma comunidade, na mesma transação, tenha um `moderation_events` correspondente. Assim nenhum caminho de código muda o estado sem deixar rastro.

### 5.6 Retenção e privacidade (LGPD)
- `contact` e `reporter_contact`: apagados X dias após a decisão (**decisão 3**; sugestão: 90 dias) por rotina explícita, **não** automática nesta entrega. A função `purge_contacts(older_than interval)` é entregue e testada, mas ninguém a agenda ainda. O `UPDATE` que zera o contato é a única alteração permitida em registros terminais.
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
Adultos: toda função que cria ou classifica comunidade respeita as travas já no banco (adulto real impossível; sintético nunca publicado). Nenhuma lista ou consulta pública é criada.

## 8. Arquitetura e segurança
- Teste de arquitetura: nenhum arquivo em `src/app/**` importa `src/domain/**` ou os serviços de moderação (cobre P2). Quando a etapa 5 existir, a exposição passa por autenticação e RBAC.
- Nenhum privilégio novo para `megagrupos_app` (P3). Lista prevista para a etapa de segurança: `INSERT` em `submissions`, `submission_categories`, `reports`; `SELECT` nas tabelas públicas; **nenhum** `UPDATE`, `DELETE` ou `TRUNCATE` nas tabelas de histórico; nenhuma permissão de DDL ou de alterar triggers.
- Entradas externas (`raw_telegram_url`, `details`, títulos) são tratadas como não confiáveis: parâmetros vinculados sempre, escape na saída (quando houver saída), sem concatenação de SQL.

## 9. Divisão em PRs (cada um com revisão independente)
1. **PR 3a:** `src/domain/` com 4.1, 4.2, 4.3 e 4.4; testes unitários extensos (tabelas de casos), teste de arquitetura. **Sem migration** e sem banco.
2. **PR 3b:** migrations `0004_submissions_reports_verification` (gerada) e `0005_workflow_integrity` (SQL revisado: transições, trigger de verificação, eventos obrigatórios, limite de categorias, `purge_contacts`); testes de integridade e concorrência.
3. **PR 3c:** serviços de domínio (7) com testes de integração ponta a ponta no banco, incluindo corridas de aprovação, geração de slug sob colisão e resolução de redirecionamentos entre escopos.
Arquivos esperados: `src/domain/*`, `src/db/schema/{submissions,submission-categories,reports,verification-logs}.ts`, `drizzle/0004_*.sql`, `drizzle/0005_*.sql`, `src/services/*`, `tests/unit/domain-*.test.ts`, `tests/integration/workflow-*.test.ts`, atualização de `README.md` e `docs/DECISIONS.md`.

## 10. Testes planejados (resumo)
- **URLs:** tabela de pelo menos 60 casos (as 31 entradas medidas mais variações), propriedade (idempotência: normalizar o resultado dá o mesmo resultado), cruzamento com os `CHECK` do banco.
- **Slugs:** acentos, emojis, títulos vazios, só símbolos, reservados, limite de 80, colisão com slug vivo e histórico, 20 criações simultâneas do mesmo título (todas com slugs distintos).
- **Estados:** todos os pares de estados (aceitos e recusados) cruzados com o banco; terminais imutáveis; `community_id` só em `approved`; `resolved_at` coerente.
- **Concorrência:** duas aprovações do mesmo link; aprovação contra submissão duplicada de comunidade existente; denúncia resolvida duas vezes; duas verificações simultâneas; mudança de estado sem evento (recusada).
- **Escopo etário:** resolução de slug histórico de entidade que passou de geral para adulta (sem vazamento); aprovação com categoria de escopo diferente da classificação (recusada pelo banco).
- **Privacidade:** `purge_contacts` zera só os contatos de registros terminais e antigos; nunca toca registros abertos.
- **Estrutura:** triggers presentes e habilitados, funções com `search_path` fixo, migrations só aditivas.
- Todos os dados são sintéticos e fictícios, sem links reais.

## 11. Riscos
| Risco | Mitigação |
|---|---|
| Normalização aceitar algo que o Telegram trata de outro modo | Aceitar só formatos documentados; rejeitar o resto com erro tipado; revisar quando a documentação mudar |
| Divergência entre tabela de estados do código e do banco | Teste que cruza todos os pares |
| Verificação automática violar regras do Telegram ou ser bloqueada | Fora de escopo; decisão do proprietário |
| Texto livre de denúncia conter material ilegal ou dados pessoais | Limites, acesso restrito, retenção curta; parecer jurídico para o procedimento |
| Trigger de eventos obrigatórios complicar fluxos futuros | Isolado numa migration própria, com testes; reversível por nova migration |
| `reviewed_by`/`actor_id` nulos esquecidos na ativação | P2 vira condição de ativação; teste de arquitetura impede exposição |
| Vazamento entre escopos por redirecionamento | `resolveSlug` com regra explícita e teste de regressão |
| Concorrência em geração de slug esgotar tentativas | Limite de tentativas, erro tipado e teste com 20 inserções simultâneas |

## 12. Decisões que dependem do proprietário
1. Dividir a entrega 3 em 3a (domínio puro), 3b (banco) e 3c (serviços).
2. Aceitar somente links públicos `t.me/<username>` (e `telegram.me`, `telegram.dog`, `tg://resolve`) e **rejeitar** convites privados, links de mensagem e a forma `/s/` (que não está confirmada oficialmente).
3. Prazo de retenção de `contact` e `reporter_contact` (sugestão: 90 dias após a decisão) e rotina explícita, não agendada nesta entrega.
4. Verificação automática de links na rede: **fora** desta entrega; decidir mais tarde se e como (recomendação: só depois da etapa de segurança e com limites de taxa).
5. Slug automático a partir do título, com sufixo numérico em colisão e fallback `grupo-<username>`/`canal-<username>`, nunca regenerado.
6. Exigir, no banco, um evento de moderação para toda mudança de `status` de comunidade (recomendado).
7. Tabela de transições de `communities` imposta por trigger (seção 5.5), incluindo `rejected → pending` e `archived → pending`.
8. Usernames de até 4 caracteres (possíveis colecionáveis) rejeitados na v1.
9. Confirmar que nenhuma função de moderação é exposta antes da etapa 5 (P2) e que a lista de privilégios de `megagrupos_app` (P3) é só planejamento nesta entrega.

## 13. Pendências herdadas
Consolidar as referências jurídicas (Lei 15.211/2025, Decreto 12.880/2026, ANPD, regras do Telegram) e o procedimento para denúncias graves; reconfirmar a regra de username e os formatos de link diretamente com o Telegram antes de endurecer ou relaxar a validação; medir desempenho com 100 mil e 1 milhão de linhas na entrega de benchmark; atualizar o Node local (22.14.0); P1, P2 e P3 da seção 1.1.

## Fontes consultadas
[Telegram: links](https://core.telegram.org/api/links) (leitura parcial, ver 3.1) e as fontes de username já listadas na seção 13.6 de `docs/STAGE-2-DELIVERY-2-PLAN.md`.
