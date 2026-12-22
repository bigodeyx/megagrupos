# S4, migration 0012: proposta técnica (revisão 2)

Status: **proposta documental, nada implementado.** Base: `main` em `25ad560` (0011 integrada pelo PR #26). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 3.6, 3.7, 3.8, 3.9 e 4), `docs/STAGE-5-S4-0011-PROPOSAL.md`, `docs/DATABASE.md` (seções 0009, 0010 e 0011) e as lições das auditorias dos PRs #24 a #26 (bloqueios explícitos em vez de confiar em chave estrangeira, decisão presa à transição real, privilégios por coluna sem fixture, concorrência testada nos dois sentidos).

**Revisão 2** incorpora as decisões do proprietário sobre a revisão 1 (seção 2: D26 a D32 decididas) e as seis correções da auditoria do PR #27: (1) vínculo obrigatório entre pedido, autorização, recurso, decisão real e evento, com rollback, savepoints, replay e falsificação (seção 5); (2) comprovação da revisão jurídica externa e da ausência de obrigação de preservação vigente para `legal_hold.release` (seção 6); (3) ajuste estrito de `reports_guard_update` e das constraints de `legal_hold` (seção 7); (4) invalidação e concorrência entre conclusão, revogação e desativação de A (seção 8); (5) testes, matriz de privilégios, contrato de eventos, catálogo de permissões e sequência de locks atualizados (seções 4, 9, 10 e 11); (6) este documento é a única alteração do PR #27.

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

**Propostas nesta revisão (decorrem das decisões acima; precisam de aprovação):**

- **D33 — permissão `report.dismiss.grave`.** Mecanismo de D29: permissão nova (nasce `reserved` e é habilitada na mesma migration, como `community.publish` na 0011), sensível, `needs_two_people`, 600 s, só `trust_safety`; alterar `report.resolve.grave` para duas pessoas afetaria todas as decisões, o que a D29 proíbe.
- **D34 — evidência de revisão jurídica.** Tabelas `legal_review_records` e `legal_preservation_orders`, escritas só pelo operador (seção 6); o aplicativo guarda apenas referência opaca, resumo criptográfico e datas.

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
| 5 | evento ↔ pedido | `settle` deferido: pedido que passou a `completed` na transação tem **exatamente um** evento com `authorization_id = completed_authorization_id` e `second_actor_id = opened_by`; evento de duas pessoas sem pedido concluído na transação falha no COMMIT |
| 6 | evento ↔ cadeia | `z1` copia ator/papel/permissão/`second_actor_id`/`authorization_id`; `z2` recusa evento `human` sem autorização e refaz a conferência de `valid_until` depois da cabeça; `canonical_v3` já inclui `second_actor_id` e `authorization_id` |

CHECK novo em `moderation_events`: ação em (`confirm_age_rating`, `legal_hold_release`, `report_grave_dismiss_2p`) ⇒ `actor_kind <> 'human' OR second_actor_id IS NOT NULL`.

### 5.4 Segunda aprovação de `dismissed` grave sensível (D29, D33) — não contornável

Camadas independentes, cada uma suficiente para barrar o caminho de uma pessoa:
1. **Catálogo:** `report.dismiss.grave` é a única permissão mapeada à ação `report_grave_dismiss_2p`; ela tem `needs_two_people`.
2. **Autorização:** `moderation_open_authorization` **recusa** (`42501`) qualquer permissão com `needs_two_people` sem `approval_request_id` válido; a regra vive na função de autorização, não nas funções de operação.
3. **Função de uma pessoa:** `moderation_resolve_grave_report` recusa `MG027` quando o resultado é `dismissed` e o motivo é `minors` ou `non_consensual_intimate` (o motivo é lido da denúncia sob bloqueio; o definidor não tem `UPDATE` em `reason`).
4. **Gatilho de consumo (defesa em profundidade para funções futuras):** ao consumir autorização de evento `report_grave_dismiss` ou `report_dismiss`, re-deriva da denúncia real: motivo `minors`/`non_consensual_intimate` com `to_value = 'dismissed'` só passa se a ação for `report_grave_dismiss_2p`, a permissão `report.dismiss.grave` e `second_actor_id` não nulo; senão `23514` (`reports_grave_dismiss_needs_second_approval`).
5. **`legal_hold` intacto:** o rastreador e o guard da denúncia recusam qualquer mudança de `legal_hold` ou `legal_hold_released_at` fora da liberação (seção 7).

Motivos de lista fechada: `actioned` (`confirmed`, `referred`, `removed`); `dismissed` (`no_violation`, `duplicate`, `unverifiable`, `already_resolved`); nota opcional de até 500 caracteres só na resolução de uma pessoa (a conclusão de duas pessoas usa só `reason_code`).

### 5.5 Rollback, savepoints, replay e falsificação (testes obrigatórios por tipo de pedido)

- **Rollback total** depois de abrir, de concluir ou entre as duas coisas: nada sobra (pedido continua `open`, autorização inexistente, rastreador vazio, cabeça da cadeia intacta, recurso intacto).
- **Savepoint:** `ROLLBACK TO SAVEPOINT` depois da conclusão desfaz pedido, autorização, rastreador, evento e recurso **juntos**; uma segunda tentativa na mesma transação conclui normalmente e o COMMIT fica consistente; savepoint entre a decisão e o evento não deixa meia-decisão.
- **Replay:** concluir de novo (`MG020`), reutilizar `completed_authorization_id`, reutilizar autorização consumida, reutilizar o token de B depois de reautenticação vencida, reabrir pedido para o mesmo alvo já decidido (`MG025`/`MG024`), pedido de outro alvo ou de outra permissão apresentado a outra função.
- **Falsificação** com funções de teste do dono (como na 0010/0011), sem concessão que mascare falha: transição sem evento, evento sem transição, dois eventos, evento com `from`/`to`/motivo diferente, autorização de pedido de outro alvo, autorização sem pedido, `second_actor_id` igual a `actor_id`, `second_actor_id` de usuário sem a permissão, `UPDATE` direto de `status`/`legal_hold`/`age_rating_reviewed_at` por login de aplicação e pelo definidor fora das funções, `INSERT` forjado em `moderation_approval_requests`, `UPDATE` do pedido (exceto `status`), dismissal de `minors`/`non_consensual_intimate` por função de uma pessoa **e** por função de teste que usa a permissão de uma pessoa (camada 4).
- **Cadeia:** `verifyChain` limpo depois de cada cenário; eventos de duas pessoas v3 verificados com `second_actor_id` adulterado (falha).

## 6. Revisão jurídica externa e preservação (D28, D34)

**Princípio:** a revisão jurídica acontece **fora** do aplicativo; o banco guarda só prova mínima, não sensível, de que ela existe, é suficiente e está vigente. Nenhum nome, número de processo, conteúdo, e-mail ou texto livre entra em tabela ou evento.

**`legal_review_records`** (escrita só por operador; sem privilégio algum para aplicação ou definidor além de `SELECT` de colunas mínimas):
`id`, `ref` (identificador opaco gerado, `LR-` + 20 caracteres de alfabeto fixo, sem significado), `report_id` (FK `RESTRICT`), `outcome` (`release_approved` | `preserve_required`), `document_digest` (sha-256 do documento externo, 32 bytes), `custody_slot` (código de lista fechada do local de custódia, por exemplo `counsel_file`, `operator_vault`), `registered_at`, `valid_until` (`<= registered_at + 30 dias`), `registered_by_operator`, `countersigned_by_operator` (**outro** operador `responsible`, como nas concessões de papel de risco), `used_by_request_id` (nulo até o uso; `UNIQUE`). Imutável, salvo `used_by_request_id`. O documento **nunca** entra no banco, no repositório nem em log.

**`legal_preservation_orders`** (escrita só por operador): `id`, `ref` opaca, `scope` (`report` | `community`), `target_id`, `document_digest`, `custody_slot`, `registered_at`, `lifted_at` (nulo enquanto vigente), `lifted_review_id` (FK; só se levanta com registro `release_approved`), contraassinatura obrigatória no registro e no levantamento.

**Procedimento de custódia (condição de ativação):** o original fica sob custódia jurídica real (advogado ou cofre do operador), com acesso por duas pessoas e registro externo; o operador calcula o resumo criptográfico, registra a referência opaca e anota o local pelo código de lista fechada; a referência é a única coisa que circula entre operador, `trust_safety` e o pedido. Perda do original invalida o registro (operador marca nova revisão). Os responsáveis reais e o fluxo escrito são pré-requisito de ativação, sem os quais a função fica inerte.

**Recusa da liberação** (`moderation_open_approval` e `moderation_release_legal_hold`, os dois, sob bloqueio): `MG028` se não houver registro `release_approved` para **esta** denúncia, ou ele estiver vencido, sem contraassinatura, já usado, com `document_digest` ausente, ou se existir registro `preserve_required` **mais recente**; `MG029` se houver ordem de preservação vigente (`lifted_at IS NULL`) cobrindo a denúncia ou a comunidade dela; `MG025` se a denúncia não for terminal ou já tiver sido liberada. A conclusão **consome** o registro (`used_by_request_id`) na mesma transação; o resumo do registro entra no `payload_hash`, de modo que troca de registro entre abertura e conclusão dá `MG023`. A cadeia liga evento → autorização → pedido → registro (a prova fica nas tabelas, fora da cadeia: limite declarado na seção 12).

Motivos de liberação (lista fechada, sem texto livre): `legal_review_completed`, `order_expired`, `misclassified`, `retention_period_ended`.

## 7. Alterações estritas em `reports`

- **Coluna** `legal_hold_released_at timestamptz` (nula; não concedida a nenhum login; só o guard a preenche).
- **Constraints** (substituem `reports_grave_reason_has_legal_hold`): (a) `reports_legal_hold_release_consistent`: `legal_hold_released_at IS NULL OR NOT legal_hold`; (b) `reports_grave_reason_has_hold_or_release`: `reason NOT IN ('illegal','minors','non_consensual_intimate') OR legal_hold OR legal_hold_released_at IS NOT NULL`; (c) `reports_release_only_terminal`: `legal_hold_released_at IS NULL OR status IN ('actioned','dismissed')`. Uma liberação nunca deixa grave sem retenção **nem** sem marca; denúncia nunca nasce liberada (`reports_born_open` e `reports_assign_legal_hold` inalterados).
- **`reports_guard_update`**, ramo terminal. A comparação `to_jsonb(NEW) - ... IS DISTINCT FROM to_jsonb(OLD) - ...` continua; o conjunto excluído da comparação **não** ganha `legal_hold` nem `legal_hold_released_at` por padrão. Em vez disso, um bloco novo roda **antes**, e só ele pode permitir a mudança: se `OLD.legal_hold AND NOT NEW.legal_hold`, exige simultaneamente (i) `OLD.status IN ('actioned','dismissed')`; (ii) `current_user = 'megagrupos_definer'`; (iii) `OLD.legal_hold_released_at IS NULL` e o guard **sobrescreve** `NEW.legal_hold_released_at := clock_timestamp()` (valor do chamador ignorado); (iv) existe, na transação, autorização **não consumida** da permissão `legal_hold.release`, alvo esta denúncia, ação `legal_hold_release`, com `second_actor_id` e `approval_request_id` válidos; (v) **nenhuma outra coluna muda** (comparação de `to_jsonb` sem `legal_hold`, `legal_hold_released_at` e `updated_at`, incluindo `reporter_contact`); caso contrário `23514` (`reports_legal_hold_release_blocked`, inalterada para todos os demais caminhos). Qualquer mudança de `legal_hold_released_at` sem a mudança de `legal_hold`, `false → true` (nova retenção só por ordem de preservação, nunca reativando a denúncia) e `UPDATE` de `reason` em denúncia grave **continuam recusados**. A imutabilidade da denúncia terminal e a regra do contato (`reports_legal_hold_keeps_contact`, `reports_terminal_immutable`) ficam como estão.
- **Superusuário e `migrator`** continuam sujeitos ao guard (hoje já são); a única forma de contorná-lo é `session_replication_role = replica`, limite herdado e documentado.
- **Privilégios:** definidor ganha `UPDATE (legal_hold, legal_hold_released_at)` e `UPDATE (status, resolved_at, resolution_note, reviewed_by)` já existente; **nada** em `reporter_contact`, `reason`, `details`, `community_id`. `SELECT` do definidor ganha `legal_hold_released_at`.
- **Rastreador `legal_hold`** (`report_change_pending.kind = 'legal_hold'`): o trigger `reports_zz_track_decision` registra a mudança só quando `current_user = megagrupos_definer`; o evento `legal_hold_release` a consome; mudança sem evento falha no COMMIT (`reports_change_has_event`).
- **Retenção do contato (D28.1):** `purge_reporter_contacts(older_than)` troca `resolved_at` por `greatest(resolved_at, legal_hold_released_at)` (e passa a aceitar `NOT legal_hold` com marca de liberação); **a migration não define prazo** e nenhuma rotina agendada é criada.

## 8. Invalidação e concorrência (A, B, revogação, desativação)

**Ordem de bloqueios da conclusão:** `users(B) → sessions(B) → role_assignments(B)` (dentro de `auth_authorize_detail`) `→ moderation_approval_requests FOR UPDATE → users(A) FOR SHARE NOWAIT → role_assignments(A) FOR SHARE NOWAIT → legal_review_records / legal_preservation_orders FOR SHARE (id) → alvo (denúncia FOR UPDATE; comunidade FOR NO KEY UPDATE ou FOR SHARE, ordem da 0011) → moderation_authorizations → *_change_pending → moderation_chain_head`. O operador de revogação e a desativação tomam `users` e depois `role_assignments` da própria pessoa (mesma ordem relativa), e nunca o pedido.

| Cenário | Resultado exigido | Por quê |
|---|---|---|
| Revogação/desativação de A **antes** da leitura de B | `MG022`, sem escrita | A relido sob `FOR SHARE NOWAIT` já revogado |
| Revogação/desativação de A **em andamento** (linha com lock de escrita) | `55P03` (nunca espera) | `NOWAIT`: sem ciclo |
| Conclusão de B **em andamento** quando o operador revoga A | a revogação **espera** a conclusão; a decisão vale | `FOR SHARE` de B bloqueia o `UPDATE` do revogador até o COMMIT; A estava habilitado no instante da decisão |
| Dois B concluindo o mesmo pedido | um conclui; o outro `MG020` | `FOR UPDATE` do pedido |
| A cancela × B conclui | só um vence; sem ciclo | cancelamento toma a autorização de A (compartilhada com `NOWAIT` de B) e depois o pedido; B não espera nada de A |
| A reabre ou outro abre pedido do mesmo alvo × conclusão | `MG026` ou `MG020`; nunca dois eventos | índice único parcial e `FOR UPDATE` |
| Renovação substitutiva da atribuição de A | pedido **invalidado** (a atribuição de abertura já não é a vigente) | S4 3.6 |
| Logout/expiração/revogação da **sessão** de A | **sem efeito** | ato histórico |
| Prazo de 24 h ou janela de B vence durante espera por lock | `42501`/`MG020`, sem escrita | `clock_timestamp()` reconferido depois do último lock e depois da cabeça (z2) |
| Alteração estrutural (superusuário) de `age_rating_reviewed_at`, `legal_hold` ou `status` durante a conclusão | serializada pelos bloqueios; no pior caso barrada no COMMIT | **o gatilho deferido não substitui os bloqueios** |

**Estado efetivo derivado.** Falha reverte inclusive um `invalidated` gravado na mesma chamada; por isso `status` guarda só o que foi gravado com sucesso e o estado **efetivo** é derivado (pedido `open` com prazo vencido ou A inabilitado é inutilizável). A materialização (`expired`/`invalidated`) ocorre em `moderation_open_approval` do mesmo alvo (sob bloqueio, ids em ordem) e em rotina manual do operador, sem agendador novo.

**Testes de concorrência e estresse (nos dois sentidos, com `waitUntilBlocked`, conexões reais):** cada linha da tabela; 200 rodadas de estresse misturando conclusão, cancelamento, revogação, desativação e reabertura, com **contagem de invariantes na mesma conexão/transação** da decisão, exigindo apenas erros em {`null`, `MG020`, `MG021`, `MG022`, `MG023`, `MG026`, `42501`, `55P03`}, nenhum `40P01`, pedido `completed` ⇔ um evento com `second_actor_id = opened_by`, nenhuma autorização sem evento, nenhuma conclusão com A inabilitado no instante da decisão e `verifyChain` limpo. Mais: `age.confirm` × publicação nos dois sentidos (confirmar antes ⇒ publica; publicar antes ⇒ `MG014`, nunca publica sem confirmação); resolução grave × publicação/restauração (`MG017`, D20) nos dois sentidos; liberação × expurgo do contato (o expurgo nunca vê `legal_hold = false` sem `legal_hold_released_at`).

## 9. Matriz de privilégios (testada sem GRANT de fixture)

| Objeto | `megagrupos_definer` | `app_admin` | `app_public` | operador (`migrator` + prova) |
|---|---|---|---|---|
| 11 funções de operação (seção 4) | dono | `EXECUTE` | nada | nada |
| auxiliares internas | dono | nada | nada | nada |
| `moderation_approval_requests` | `INSERT` colunas de abertura; `UPDATE (status, completed_authorization_id)`; `SELECT` | nada | nada | `SELECT` |
| `age_confirmation_pending`, `report_change_pending` | só triggers escrevem; definidor `SELECT`/`INSERT` das colunas de decisão | nada | nada | nada |
| `communities` | `UPDATE (status, published_at, verification_status, last_verified_at, age_rating_reviewed_at)`; **sem** `age_rating`, `slug`, `is_synthetic` | nada | nada | dono |
| `reports` | `SELECT (id, community_id, reason, details, status, legal_hold, legal_hold_released_at, created_at)`; `UPDATE (status, resolved_at, resolution_note, reviewed_by, legal_hold, legal_hold_released_at)`; **sem** `reporter_contact`, `reason`, `details` (escrita) | nada | só `INSERT` da denúncia (0006) | dono |
| `legal_review_records`, `legal_preservation_orders` | `SELECT` colunas mínimas (sem `document_digest`)  e `UPDATE (used_by_request_id)` só em `legal_review_records` | nada | nada | `INSERT`/`UPDATE` pelos scripts |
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

`users → sessions → role_assignments → moderation_approval_requests → users(A)/role_assignments(A) (NOWAIT) → legal_review_records/legal_preservation_orders (FOR SHARE) → submissions → reports → categories (FOR SHARE, id) → communities → community_categories → moderation_authorizations → *_change_pending → verification_logs → moderation_chain_head`. Funções da 0010/0011 não tomam as posições novas (permanecem válidas). A entrada pública de denúncia (S6) mantém o contrato da 0011 (`READ COMMITTED`, `FOR KEY SHARE` na comunidade). Teste de arquitetura lê as funções e falha se alguma tomar um lock fora da ordem.

## 12. Testes obrigatórios, riscos e limites

**Testes (banco descartável, papéis reais, dados sintéticos, sem GRANT de fixture):** matriz da seção 9; vínculos e falsificações da seção 5 para cada um dos três tipos de pedido; D29 (camadas 1 a 5, inclusive função de teste de uma pessoa tentando arquivar `minors`/`non_consensual_intimate`, e `illegal`/`actioned` seguindo com uma pessoa); revisão jurídica (ausente, vencida, sem contraassinatura, de outra denúncia, já usada, `preserve_required` mais recente, preservação vigente por denúncia e por comunidade, levantamento, troca entre abertura e conclusão ⇒ `MG023`); guard e constraints da seção 7 (cada coluna alterada junto recusa; `false → true` recusado; liberação de denúncia aberta recusada; superusuário bloqueado; CHECKs satisfeitos); retenção do contato (D28.1, sem prazo novo); concorrência e estresse da seção 8; privacidade com canários em toda saída, `auth_events`, auditoria e mensagens de erro; cadeia v1/v2/v3 verificada e migração sobre cadeia antiga; arquitetura (nada em `src/` escreve essas tabelas; módulo novo só chama funções); manifesto com as treze permissões.

**Limites e riscos:**
- Abertura e cancelamento ficam **fora da cadeia** (D26); a prova de que A pediu está na tabela do pedido e em `auth_events`; quem controla o banco e os dois armazenamentos ainda pode forjá-la (limite geral da S4). A conclusão, ato efetivo, é encadeada com os dois atores.
- O registro de revisão jurídica e a ordem de preservação ficam em tabelas (não na cadeia); a integridade do documento depende do resumo criptográfico e da custódia externa. Revisão jurídica **insuficiente** é barrada só pelos critérios objetivos da seção 6; o mérito jurídico é humano e externo.
- Liberação de retenção é irreversível para o contato (o expurgo apaga) **e** o prazo de expurgo depende de política jurídica aprovada, que não existe ainda: sem ela nenhuma rotina de expurgo deve rodar (condição de ativação).
- Duas pessoas exigem dois `trust_safety` reais e independentes; hoje não existe nenhum: a funcionalidade fica inerte. A concessão de `trust_safety` já exige duas validações de operador.
- Condições de ativação acumuladas (S2/S3/S4) e novas: custodiante jurídico real, procedimento escrito de revisão e de levantamento de preservação, `db:verify-integrity` e `db:verify-anchors` e **âncora imediata** após `age.confirm` e `legal_hold.release` (S4 3.5), sem código novo.
- Sem cache, rota ou página; nenhuma garantia de revalidação; nenhuma alteração de páginas públicas, URLs, SEO ou desempenho.
- Compatibilidade: migration aditiva (`0012_s4_two_person_decisions`), compatível com a 0011, **nunca aplicada a banco persistente**; sem dependência nova; sem tocar nas funções da 0011 (D32).

## 13. Plano de entrega

1. Aprovação desta revisão (e de D33 e D34) pelo proprietário, após auditoria independente.
2. PR de implementação em branch própria, com o conjunto de testes da seção 12; `pnpm validate` completo, manifesto regenerado, CI verde, **sem merge** até nova auditoria.
3. Fora desta etapa: S5, `age.reclassify`, adultos, recuperação de administrador por moderação, resolvedor de identidade, política jurídica de prazo de expurgo.
