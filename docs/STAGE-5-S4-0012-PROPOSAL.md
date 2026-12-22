# S4, migration 0012: proposta técnica (revisão 4)

Status: **proposta documental, nada implementado.** Base: `main` em `25ad560` (0011 integrada pelo PR #26). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 3.6, 3.7, 3.8, 3.9 e 4), `docs/STAGE-5-S4-0011-PROPOSAL.md`, `docs/DATABASE.md` (seções 0009, 0010 e 0011) e as lições das auditorias dos PRs #24 a #26 (bloqueios explícitos em vez de confiar em chave estrangeira, decisão presa à transição real, privilégios por coluna sem fixture, concorrência testada nos dois sentidos).

**Revisão 4** incorpora os três ajustes finais da auditoria do PR #27 sobre a revisão 3 (D26 a D34 permanecem aprovadas; a arquitetura de preservação legal e a proteção da D33 foram aceitas em princípio): (1) a **sequência SQL transacional concreta** de `moderation_open_approval` para cada tipo de pedido, com locks implícitos de FK, `INSERT` e `UPDATE` no pedido e em `legal_review_records`, e a demonstração de ausência de inversão (seção 5.6); (2) a **ordem exata** entre `UPDATE` do pedido, mudança do recurso, `INSERT` do evento, consumo da autorização e trigger deferido, resolvendo a ambiguidade `open` × `completed` e mostrando que não há dependência circular nem janela de falsificação (seção 5.7); (3) os casos de concorrência com abertura simultânea, abertura × cancelamento e registro de ordem × abertura de `legal_hold.release`, com COMMIT, ROLLBACK e ausência de `40P01` (seção 8.6).

**Revisão 3** incorpora a auditoria do PR #27 sobre a revisão 2: D33 e D34 **aprovadas** (seção 2) e cinco correções obrigatórias: (1) protocolo transacional que fecha a corrida entre `legal_hold.release` e a criação de ordens de preservação, inclusive sobre a comunidade, **sem depender só de `SELECT … FOR SHARE` sobre linhas existentes** (seção 6.3); (2) cancelamento por A × conclusão por B, com ordem de locks, resultados permitidos e testes nos dois sentidos (seção 8.2); (3) uso único, imutabilidade e invalidação dos registros de revisão jurídica (seção 6.2 e 8.3); (4) a D33 não pode ser contornada nem por função futura que use `report.resolve.grave` (seção 5.4); (5) D26 a D34, os vínculos pedido/autorização/transição/evento e a cadeia v3 permanecem (seção 13). A revisão 2 (D26 a D32 decididas; vínculos, revisão jurídica, guard de `reports`, concorrência) continua válida onde esta revisão não a altera.

Esta proposta **não autoriza** implementação, merge, deploy, aplicação em banco persistente, criação de operadores ou credenciais reais, S5 ou Adultos (+18). A implementação só começa depois da aprovação do proprietário e da auditoria independente desta revisão.

## 1. Objetivo e escopo

A 0012 entrega as **decisões sensíveis que dependem de duas pessoas ou de revisão especial**, que a 0011 deixou de fora de propósito (D20, D24):

| Item | Permissão (catálogo S3) | Pessoas | Efeito |
|---|---|---|---|
| Confirmar classificação etária | `age.confirm` (`trust_safety`, `reauth_seconds = 600`) | **duas** | preenche `communities.age_rating_reviewed_at` de comunidade `general` (ação `confirm_age_rating`); destrava a publicação ponta a ponta (D24, D32) |
| Liberar retenção legal | `legal_hold.release` (`trust_safety`, 600 s) | **duas** | `reports.legal_hold: true → false` de denúncia **terminal**, com motivo de lista fechada, revisão jurídica externa comprovada e sem preservação vigente (ação `legal_hold_release`) |
| Resolver denúncia grave | `report.resolve.grave` (`trust_safety`, 600 s) | **uma** | `actioned` de qualquer motivo grave e `dismissed` de `illegal`; **nunca** libera a retenção |
| Arquivar denúncia grave sensível | `report.dismiss.grave` (**nova**, `trust_safety`, 600 s, `needs_two_people`) | **duas** | `dismissed` de denúncia `minors` ou `non_consensual_intimate` (ação `report_grave_dismiss_2p`); é o **único** caminho para esse caso (D29, D33) |

Mecanismo comum: o **pedido de aprovação de duas pessoas** da seção 3.6 da proposta da S4 (`moderation_approval_requests`), entregue aqui pela primeira vez. Permanecem `reserved`, sem função: `age.reclassify`, `recovery.approve` (nome reservado; a recuperação do administrador continua exclusiva do operador, S2) e as permissões de `moderator_adult`. **Nenhuma função aceita escopo adulto**, nenhuma altera `age_rating`, e `ADULT_SECTION_ENABLED` e `ADULT_INDEXING_ENABLED` seguem `false`. Fora de escopo: S5, rotas, Server Actions, cache, páginas públicas, URLs, SEO, o resolvedor de `actor_id` para pessoa (S7) e o procedimento de ordem legal em si (feito fora do aplicativo; aqui só o registro mínimo da seção 6).

## 2. Decisões

Ratificadas antes: D14 (segunda aprovação válida por até 24 h; `age.reclassify` sempre com duas pessoas quando existir) e D18 a D25 (0011).

**Decididas pelo proprietário na auditoria do PR #27:**

- **D26 — aprovada.** A cadeia fica na **v3**. Abertura e cancelamento de pedidos ficam em histórico auditável próprio (`moderation_approval_requests`, imutável salvo `status`, mais `auth_events`), preservando na cadeia as operações efetivas.
- **D27 — aprovada.** `age.confirm` com **duas pessoas independentes**, apenas `general`, sem reclassificação (comunidade não sintética, em `pending` ou `suspended`, `age_rating_reviewed_at` nulo; grava uma vez, nunca limpa nem repete).
- **D28 — aprovação condicionada.** `legal_hold.release` exige duas pessoas, denúncia terminal, motivo controlado e **evidência de revisão jurídica externa**, sem armazenar conteúdo sensível ou dados pessoais no evento; a seção 6 define a evidência e recusa a liberação com obrigação de preservação vigente ou revisão insuficiente.
- **D28.1 — aprovada.** Marco técnico da retenção do contato depois da liberação: `max(resolved_at, legal_hold_released_at)`. **O prazo de expurgo continua dependente de política jurídica expressamente aprovada; a migration não define prazo novo** (o parâmetro `older_than` segue sendo do chamador).
- **D29 — aprovada, com exigência.** `dismissed` de `minors` e `non_consensual_intimate` exige **segunda aprovação**; `actioned` continua com uma pessoa autorizada e sem liberar `legal_hold`; o catálogo de `report.resolve.grave` **não é alterado** para as demais decisões. A exigência é imposta por permissão, ação e gatilho próprios (seção 5.4), de modo que não possa ser contornada.
- **D30 — aprovada.** `age.reclassify`, `recovery.approve` e `moderator_adult` seguem `reserved`.
- **D31 — aprovada.** Permissões da 0012 habilitadas na migration, **sem operadores ou ativação real**.
- **D32 — aprovada.** Publicação ponta a ponta depois de `age.confirm`, **sem modificar as funções da 0011**.

**Decididas pelo proprietário na auditoria do PR #27 sobre a revisão 2:**

- **D33 — aprovada.** `report.dismiss.grave`: sensível, `needs_two_people`, reautenticação de 600 s, exclusiva de `trust_safety`; é o **único** caminho humano para `dismissed` de `minors` e `non_consensual_intimate`.
- **D34 — aprovada.** Tabelas `legal_review_records` e `legal_preservation_orders`: registro exclusivo do operador, documentos externos, referências opacas, resumo criptográfico e contraassinatura.

## 3. O que já existe (0004 a 0011) e o que a 0012 muda

| Elemento | Situação | O que a 0012 faz |
|---|---|---|
| `moderation_authorizations.second_actor_id` e CHECK `<> user_id` (0009) | existe; nenhuma função o preenche | preenchido pela autorização de conclusão; ganha `approval_request_id` (FK, `UNIQUE`) |
| `moderation_events.second_actor_id` e CHECK de autoria (0009) | existe; copiado pelo trigger z1 | novo CHECK: as três ações de duas pessoas exigem `second_actor_id` não nulo em evento `human` |
| `moderation_approval_requests` | **não existe** (só descrita na S4 3.6) | cria (seção 5) |
| `age_rating_reviewed_at` (0001) | CHECK `communities_published_has_reviewed_age_rating`; o definidor **não** tem `UPDATE` (D24) | `UPDATE` só dessa coluna, mais `communities_age_review_guard` e rastreador `age_confirmation_pending` |
| `reports_guard_update` (0005) | recusa `legal_hold true → false` em qualquer `UPDATE`; terminal imutável | exceção **estrita** (seção 7) |
| CHECK `reports_grave_reason_has_legal_hold` (0004) | motivo grave ⇒ `legal_hold` | substituído por constraints de consistência da liberação (seção 7) |
| `purge_reporter_contacts` (0005) | `NOT legal_hold` e `resolved_at` | relógio passa a `max(resolved_at, legal_hold_released_at)`; sem prazo novo (D28.1) |
| `report_change_pending`, `moderation_events_consume_authorization` (0011) | só `status` de denúncia | estendidos por `kind` (`status` / `legal_hold`) e pelas regras da seção 5 |
| `moderation_event_canonical_v3` e `moderation_chain_head` | `report_id` incluído | **sem alteração** (D26) |
| `moderation_action_permission` (0011) | mapeia ações da 0011 | mapeia as quatro ações novas (seção 10) |

## 4. Operações (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo, `EXECUTE` só `megagrupos_app_admin`, primeiro parâmetro o hash do token, nenhum parâmetro de identidade, papel ou escopo)

1. `moderation_open_approval(token, permission, target_id, reason_code, legal_review_ref)` → abre pedido para `age.confirm` (alvo: comunidade), `legal_hold.release` (alvo: denúncia; exige `legal_review_ref`) ou `report.dismiss.grave` (alvo: denúncia `minors`/`non_consensual_intimate` aberta ou em revisão); recusa qualquer outra combinação.
2. `moderation_get_approval(token, request_id)` e `moderation_list_approvals(token, after, limit)`: o que se pede, sobre qual recurso, quem abriu e até quando; **nunca** texto livre nem contato de denúncia.
3. `moderation_cancel_approval(token, request_id)`: só quem abriu (A).
4. `moderation_confirm_age_rating(token, request_id)`, `moderation_release_legal_hold(token, request_id)` e `moderation_dismiss_grave_report(token, request_id)`: conclusão por B (cada função só aceita pedido da sua permissão).
5. `moderation_list_grave_reports(token, after, limit)`, `moderation_get_grave_report(token, id)` e `moderation_resolve_grave_report(token, id, outcome, reason_code, note)` (uma pessoa; **recusa `MG027`** quando o resultado é `dismissed` de `minors` ou `non_consensual_intimate`).
6. `moderation_audit_events` recriada com `out_second_actor_id` (pseudônimo, como o ator).

Auxiliares internas sem `EXECUTE` para login. Recurso adulto é `not_found` para todos (D9), em dica e sob bloqueio. Operador (fora do aplicativo, login `migrator`, prova de operador como nas concessões de papel): `pnpm auth:operator legal-review-*` e `preservation-*` (seção 6), sem credencial real no repositório.

## 5. Vínculo obrigatório e duas pessoas

### 5.1 Pedido (`moderation_approval_requests`)

Colunas: `id`, `permission`, `target_kind` (`community`/`report`), `target_id`, `action`, `reason_code`, `payload_hash` (sha-256 canônico de permissão, alvo, ação, `from`/`to`, `reason_code`, e, quando houver, o resumo da revisão jurídica), `legal_review_id` (FK, nulo fora de `legal_hold.release`), `opened_by`, `opened_at` (`clock_timestamp()`), `expires_at` (CHECK `<= opened_at + 24 h`), `status` (`open` | `completed` | `cancelled` | `expired` | `invalidated`), `opened_session_id`, `opened_role_assignment_id`, `opened_reauth_at`, `completed_authorization_id` (FK, `UNIQUE`, nulo até concluir). Imutável salvo a transição de `status` (e `completed_authorization_id` junto com `completed`). Índice único parcial: **um pedido `open` por (permissão, alvo)** (`MG026`). Abertura exige `auth_authorize` positivo de A no instante da abertura e reautenticação de A dentro de 600 s; grava uma linha `auth_events` (`kind = 'approval_open'`, `detail` só com ids numéricos). Cancelamento: só A, `approval_cancel`.

### 5.2 Conclusão (B)

`auth_authorize` de B com **reautenticação própria dentro de 600 s contada nesta chamada**; pedido relido sob `FOR UPDATE`; B ≠ A por usuário, sessão **e** atribuição (`MG021`); A continua habilitado (usuário `active`, **a mesma** atribuição vigente e que ainda concede a permissão, lido com `FOR SHARE NOWAIT`; falha de habilitação `MG022`, bloqueio `55P03`); prazo e `payload_hash` reconferidos depois da última espera; estado do alvo relido sob bloqueio e **recalculado**: divergência de `payload_hash` ⇒ `MG023` (sem escrita). Efeito de eventos posteriores à abertura (tabela da S4 3.6): revogação, renovação substitutiva, expiração da atribuição ou desativação de A **invalidam**; logout, expiração ou revogação da **sessão** de A **não** têm efeito.

### 5.3 Os seis vínculos (todos conferidos no banco, nenhum só na função)

| # | Vínculo | Como é imposto |
|---|---|---|
| 1 | pedido ↔ autorização | `moderation_authorizations.approval_request_id` (FK, `UNIQUE`); a autorização só é aberta com `second_actor_id = A`, `user_id = B`, mesma permissão/alvo/ação/`payload_hash` do pedido, `valid_until = least(expires_at, fim da janela de B, abertura + 10 s)` |
| 2 | autorização ↔ recurso | alvo e escopo da autorização vêm do pedido e são relidos do recurso real (comunidade `general`; denúncia grave da comunidade `general`); recurso adulto ⇒ `not_found` |
| 3 | recurso ↔ decisão real | rastreadores só escritos por trigger: `age_confirmation_pending` (comunidade), `report_change_pending` com `kind = 'status'` ou `'legal_hold'`; um por transação e por tipo |
| 4 | decisão real ↔ evento | `moderation_events_consume_authorization` exige que `from`/`to`/`reason_code`/`report_id`/`community_id` do evento batam com o rastreador **e** com o pedido, e re-deriva do recurso real (por exemplo o motivo da denúncia) a combinação permitida |
| 5 | evento ↔ pedido | a autorização nasce com o pedido `open`; o evento é inserido com o pedido ainda `open`; **só depois** do evento o pedido passa a `completed` (guard do pedido exige o evento visível); `settle` deferido: autorização com `approval_request_id` sem pedido `completed` na transação, ou pedido `completed` sem **exatamente um** evento com `authorization_id = completed_authorization_id` e `second_actor_id = opened_by`, falha no COMMIT (seção 5.7) |
| 6 | evento ↔ cadeia | `z1` copia ator/papel/permissão/`second_actor_id`/`authorization_id`; `z2` recusa evento `human` sem autorização e refaz a conferência de `valid_until` depois da cabeça; `canonical_v3` já inclui `second_actor_id` e `authorization_id` |

CHECK novo em `moderation_events`: ação em (`confirm_age_rating`, `legal_hold_release`, `report_grave_dismiss_2p`) ⇒ `actor_kind <> 'human' OR second_actor_id IS NOT NULL`.

### 5.4 Segunda aprovação de `dismissed` grave sensível (D29, D33) — não contornável, nem por função futura

O requisito é imposto em cinco camadas independentes e, **o essencial**, **a partir da transição real da denúncia, não do nome da função, da ação ou da permissão que o chamador escolher**:
1. **Catálogo:** `report.dismiss.grave` é a única permissão mapeada à ação `report_grave_dismiss_2p` (`moderation_action_permission`); ela tem `needs_two_people`.
2. **Autorização:** `moderation_open_authorization` **recusa** (`42501`) qualquer permissão com `needs_two_people` sem `approval_request_id` válido; a regra vive na função de autorização, não nas funções de operação. Além disso recusa a combinação (denúncia-alvo com motivo `minors`/`non_consensual_intimate`, ação que leve a `dismissed`) quando a permissão pedida não é `report.dismiss.grave`: uma função futura que abra autorização com `report.resolve.grave` e qualquer ação de arquivamento é recusada **antes** de gravar.
3. **Função de uma pessoa:** `moderation_resolve_grave_report` recusa `MG027` quando o resultado é `dismissed` e o motivo é `minors` ou `non_consensual_intimate` (motivo lido sob bloqueio; o definidor não tem `UPDATE` em `reason`).
4. **Rastreador (decisivo contra função futura):** o trigger `reports_zz_track_decision` (executado pelo próprio `UPDATE` de `status` feito pelo definidor, portanto inevitável) grava na linha do rastreador, **derivado do registro real**, o indicador `requires_second_approval` (verdadeiro se `NEW.status = 'dismissed'` e `reason IN ('minors','non_consensual_intimate')`). Ao consumir autorização, `moderation_events_consume_authorization` aplica a regra a **todo evento humano de denúncia** cuja linha do rastreador tenha o indicador, **independentemente da ação, da permissão e da função de origem**: exige ação `report_grave_dismiss_2p`, permissão `report.dismiss.grave`, `second_actor_id` não nulo, `approval_request_id` de pedido ainda `open` e ligado à autorização (a passagem a `completed` na mesma transação é imposta depois pelo guard do pedido e pelo `settle`, seção 5.7) e `to_value = 'dismissed'`; senão `23514` (`reports_grave_dismiss_needs_second_approval`). Como o evento precisa bater com a transição do rastreador (`from`/`to`), uma função futura não escapa rotulando o evento como `actioned` ou usando `report_action`/`report_dismiss`/`report_grave_dismiss`: a transição real continua sendo `dismissed` e o evento não casa. `UPDATE` de `status` pelo definidor sem evento falha no COMMIT (`reports_change_has_event`).
5. **Constraints e guard:** CHECK em `moderation_events` (`report_grave_dismiss_2p` ⇒ `second_actor_id` não nulo em evento humano; `report_grave_dismiss` e `report_grave_action` ⇒ `to_value` coerente) e o guard de `legal_hold` (seção 7), que recusa qualquer mudança de `legal_hold`/`legal_hold_released_at` fora da liberação.

**Testes obrigatórios de contorno (funções de teste do dono, `SECURITY DEFINER`, sem concessão que mascare falha):** (a) abrir autorização `report.resolve.grave` + ação `report_grave_dismiss` sobre denúncia `minors`; (b) o mesmo com ação `report_dismiss` e com `report_action`; (c) ação `report_grave_dismiss_2p` com permissão `report.resolve.grave`; (d) ação e permissão corretas **sem** pedido (`approval_request_id` nulo) e com pedido de **outro** alvo, **outra** permissão ou já concluído; (e) `UPDATE` de `status` sem evento e evento de `actioned` com transição para `dismissed`; (f) `INSERT` forjado em `moderation_approval_requests`/`moderation_authorizations` com `completed`; (g) o caminho permitido de uma pessoa continua valendo para `illegal` (`report_grave_dismiss`) e para `actioned` de qualquer motivo grave. Todos falham no banco, com `verifyChain` limpo e nenhuma linha residual.

Motivos de lista fechada: `actioned` (`confirmed`, `referred`, `removed`); `dismissed` (`no_violation`, `duplicate`, `unverifiable`, `already_resolved`); nota opcional de até 500 caracteres só na resolução de uma pessoa (a conclusão de duas pessoas usa só `reason_code`).

### 5.5 Rollback, savepoints, replay e falsificação (testes obrigatórios por tipo de pedido)

- **Rollback total** depois de abrir, de concluir ou entre as duas coisas: nada sobra (pedido continua `open`, autorização inexistente, rastreador vazio, cabeça da cadeia intacta, recurso intacto).
- **Savepoint:** `ROLLBACK TO SAVEPOINT` depois da conclusão desfaz pedido, autorização, rastreador, evento e recurso **juntos**; uma segunda tentativa na mesma transação conclui normalmente e o COMMIT fica consistente; savepoint entre a decisão e o evento não deixa meia-decisão.
- **Replay:** concluir de novo (`MG020`), reutilizar `completed_authorization_id`, reutilizar autorização consumida, reutilizar o token de B depois de reautenticação vencida, reabrir pedido para o mesmo alvo já decidido (`MG025`/`MG024`), pedido de outro alvo ou de outra permissão apresentado a outra função.
- **Falsificação** com funções de teste do dono (como na 0010/0011), sem concessão que mascare falha: transição sem evento, evento sem transição, dois eventos, evento com `from`/`to`/motivo diferente, autorização de pedido de outro alvo, autorização sem pedido, `second_actor_id` igual a `actor_id`, `second_actor_id` de usuário sem a permissão, `UPDATE` direto de `status`/`legal_hold`/`age_rating_reviewed_at` por login de aplicação e pelo definidor fora das funções, `INSERT` forjado em `moderation_approval_requests`, `UPDATE` do pedido (exceto `status`), dismissal de `minors`/`non_consensual_intimate` por função de uma pessoa **e** por função de teste que usa a permissão de uma pessoa (camada 4).
- **Cadeia:** `verifyChain` limpo depois de cada cenário; eventos de duas pessoas v3 verificados com `second_actor_id` adulterado (falha).

### 5.6 Sequência SQL transacional concreta de `moderation_open_approval`

Convenções: toda função roda em `READ COMMITTED` (recusa `MG018` caso contrário), em **uma** transação do chamador, **sem bloco `EXCEPTION`** que engula erro (nenhum subtransação interna; `SAVEPOINT` do chamador é testado na seção 5.5); cada passo é um **comando próprio** (volátil, novo snapshot). "Implícito" = lock tomado pelo PostgreSQL por chave estrangeira (`FOR KEY SHARE` na linha referenciada) ou pelo índice único.

| Passo | Comando | Locks explícitos | Locks implícitos (FK, índice) |
|---|---|---|---|
| O1 | `auth_authorize_detail` (A, permissão do pedido) | `users(A)`, `sessions(A)`, `role_assignments(A)` `FOR SHARE` | — |
| O2 | `SELECT … FROM moderation_approval_requests WHERE permission = $p AND target_kind = $k AND target_id = $t AND status = 'open' ORDER BY id FOR UPDATE` (materializa vencidos/inutilizáveis; se restar um **utilizável**, `MG026`) | pedidos abertos do mesmo alvo, em ordem de id | — |
| O3 | leitura do alvo (**varia por tipo**, abaixo) | denúncia `FOR SHARE`; comunidade `FOR SHARE` | — |
| O4 | **só `legal_hold.release`:** `SELECT … FROM legal_review_records WHERE ref = $ref AND report_id = $t FOR UPDATE`, depois (comandos novos) registros `preserve_required` posteriores e ordens de preservação vigentes (`MG028`/`MG029`, informativo; o autoritativo é a conclusão, 6.3) | registro de revisão `FOR UPDATE` | — |
| O5 | `INSERT INTO moderation_approval_requests (…, opened_by, opened_session_id, opened_role_assignment_id, legal_review_id, …) RETURNING id` | — | `FOR KEY SHARE` em `users(A)`, `sessions(A)`, `role_assignments(A)` (já em `FOR SHARE` por O1) e no registro (já `FOR UPDATE` por O4); **índice único parcial** `(permission, target_kind, target_id) WHERE status = 'open'`: se outra transação **não confirmada** inseriu a mesma chave, **espera o fim dela** (então `23505` ⇒ `MG026`, ou segue se ela desfez) |
| O6 | **só `legal_hold.release`:** `UPDATE legal_review_records SET bound_request_id = $id WHERE id = $rid` (guard: `NULL → id`, uma vez) | linha já `FOR UPDATE` (O4) | `FOR KEY SHARE` no pedido recém-inserido (própria transação) |
| O7 | `INSERT INTO auth_events (kind = 'approval_open', user_id, session_id, detail)` | — | `FOR KEY SHARE` em `users(A)`, `sessions(A)` (compatível) |
| COMMIT | triggers deferidos: `moderation_approval_requests_settle` (pedido novo: `open`, sem autorização, `expires_at` ≤ 24 h) e guard do registro | — | — |

**O3 por tipo de pedido:**
- `age.confirm` (alvo comunidade): comunidade `FOR SHARE` (existe, `general`, não sintética, `pending`/`suspended`, `age_rating_reviewed_at` nulo; senão `MG025`/`MG024`); **não** toma denúncia nem registro de revisão. `reason_code` nulo.
- `legal_hold.release` (alvo denúncia): denúncia `FOR SHARE` (terminal, `legal_hold`, `legal_hold_released_at` nulo, comunidade `general`; senão `MG025`) e **em seguida** comunidade `FOR SHARE` (comando próprio; é a âncora de 6.3). Depois O4 e O6. `reason_code` da lista de liberação.
- `report.dismiss.grave` (alvo denúncia): denúncia `FOR SHARE` (motivo `minors`/`non_consensual_intimate`, `open`/`reviewing`; senão `MG025`) e comunidade `FOR SHARE`. Sem O4 e O6. `reason_code` da lista de `dismissed`.

**Ordem e ausência de inversão (abertura).** Classes de lock, em ordem global: **C1** `users/sessions/role_assignments` (autorização) → **C2** `moderation_approval_requests` → **C3** `users(A)/role_assignments(A)` (`NOWAIT`) → **C4** `reports` → **C5** `communities` → **C6** `legal_review_records`/`legal_preservation_orders` → **C7** autorizações, rastreadores, cabeça da cadeia. Toda transação das 0010 a 0012 adquire locks em ordem **não decrescente** de classe (exceções explicadas abaixo); uma ordem global sem exceções não admite ciclo de espera. A abertura percorre C1 (O1) → C2 (O2) → C4 → C5 (O3) → C6 (O4) e, só depois, **insere** o pedido (O5). O `INSERT` do pedido é uma "aquisição de C2 fora de ordem", mas é **inofensiva** pelo seguinte: (i) a linha é nova e invisível, nenhuma outra transação pode estar esperando por ela; (ii) a única espera possível é a do índice único, contra outro inseridor do **mesmo** alvo, que já passou por O1 a O4 e, após inserir, só executa O6, O7 e COMMIT: **nenhum desses passos espera algo que o primeiro inseridor segure** (O6 usa a linha do registro dele, já `FOR UPDATE`; O7 e as FKs são `KEY SHARE` compatíveis com `FOR SHARE`); logo o segundo apenas espera o COMMIT/ROLLBACK do primeiro. Com registros diferentes para a mesma denúncia, os dois seguram registros distintos e o mesmo `FOR SHARE` em denúncia/comunidade: sem conflito.

**Inversões descartadas, uma a uma:**
1. **Abertura × conclusão** (mesmo alvo). B segura o pedido `R` `FOR UPDATE` (C2) e espera por denúncia/comunidade (C4/C5). A abertura tenta `R` em O2 **antes** de qualquer lock de C4/C5, portanto espera em C2 sem segurar nada que B queira. Se a abertura pegasse C4 antes de C2, haveria ciclo; por isso O2 precede O3.
2. **Abertura × cancelamento.** Cancelamento: C1 → `R FOR UPDATE NOWAIT` → `UPDATE` → `auth_events`; nunca espera (`NOWAIT`) e só segura C1 compartilhado, compatível com `FOR SHARE`/`KEY SHARE` da abertura. Quem pegou `R` primeiro vence; o outro recebe `55P03` (cancelamento) ou espera sem ciclo (abertura, que é bloqueante em O2).
3. **Abertura × abertura.** Seção acima (índice único) e, quando as duas tentam o **mesmo registro** em O4, a segunda espera no `FOR UPDATE` do registro (C6) segurando só locks compartilhados; ao confirmar a primeira, a segunda vê `bound_request_id` preenchido (`MG026`).
4. **Abertura × registro de ordem/revisão do operador.** O operador percorre `reports FOR SHARE` (C4) → `communities FOR UPDATE` (C5) → insere (C6, linha nova). A abertura segura C4/C5 em `FOR SHARE`: o operador **espera** a comunidade (não segura C6 que a abertura queira, pois só insere linha nova depois de obter C5). Nenhum dos dois espera algo do outro.
5. **Abertura × resolução grave / `age.confirm` / publicação (0011) / suspensão.** Todas percorrem C4 → C5 na mesma ordem e nenhuma pede C2. O `FOR SHARE` da abertura é compatível com `FOR SHARE` (outras aberturas, liberações, resolução grave) e **conflita** com `FOR NO KEY UPDATE` e `FOR UPDATE` (suspender, arquivar, verificar, `age.confirm`, publicar, restaurar, registro do operador): nesse caso a abertura **espera** em C5 sem segurar nada que eles queiram, ou eles esperam por ela, também sem ciclo.

### 5.7 Ordem exata da conclusão: pedido, recurso, evento, autorização e trigger deferido

**A ambiguidade resolvida.** Há uma volta aparente: a autorização referencia o pedido (`approval_request_id`), o pedido referencia a autorização (`completed_authorization_id`) e o evento referencia a autorização. A regra é: **o pedido permanece `open` durante todo o consumo da autorização e só passa a `completed` depois do evento**; a passagem a `completed` é a **última escrita** e **exige** que o evento já exista. Assim nenhuma verificação depende de um estado que só existirá depois dela.

| Passo | Operação (B) | O que o banco confere naquele instante | Estado do pedido | Dependência |
|---|---|---|---|---|
| C1 | `auth_authorize_detail` (B) | sessão, atribuição, reautenticação 600 s | `open` | — |
| C2 | `SELECT … FROM moderation_approval_requests WHERE id = $r FOR UPDATE` | estado efetivo (`open`, prazo, `MG020`) | `open` | — |
| C3 | A `FOR SHARE NOWAIT` (`users`, `role_assignments`) | A habilitado (`MG022`/`55P03`) | `open` | — |
| C4 | alvo: denúncia `FOR UPDATE`, comunidade (modo da seção 11), registros (leitura), recálculo do `payload_hash` | `MG023`/`MG028`/`MG029` | `open` | — |
| C5 | `INSERT INTO moderation_authorizations (user_id = B, second_actor_id = A, approval_request_id = R, permission, target, action, payload_hash, valid_until)` | **trigger BEFORE INSERT da autorização**: pedido existe, está `open`, mesma permissão/alvo/ação/`payload_hash`, `user_id <> opened_by`, `second_actor_id = opened_by`; FK `approval_request_id` (`KEY SHARE`, já `FOR UPDATE` por C2) | `open` | autorização → pedido |
| C6 | `UPDATE` do recurso (`communities.age_rating_reviewed_at`; `reports.legal_hold`/`legal_hold_released_at`; `reports.status`) | **guard BEFORE UPDATE do recurso**: existe autorização **não consumida** desta transação, da permissão/alvo/ação certas, com `second_actor_id` e `approval_request_id` de pedido **`open`**; trigger `zz` grava o **rastreador** (com `requires_second_approval` derivado do registro real, 5.4) | `open` | recurso → autorização |
| C7 | `INSERT INTO moderation_events (…)` | BEFORE INSERT em ordem alfabética: `consume_change`/`consume_authorization` (casa evento × rastreador × autorização × pedido **`open`**; marca autorização `consumed` e rastreador `matched`), depois `z1_authorization` (copia ator/`second_actor_id`/`authorization_id`), depois `z2_chain` (confere `valid_until` de novo, cabeça) | `open` | evento → autorização, rastreador |
| C8 | (liberação) `UPDATE legal_review_records SET used_authorization_id = $a` | guard do registro: autorização consumida, `approval_request_id` = `bound_request_id`, `NULL → id` uma vez | `open` | registro → autorização |
| C9 | `UPDATE moderation_approval_requests SET status = 'completed', completed_authorization_id = $a, completed_at = clock_timestamp() WHERE id = $r` | **guard BEFORE UPDATE do pedido**: `open → completed` só se `current_user = megagrupos_definer`, a autorização existe, está `consumed`, `approval_request_id = OLD.id`, `user_id <> OLD.opened_by`, `second_actor_id = OLD.opened_by`, é desta transação e **existe evento visível** com `authorization_id = $a`; nenhuma outra coluna muda | `open → completed` | pedido → evento |
| COMMIT | triggers deferidos (todos `SECURITY DEFINER`, independentes entre si) | (a) `moderation_authorizations_settle` (0009): nenhuma autorização da transação sem consumo; (b) `moderation_approval_requests_settle`: toda autorização da transação com `approval_request_id` tem o pedido `completed` com `completed_authorization_id` igual a ela, e todo pedido `completed` na transação tem **exatamente um** evento com `authorization_id = completed_authorization_id` e `second_actor_id = opened_by`; (c) `*_change_pending` settle: todo rastreador `matched`; (d) `communities_age_review_guard`/`reports_legal_hold_release_final` (6.3) | `completed` | — |

**Por que não há dependência circular.** As dependências apontam sempre para trás no tempo: autorização → pedido (já existente), recurso → autorização, evento → autorização + rastreador, registro → autorização consumida, pedido `completed` → evento. Nenhum passo exige algo que só um passo posterior produz. A volta "pedido ↔ autorização" é quebrada porque a FK da autorização aponta para um pedido que **já existe** (criado na abertura) e a FK do pedido para a autorização é preenchida **depois** dela existir; nenhuma FK precisa ser `DEFERRABLE`. Os triggers deferidos só **leem** o estado final da própria transação.

**Janelas de falsificação analisadas (todas fechadas):**
1. *Autorização com pedido não `open`* (cancelado, concluído, vencido): recusada em C5 pelo trigger da autorização.
2. *Evento sem autorização ligada a pedido* (ou autorização de pedido de outra permissão/alvo): recusado em C7 (casa autorização × pedido) e pela CHECK `second_actor_id` das três ações.
3. *Pedido `completed` sem evento* (função que pula C7): o guard do pedido (C9) exige o evento visível; sem ele `23514`.
4. *Evento e autorização sem pedido `completed`* (função que para depois de C7): `moderation_approval_requests_settle` (b) falha no COMMIT.
5. *Repetição* (segunda conclusão, mesma autorização, mesmo pedido): pedido `completed` ⇒ C2/C5 recusam (`MG020`); `authorization_id` e `completed_authorization_id` únicos.
6. *Duas autorizações para o mesmo pedido na transação*: a segunda é recusada em C5 (`UNIQUE (approval_request_id)`).
7. *Savepoint ou rollback parcial*: tudo C5 a C9 é desfeito junto (linhas da mesma subtransação); se o chamador envolver a chamada num `SAVEPOINT`, `ROLLBACK TO` desfaz autorização, recurso, rastreador, evento, registro e pedido; uma nova tentativa na mesma transação conclui normalmente e os settles veem só o estado final. As funções não têm bloco `EXCEPTION`, portanto não existe meia-escrita escondida.
8. *Leitura por outra transação durante C5–C9*: invisível (não confirmada) e o pedido segue travado; o estado confirmado é sempre o do COMMIT consistente.
9. *Escrita direta (login de aplicação, definidor fora das funções, superusuário)*: sem `UPDATE`/`INSERT` concedido, ou guard/trigger presente (limite único: `session_replication_role = replica`).

## 6. Revisão jurídica externa e preservação (D28, D34)

**Princípio:** a revisão jurídica acontece **fora** do aplicativo; o banco guarda só prova mínima, não sensível, de que ela existe, é suficiente e está vigente. Nenhum nome, número de processo, conteúdo, e-mail ou texto livre entra em tabela ou evento.

### 6.1 Tabelas (escritas só por operador: login `migrator` com prova de operador, como nas concessões de papel de risco)

**`legal_review_records`**: `id`, `ref` (opaca, `LR-` + 20 caracteres de alfabeto fixo, sem significado), `report_id` (FK `RESTRICT`), `outcome` (`release_approved` | `preserve_required`), `document_digest` (sha-256 do documento externo, 32 bytes), `custody_slot` (código de lista fechada do local de custódia), `registered_at`, `valid_until` (CHECK `<= registered_at + 30 dias`), `registered_by_operator`, `countersigned_by_operator` (CHECK `<>`), `bound_request_id` (FK, `UNIQUE`, nulo até a abertura do pedido) e `used_authorization_id` (FK, `UNIQUE`, nulo até a conclusão).

**`legal_preservation_orders`**: `id`, `ref` opaca, `scope` (`report` | `community`), `target_id`, `document_digest`, `custody_slot`, `registered_at`, `registered_by_operator`, `countersigned_by_operator`, `lifted_at` (nulo enquanto vigente), `lifted_review_id` (FK; só se levanta com registro `release_approved` e contraassinatura). **Não existe `DELETE`**; uma ordem levantada continua no histórico.

O documento **nunca** entra no banco, no repositório nem em log. **Custódia (condição de ativação):** o original fica sob custódia jurídica real (advogado ou cofre do operador), acesso por duas pessoas e registro externo; o operador calcula o resumo, registra a referência opaca e o código do local; só a referência circula entre operador, `trust_safety` e o pedido. Perda do original exige nova revisão (novo registro). Os responsáveis reais e o fluxo escrito são pré-requisito de ativação, sem os quais a função fica inerte.

### 6.2 Uso único, imutabilidade e invalidação dos registros de revisão (D34)

- **Imutabilidade.** Trigger `legal_review_records_guard` (`BEFORE UPDATE OR DELETE`, mais `BEFORE TRUNCATE`), válido para **todos os papéis, inclusive superusuário** (limite: `session_replication_role = replica`): `DELETE` e `TRUNCATE` recusados; `UPDATE` só de `bound_request_id` (`NULL → id`, **uma vez**) e de `used_authorization_id` (`NULL → id`, **uma vez**, e só se `bound_request_id` já for o pedido dono da autorização); nenhuma outra coluna muda; nenhum valor é limpo nem trocado. As mesmas travas valem para `legal_preservation_orders` (só `lifted_at`/`lifted_review_id`, `NULL → valor`, uma vez).
- **Ligação na abertura.** `moderation_open_approval` de `legal_hold.release` **liga** o registro ao pedido (`bound_request_id := request.id`, `UNIQUE`) sob `FOR UPDATE` do registro; o pedido guarda `legal_review_id` (imutável) e o resumo do registro entra no `payload_hash`. Um registro **não pode** ser usado por outro pedido, nem substituído no pedido depois da abertura (trocar de registro exige novo pedido e novo registro).
- **Queima.** Pedido cancelado, vencido ou invalidado **não devolve** o registro: continua ligado e inutilizável (decisão conservadora; custo operacional: novo registro jurídico). A conclusão grava `used_authorization_id` na mesma transação da autorização, do evento e do rastreador; transação revertida desfaz tudo (inclusive a ligação feita na mesma transação).
- **Invalidação (estado efetivo derivado, avaliado em toda tentativa de conclusão e em toda abertura posterior).** O pedido de `legal_hold.release` é **inutilizável** (`MG028`/`MG029`, sem escrita) se, no instante da conclusão e sob os bloqueios da seção 6.3: (i) o registro venceu (`valid_until <= clock_timestamp()`); (ii) existe registro `preserve_required` **posterior** (`id` maior) para a mesma denúncia; (iii) existe ordem de preservação **vigente** aplicável (denúncia ou comunidade), inclusive registrada **depois** da abertura; (iv) falta contraassinatura ou `document_digest`; (v) o registro deixou de ser o ligado ao pedido. A materialização de `invalidated` segue a regra da seção 8.4.

### 6.3 Protocolo transacional: liberação × novas ordens de preservação (inclusive da comunidade)

**Problema.** Ler `legal_preservation_orders` com `FOR SHARE` só trava linhas **que já existem**: uma ordem inserida depois da leitura e confirmada antes do COMMIT da liberação não seria vista nem bloquearia nada. Por isso a exclusão mútua é feita sobre um **objeto que sempre existe**: a **linha da comunidade** da denúncia (âncora de preservação).

**Lado do operador (registro, levantamento e registro de `preserve_required`).** Triggers `BEFORE INSERT OR UPDATE` em `legal_preservation_orders` e `BEFORE INSERT` em `legal_review_records` (portanto valem para qualquer caminho de escrita, inclusive `INSERT` direto de superusuário, não só para o script do operador): resolvem a comunidade do alvo (`scope = community`: o próprio id; `scope = report` e registros de revisão: a comunidade da denúncia, lida sob `FOR SHARE` da denúncia) e tomam `SELECT 1 FROM communities WHERE id = … FOR UPDATE` **como comando próprio**, antes de gravar. O lock é mantido até o COMMIT da transação do operador. Ordem de locks do operador: denúncia (`FOR SHARE`, só quando o alvo é denúncia) → comunidade `FOR UPDATE` → inserção (mesma ordem global `reports → communities`).

**Lado da liberação (`moderation_open_approval`, informativo; `moderation_release_legal_hold`, **autoritativo**).** Ordem: autorização de B → pedido `FOR UPDATE` → A `NOWAIT` → denúncia `FOR UPDATE` (comando próprio) → **comunidade `FOR SHARE` (comando próprio)** → **em comandos novos** (cada comando VOLÁTIL toma novo snapshot em `READ COMMITTED`): registros de revisão e ordens de preservação aplicáveis (`MG028`/`MG029`) → `UPDATE` de `reports` → autorização, evento, cabeça. `FOR SHARE` na comunidade conflita com o `FOR UPDATE` do operador e é compatível com outras liberações e com o `FOR KEY SHARE` da entrada pública de denúncias. A função exige `READ COMMITTED` (`MG018`).

**Propriedade garantida.** Seja *L* o instante em que a liberação obtém o lock da comunidade. (a) Registro do operador com lock já tomado antes de *L*: a liberação **espera**; ao liberar, ou a transação do operador foi confirmada (a ordem é visível ao comando seguinte ⇒ `MG029`) ou foi desfeita (liberação prossegue). (b) Registro do operador que tenta o lock depois de *L*: **espera** até o COMMIT da liberação e é serializado depois dela (a ordem vale daí em diante; a liberação anterior não é desfeita e outras denúncias da comunidade seguem retidas). Logo, **nenhuma ordem pode ser confirmada entre a leitura e o COMMIT da liberação**: toda ordem confirmada antes do COMMIT da liberação já era visível na leitura.

**Segunda linha (não substitui o protocolo).** Trigger de restrição `reports_legal_hold_release_final` (`DEFERRABLE INITIALLY DEFERRED`, `SECURITY DEFINER`, `AFTER UPDATE OF legal_hold`, `WHEN` `OLD.legal_hold AND NOT NEW.legal_hold`): no COMMIT relê, em comando novo, ordens vigentes e `preserve_required` posteriores e recusa (`23514`, `reports_release_preservation_final`). Cobre o caso de função futura que pule o protocolo, mas **não** é a garantia principal (um registro confirmado exatamente entre a releitura e o fim do COMMIT só é impedido pelos locks).

**Testes (conexões reais, `waitUntilBlocked`, nos dois sentidos, commit e rollback de cada lado):** operador registra ordem de `scope = community` e de `scope = report` com a liberação em voo e vice-versa; `INSERT` direto de superusuário na tabela (o trigger toma o lock); registro de `preserve_required` em voo; liberação de **outra** denúncia da mesma comunidade em voo (liberações não se bloqueiam entre si); liberação × publicação/restauração da 0011 (`FOR UPDATE` espera o `FOR SHARE`); 200 rodadas de estresse misturando liberação, registro, levantamento e rollback, com invariante verificado **na mesma conexão/transação**: `legal_hold = false` ⇒ nenhuma ordem vigente confirmada antes do commit da liberação; apenas erros {`null`, `MG020`, `MG022`, `MG023`, `MG028`, `MG029`, `55P03`}, nenhum `40P01`; função de teste que **pula o protocolo** é barrada pela segunda linha.

Motivos de liberação (lista fechada, sem texto livre): `legal_review_completed`, `order_expired`, `misclassified`, `retention_period_ended`.

## 7. Alterações estritas em `reports`

- **Coluna** `legal_hold_released_at timestamptz` (nula; não concedida a nenhum login; só o guard a preenche).
- **Constraints** (substituem `reports_grave_reason_has_legal_hold`): (a) `reports_legal_hold_release_consistent`: `legal_hold_released_at IS NULL OR NOT legal_hold`; (b) `reports_grave_reason_has_hold_or_release`: `reason NOT IN ('illegal','minors','non_consensual_intimate') OR legal_hold OR legal_hold_released_at IS NOT NULL`; (c) `reports_release_only_terminal`: `legal_hold_released_at IS NULL OR status IN ('actioned','dismissed')`. Uma liberação nunca deixa grave sem retenção **nem** sem marca; denúncia nunca nasce liberada (`reports_born_open` e `reports_assign_legal_hold` inalterados).
- **`reports_guard_update`**, ramo terminal. A comparação `to_jsonb(NEW) - ... IS DISTINCT FROM to_jsonb(OLD) - ...` continua; o conjunto excluído da comparação **não** ganha `legal_hold` nem `legal_hold_released_at` por padrão. Em vez disso, um bloco novo roda **antes**, e só ele pode permitir a mudança: se `OLD.legal_hold AND NOT NEW.legal_hold`, exige simultaneamente (i) `OLD.status IN ('actioned','dismissed')`; (ii) `current_user = 'megagrupos_definer'`; (iii) `OLD.legal_hold_released_at IS NULL` e o guard **sobrescreve** `NEW.legal_hold_released_at := clock_timestamp()` (valor do chamador ignorado); (iv) existe, na transação, autorização **não consumida** da permissão `legal_hold.release`, alvo esta denúncia, ação `legal_hold_release`, com `second_actor_id` e `approval_request_id` válidos; (v) **nenhuma outra coluna muda** (comparação de `to_jsonb` sem `legal_hold`, `legal_hold_released_at` e `updated_at`, incluindo `reporter_contact`); caso contrário `23514` (`reports_legal_hold_release_blocked`, inalterada para todos os demais caminhos). Qualquer mudança de `legal_hold_released_at` sem a mudança de `legal_hold`, `false → true` (nova retenção só por ordem de preservação, nunca reativando a denúncia) e `UPDATE` de `reason` em denúncia grave **continuam recusados**. A imutabilidade da denúncia terminal e a regra do contato (`reports_legal_hold_keeps_contact`, `reports_terminal_immutable`) ficam como estão.
- **Superusuário e `migrator`** continuam sujeitos ao guard (hoje já são); a única forma de contorná-lo é `session_replication_role = replica`, limite herdado e documentado.
- **Privilégios:** definidor ganha `UPDATE (legal_hold, legal_hold_released_at)` e `UPDATE (status, resolved_at, resolution_note, reviewed_by)` já existente; **nada** em `reporter_contact`, `reason`, `details`, `community_id`. `SELECT` do definidor ganha `legal_hold_released_at`.
- **Rastreador `legal_hold`** (`report_change_pending.kind = 'legal_hold'`): o trigger `reports_zz_track_decision` registra a mudança só quando `current_user = megagrupos_definer`; o evento `legal_hold_release` a consome; mudança sem evento falha no COMMIT (`reports_change_has_event`).
- **Retenção do contato (D28.1):** `purge_reporter_contacts(older_than)` troca `resolved_at` por `greatest(resolved_at, legal_hold_released_at)` (e passa a aceitar `NOT legal_hold` com marca de liberação); **a migration não define prazo** e nenhuma rotina agendada é criada.

## 8. Invalidação e concorrência (A, B, revogação, desativação, cancelamento)

### 8.1 Ordem de bloqueios da conclusão e da abertura

**Conclusão (B):** `users(B) → sessions(B) → role_assignments(B)` (dentro de `auth_authorize_detail`) `→ moderation_approval_requests FOR UPDATE` (bloqueante) `→ users(A) FOR SHARE NOWAIT → role_assignments(A) FOR SHARE NOWAIT → alvo: denúncia FOR UPDATE → comunidade (FOR SHARE na liberação; FOR NO KEY UPDATE em `age.confirm`; FOR SHARE na resolução grave, como na 0011) → legal_review_records / legal_preservation_orders (leitura em comandos novos; `FOR UPDATE` do registro só para gravar o uso) → moderation_authorizations → *_change_pending → moderation_chain_head`.

**Abertura (A):** exatamente os passos O1 a O7 da seção 5.6 (autorização de A → pedidos `open` do mesmo alvo `FOR UPDATE` → denúncia e comunidade `FOR SHARE` → registro de revisão `FOR UPDATE` → `INSERT` do pedido → `UPDATE` do registro → `auth_events`). **O pedido sempre vem antes do alvo**, em abertura, conclusão e cancelamento: quem segura o pedido nunca espera por quem segura o alvo e quer o pedido.

**Cancelamento (A):** autorização de A `→ pedido FOR UPDATE NOWAIT` (recusa fechada, `55P03`, em vez de esperar) `→ UPDATE de status → auth_events`.

### 8.2 Cancelamento por A × conclusão por B (nos dois sentidos)

| Situação | Resultado permitido | Motivo |
|---|---|---|
| B em voo (pedido travado, não confirmado) e A cancela | cancelamento `55P03` **imediato** (`NOWAIT`); depois do COMMIT de B, novo cancelamento ⇒ `MG020`; se B desfaz, o cancelamento passa | `NOWAIT`; sem espera, sem ciclo |
| A cancela (em voo, não confirmado) e B chega | B **espera** no `FOR UPDATE` do pedido; cancelamento confirmado ⇒ B `MG020` (e não grava nada); cancelamento desfeito ⇒ B conclui | B é bloqueante só aqui; o titular do lock (A) não espera nada de B |
| Cancelamento confirmado antes da chamada de B | B `MG020` | estado lido sob `FOR UPDATE` |
| Conclusão confirmada antes da chamada de A | cancelamento `MG020` | idem |
| Dois cancelamentos simultâneos (A em duas sessões) | um cancela; o outro `55P03` ou `MG020` | `NOWAIT` |
| A cancela × operador revoga A | independentes; cancelamento já iniciado é válido (ato de A, autorizado no instante) | cancelamento não depende da habilitação posterior de A |

**Por que não há deadlock.** B segura, nesta ordem, linhas de B, o pedido e (sem esperar) as de A em `FOR SHARE`; o cancelamento de A segura as linhas de A em `FOR SHARE` (compatíveis com o `FOR SHARE NOWAIT` de B) e só tenta o pedido, com `NOWAIT`, sem nunca esperar. Nenhum participante espera por um lock mantido por alguém que espera por ele; o único bloqueio longo (B no pedido) é contra um titular que não espera mais nada. O operador de revogação toma `users` e depois `role_assignments` da própria pessoa e nunca o pedido.

### 8.3 Tabela de cenários de invalidação (continua válida a da revisão 2, acrescida)

| Cenário | Resultado exigido | Por quê |
|---|---|---|
| Revogação/desativação de A **antes** da leitura de B | `MG022`, sem escrita | A relido sob `FOR SHARE NOWAIT` |
| Revogação/desativação de A **em andamento** (lock de escrita não confirmado) | `55P03` (nunca espera) | `NOWAIT`: sem ciclo |
| Conclusão de B **em andamento** quando o operador revoga A | a revogação **espera** o COMMIT de B; a decisão vale | `FOR SHARE` de B bloqueia o `UPDATE` do revogador; A estava habilitado na decisão |
| Dois B concluindo o mesmo pedido | um conclui; o outro `MG020` | `FOR UPDATE` do pedido |
| Segunda abertura para o mesmo alvo × conclusão | `MG026` ou `MG020`; nunca dois eventos | índice único parcial e pedido antes do alvo |
| Renovação substitutiva da atribuição de A | pedido **invalidado** | a atribuição de abertura já não é a vigente |
| Logout/expiração/revogação da **sessão** de A | **sem efeito** | ato histórico |
| Prazo de 24 h ou janela de B vence durante espera | `42501`/`MG020`, sem escrita | `clock_timestamp()` reconferido depois do último lock e depois da cabeça (z2) |
| **Registro de revisão vence** entre abertura e conclusão | `MG028`, sem escrita; pedido inutilizável | seção 6.2 (i) |
| **Ordem de preservação confirmada depois da abertura** (denúncia ou comunidade) | `MG029`, sem escrita; pedido inutilizável | seção 6.2 (iii) e protocolo 6.3 |
| **Novo registro `preserve_required`** depois da abertura | `MG028`, sem escrita | seção 6.2 (ii) |
| Alteração estrutural de `age_rating_reviewed_at`, `legal_hold` ou `status` durante a conclusão | serializada pelos bloqueios; no pior caso barrada no COMMIT | **o gatilho deferido não substitui os bloqueios** |

### 8.4 Estado efetivo derivado

Falha reverte inclusive um `invalidated` gravado na mesma chamada; por isso `status` guarda só o que foi gravado com sucesso e o estado **efetivo** é derivado (pedido `open` com prazo vencido, A inabilitado, registro vencido ou ordem de preservação aplicável é inutilizável). A materialização (`expired`/`invalidated`) ocorre em `moderation_open_approval` do mesmo alvo (pedidos em ordem de id, antes do alvo) e em rotina manual do operador, sem agendador novo.

### 8.5 Testes de concorrência e estresse (nos dois sentidos, `waitUntilBlocked`, conexões reais)

Cada linha das tabelas 8.2 e 8.3, **cada uma com commit e com rollback do lado em voo**, inclusive NOWAIT (A e B em voo e operador revogando); 200 rodadas misturando conclusão, cancelamento, revogação, desativação, reabertura, registro de revisão e de ordem, com invariantes contados **na mesma conexão/transação** da decisão: erros apenas em {`null`, `MG020`, `MG021`, `MG022`, `MG023`, `MG026`, `MG028`, `MG029`, `42501`, `55P03`}; nenhum `40P01`; pedido `completed` ⇔ um evento com `second_actor_id = opened_by`; nenhuma autorização sem evento; nenhum registro com `used_authorization_id` sem evento; `verifyChain` limpo. Mais: `age.confirm` × publicação nos dois sentidos (confirmar antes ⇒ publica; publicar antes ⇒ `MG014`); resolução grave × publicação/restauração (`MG017`, D20); liberação × expurgo do contato (o expurgo nunca vê `legal_hold = false` sem `legal_hold_released_at`).

### 8.6 Casos adicionais de concorrência (cada um com COMMIT **e** ROLLBACK do lado em voo; conexões reais, `waitUntilBlocked`; verificação de ausência de `40P01`)

| # | Caso | Resultado permitido |
|---|---|---|
| 1 | **Duas aberturas simultâneas** do mesmo alvo e permissão (A e A′, ou A em duas sessões), a primeira em voo | a segunda **espera** (O2 ou índice único de O5); primeira confirma ⇒ segunda `MG026`; primeira desfaz ⇒ segunda abre; nunca dois pedidos `open` |
| 2 | Duas aberturas de `legal_hold.release` com o **mesmo** registro | a segunda espera no `FOR UPDATE` do registro (O4); primeira confirma ⇒ `MG026`/`MG028` (registro ligado); primeira desfaz ⇒ segunda abre |
| 3 | Duas aberturas de `legal_hold.release` para a **mesma denúncia** com registros diferentes | uma abre; a outra `MG026` (índice único); registros do perdedor continuam livres |
| 4 | **Abertura × cancelamento** do pedido vigente (A cancela `R1` enquanto A′ abre novo pedido do mesmo alvo) | abertura em voo tem `R1` `FOR UPDATE` (O2) ⇒ cancelamento `55P03`; cancelamento em voo ⇒ abertura **espera** em O2, e, confirmado o cancelamento, abre o novo (O2 vê `cancelled`); cancelamento desfeito ⇒ abertura vê `R1` utilizável ⇒ `MG026` |
| 5 | Abertura × cancelamento de **outro** pedido (outro alvo) | independentes; ambos concluem; sem espera |
| 6 | **Registro de ordem de preservação × abertura de `legal_hold.release`**, ordem **primeiro** em voo (comunidade ou denúncia) | a abertura espera em O3 (comunidade `FOR SHARE` × `FOR UPDATE` do operador); ordem confirmada ⇒ abertura `MG029` (sem pedido); ordem desfeita ⇒ abertura segue |
| 7 | O mesmo, abertura **primeiro** em voo | o operador espera a comunidade; abertura confirma ⇒ ordem é gravada **depois** (pedido válido, mas inutilizável: a conclusão dá `MG029`); abertura desfeita ⇒ ordem grava normalmente |
| 8 | Registro de `preserve_required` × abertura (dois sentidos) | idem 6 e 7, com `MG028` na conclusão |
| 9 | Registro de ordem × **conclusão** (6.3, mantido) | idem, nos dois sentidos |
| 10 | Abertura × resolução grave / publicação / `age.confirm` / suspensão do mesmo alvo | a abertura espera ou faz esperar sem ciclo; resultados da 0011 inalterados |

**Estresse (200 rodadas, mesma conexão/transação para as contagens):** aberturas, cancelamentos, conclusões, registros de ordem e de revisão, revogações e desativações de A, com commit e rollback aleatórios. Exigências: erros apenas em {`null`, `MG020`, `MG021`, `MG022`, `MG023`, `MG024`, `MG025`, `MG026`, `MG028`, `MG029`, `42501`, `55P03`}, **nenhum `40P01`** (e o log do PostgreSQL de teste sem "deadlock detected"); no máximo um pedido `open` por (permissão, alvo); registro com `bound_request_id` ⇒ pedido existente; `used_authorization_id` ⇒ evento; pedido `completed` ⇔ um evento com `second_actor_id = opened_by`; `verifyChain` limpo.

## 9. Matriz de privilégios (testada sem GRANT de fixture)

| Objeto | `megagrupos_definer` | `app_admin` | `app_public` | operador (`migrator` + prova) |
|---|---|---|---|---|
| 11 funções de operação (seção 4) | dono | `EXECUTE` | nada | nada |
| auxiliares internas | dono | nada | nada | nada |
| `moderation_approval_requests` | `INSERT` colunas de abertura; `UPDATE (status, completed_authorization_id)`; `SELECT` | nada | nada | `SELECT` |
| `age_confirmation_pending`, `report_change_pending` | só triggers escrevem; definidor `SELECT`/`INSERT` das colunas de decisão | nada | nada | nada |
| `communities` | `UPDATE (status, published_at, verification_status, last_verified_at, age_rating_reviewed_at)`; **sem** `age_rating`, `slug`, `is_synthetic` | nada | nada | dono |
| `reports` | `SELECT (id, community_id, reason, details, status, legal_hold, legal_hold_released_at, created_at)`; `UPDATE (status, resolved_at, resolution_note, reviewed_by, legal_hold, legal_hold_released_at)`; **sem** `reporter_contact`, `reason`, `details` (escrita) | nada | só `INSERT` da denúncia (0006) | dono |
| `legal_review_records`, `legal_preservation_orders` | `SELECT` de colunas mínimas (sem `document_digest`); `UPDATE (bound_request_id, used_authorization_id)` só em `legal_review_records` (uma vez cada, pelo guard) | nada | nada | `INSERT`; `UPDATE (lifted_at, lifted_review_id)` em ordens; **sem** `DELETE`/`TRUNCATE` para ninguém |
| `moderation_events`, `moderation_authorizations` | `INSERT` (colunas da 0011) | nada | nada | `SELECT` |
| `auth_events` | `INSERT` (`approval_open`, `approval_cancel`) | nada | nada | `SELECT` |

Testes: `has_*_privilege` por coluna para cada célula; o aplicativo não lê nada disso por nenhum caminho; o definidor não lê `reporter_contact` nem escreve `age_rating`.

## 10. Contrato de eventos e catálogo de permissões

**Eventos (`moderation_events`, cadeia v3, sem versão nova):**

| Ação | Permissão | Pessoas | Alvo | `from` → `to` | `reason_code` | Rastreador |
|---|---|---|---|---|---|---|
| `confirm_age_rating` | `age.confirm` | duas | `community_id` | `general` → `general` | nulo | `age_confirmation_pending` |
| `legal_hold_release` | `legal_hold.release` | duas | `report_id` + `community_id` da denúncia | `held` → `released` | lista de liberação (seção 6) | `report_change_pending (legal_hold)` |
| `report_grave_action` | `report.resolve.grave` | uma | `report_id` + `community_id` | `open/reviewing` → `actioned` | `confirmed`, `referred`, `removed` | `report_change_pending (status)` |
| `report_grave_dismiss` | `report.resolve.grave` | uma | idem | → `dismissed` (**só `illegal`**) | `no_violation`, `duplicate`, `unverifiable`, `already_resolved` | idem |
| `report_grave_dismiss_2p` | `report.dismiss.grave` | duas | idem | → `dismissed` (**só `minors`/`non_consensual_intimate`**) | mesma lista | idem |

CHECKs de alvo e de autoria seguem os da 0011; `moderation_events_targets` ganha o ramo de `confirm_age_rating` (só `community_id`, sem `report_id`/`submission_id`).

**Catálogo de permissões (S3, imutável):** `report.dismiss.grave` entra como `INSERT` `reserved` (aceito por `check_rbac_permission_change`, como `community.publish`), `sensitive`, `needs_two_people`, `reauth_seconds = 600`, só `trust_safety`, escopo `general`; `PERMISSIONS` (TS) ganha o nome (teste de igualdade). **Habilitadas ao fim da 0012: treze** (as nove da 0011 mais `age.confirm`, `legal_hold.release`, `report.resolve.grave` e `report.dismiss.grave`); **seguem `reserved`:** `age.reclassify`, `recovery.approve` e as adultas. O teste de fim de etapa compara a lista `enabled` com a aprovada; o manifesto e `db:verify-integrity` detectam habilitação fora da migration.

**Erros tipados novos** (somam-se a `MG001` a `MG018`): `MG019` pedido inexistente, `MG020` pedido não está aberto, `MG021` mesma pessoa, `MG022` primeiro aprovador sem habilitação, `MG023` estado do alvo ou revisão jurídica mudou, `MG024` classificação já confirmada, `MG025` denúncia fora das condições (não terminal, já liberada, motivo incompatível), `MG026` já existe pedido aberto para o alvo, `MG027` segunda aprovação obrigatória, `MG028` revisão jurídica ausente ou insuficiente, `MG029` obrigação de preservação vigente; `55P03` continua "ocupado".

## 11. Sequência de locks consolidada (todas as funções das 0010, 0011 e 0012)

`users → sessions → role_assignments → moderation_approval_requests → users(A)/role_assignments(A) (NOWAIT) → submissions → reports → categories (FOR SHARE, id) → communities → community_categories → legal_review_records/legal_preservation_orders (leitura em comando novo; FOR UPDATE do registro só para gravar o uso) → moderation_authorizations → *_change_pending → verification_logs → moderation_chain_head`. Modos na comunidade: **`FOR UPDATE`** (publicação/restauração da 0011 e registro do operador, 6.3), **`FOR SHARE`** (liberação de retenção, resolução grave), **`FOR NO KEY UPDATE`** (suspender, arquivar, verificar, `age.confirm`), **`FOR KEY SHARE`** (entrada de denúncia e FKs). O operador (registro de ordem/revisão) segue `reports (FOR SHARE) → communities (FOR UPDATE)`. Funções da 0010/0011 não tomam as posições novas e **não são alteradas** (D32). A entrada pública de denúncia (S6) mantém o contrato da 0011 (`READ COMMITTED`, `FOR KEY SHARE` na comunidade). Teste de arquitetura lê as funções e os triggers e falha se algum tomar lock fora da ordem.

## 12. Testes obrigatórios, riscos e limites

**Testes (banco descartável, papéis reais, dados sintéticos, sem GRANT de fixture):** matriz da seção 9; vínculos e falsificações da seção 5 para cada um dos três tipos de pedido; D29 (camadas 1 a 5, inclusive função de teste de uma pessoa tentando arquivar `minors`/`non_consensual_intimate`, e `illegal`/`actioned` seguindo com uma pessoa); revisão jurídica (ausente, vencida, sem contraassinatura, de outra denúncia, já usada, `preserve_required` mais recente, preservação vigente por denúncia e por comunidade, levantamento, troca entre abertura e conclusão ⇒ `MG023`); guard e constraints da seção 7 (cada coluna alterada junto recusa; `false → true` recusado; liberação de denúncia aberta recusada; superusuário bloqueado; CHECKs satisfeitos); retenção do contato (D28.1, sem prazo novo); concorrência e estresse da seção 8; privacidade com canários em toda saída, `auth_events`, auditoria e mensagens de erro; cadeia v1/v2/v3 verificada e migração sobre cadeia antiga; arquitetura (nada em `src/` escreve essas tabelas; módulo novo só chama funções); manifesto com as treze permissões.

**Acréscimos da revisão 4:** sequências 5.6 e 5.7 verificadas por testes que leem o plano de execução (`pg_locks` durante cada passo: modo e relação), a ordem de disparo dos triggers (`pg_trigger` + execução), as nove janelas de falsificação (funções de teste do dono) e os dez casos de 8.6 com a verificação de `40P01`.

**Acréscimos da revisão 3:** corrida liberação × preservação (6.3); cancelamento × conclusão (8.2); uso único, imutabilidade, queima e invalidação dos registros (6.2: `UPDATE`/`DELETE`/`TRUNCATE` de qualquer coluna, segundo uso, uso por outro pedido, troca de registro, registro vencido, `preserve_required` posterior, ordem posterior à abertura); contorno da D33 por função futura (5.4, testes a–g); manifesto com as treze permissões e a lista de triggers de `reports`, `legal_*` e `moderation_events` com a ordem.

**Limites e riscos:**
- Abertura e cancelamento ficam **fora da cadeia** (D26); a prova de que A pediu está na tabela do pedido e em `auth_events`; quem controla o banco e os dois armazenamentos ainda pode forjá-la (limite geral da S4). A conclusão, ato efetivo, é encadeada com os dois atores.
- O registro de revisão jurídica e a ordem de preservação ficam em tabelas (não na cadeia); a integridade do documento depende do resumo criptográfico e da custódia externa. Revisão jurídica **insuficiente** é barrada só pelos critérios objetivos da seção 6; o mérito jurídico é humano e externo.
- Liberação de retenção é irreversível para o contato (o expurgo apaga) **e** o prazo de expurgo depende de política jurídica aprovada, que não existe ainda: sem ela nenhuma rotina de expurgo deve rodar (condição de ativação).
- Duas pessoas exigem dois `trust_safety` reais e independentes; hoje não existe nenhum: a funcionalidade fica inerte. A concessão de `trust_safety` já exige duas validações de operador.
- Condições de ativação acumuladas (S2/S3/S4) e novas: custodiante jurídico real, procedimento escrito de revisão e de levantamento de preservação, `db:verify-integrity` e `db:verify-anchors` e **âncora imediata** após `age.confirm` e `legal_hold.release` (S4 3.5), sem código novo.
- Sem cache, rota ou página; nenhuma garantia de revalidação; nenhuma alteração de páginas públicas, URLs, SEO ou desempenho.
- **Limites das revisões 2 e 3:** (i) o bloqueio da âncora (comunidade `FOR UPDATE` do operador) atrasa por instantes publicação, restauração e suspensão da mesma comunidade durante o registro (ato raro); (ii) uma ordem registrada **depois** do COMMIT de uma liberação não a desfaz; (iii) escrita com `session_replication_role = replica` contorna triggers (limite herdado e documentado, só superusuário); (iv) registros queimados exigem nova revisão jurídica.
- Compatibilidade: migration aditiva (`0012_s4_two_person_decisions`), compatível com a 0011, **nunca aplicada a banco persistente**; sem dependência nova; sem tocar nas funções da 0011 (D32).

## 13. Invariantes preservados (D26 a D34)

Cadeia **v3** (sem versão nova; `second_actor_id` e `authorization_id` já no canônico); abertura/cancelamento em histórico próprio e `auth_events` (D26); `age.confirm` com duas pessoas, só `general`, uma vez (D27); `legal_hold.release` com duas pessoas, denúncia terminal, motivo controlado, revisão jurídica externa por referência opaca, sem preservação vigente (D28); marco `max(resolved_at, legal_hold_released_at)` sem prazo novo (D28.1); `dismissed` de `minors`/`non_consensual_intimate` só por `report.dismiss.grave` com duas pessoas, `actioned` com uma, `legal_hold` nunca liberado por resolução (D29, D33); `age.reclassify`, `recovery.approve` e `moderator_adult` `reserved` (D30); habilitação na migration sem operadores nem ativação real (D31); funções da 0011 intactas (D32); tabelas `legal_*` só do operador (D34); os seis vínculos pedido/autorização/recurso/transição/evento/cadeia da seção 5.3 inalterados; Adultos (+18) desativado e nenhuma função aceita escopo adulto.

## 14. Plano de entrega

1. Aprovação desta revisão pelo proprietário, após auditoria independente.
2. PR de implementação em branch própria, com o conjunto de testes da seção 12; `pnpm validate` completo, manifesto regenerado, CI verde, **sem merge** até nova auditoria.
3. Fora desta etapa: S5, `age.reclassify`, adultos, recuperação de administrador por moderação, resolvedor de identidade, política jurídica de prazo de expurgo.
