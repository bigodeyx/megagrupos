# S4, migration 0012: proposta técnica (revisão 1)

Status: **proposta documental, nada implementado.** Base: `main` em `25ad560` (0011 integrada pelo PR #26). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 3.6, 3.7, 3.8, 3.9 e 4), `docs/STAGE-5-S4-0011-PROPOSAL.md`, `docs/DATABASE.md` (seções 0009, 0010 e 0011) e as lições das auditorias dos PRs #24 a #26 (bloqueios explícitos em vez de confiar em chave estrangeira, decisão presa à transição real, privilégios por coluna sem fixture, concorrência testada nos dois sentidos).

Esta proposta **não autoriza** implementação, merge, deploy, aplicação em banco persistente, criação de operadores ou credenciais reais, S5 ou Adultos (+18). A implementação só começa depois da aprovação do proprietário e da auditoria independente deste documento.

## 1. Objetivo e escopo

A 0012 entrega as **decisões sensíveis que dependem de duas pessoas ou de revisão especial**, que a 0011 deixou de fora de propósito (D20, D24):

| Item | Permissão (catálogo S3) | Pessoas | Efeito |
|---|---|---|---|
| Confirmar classificação etária | `age.confirm` (`trust_safety`, `reauth_seconds = 600`) | **duas** | preenche `communities.age_rating_reviewed_at` de comunidade `general` (ação `confirm_age_rating`); é o que destrava a publicação ponta a ponta (D24) |
| Liberar retenção legal | `legal_hold.release` (`trust_safety`, 600 s) | **duas** | `reports.legal_hold: true → false` de denúncia **já decidida**, com motivo de lista fechada (ação `legal_hold_release`) |
| Resolver denúncia grave | `report.resolve.grave` (`trust_safety`, 600 s) | uma (catálogo atual; ver D29) | `actioned`/`dismissed` de denúncia grave; **nunca** libera a retenção |

Mecanismo comum: o **pedido de aprovação de duas pessoas** da seção 3.6 da proposta da S4 (`moderation_approval_requests`), entregue aqui pela primeira vez.

Permanecem `reserved`, sem função: `age.reclassify`, `recovery.approve` (nome reservado; a recuperação do administrador continua exclusiva do operador, S2) e as permissões de `moderator_adult`. **Nenhuma função aceita escopo adulto**, nenhuma altera `age_rating`, e `ADULT_SECTION_ENABLED` e `ADULT_INDEXING_ENABLED` seguem `false`. Fora de escopo: S5, rotas, Server Actions, cache, páginas públicas, URLs, SEO, o resolvedor de `actor_id` para pessoa (S7) e qualquer procedimento de ordem legal (feito pelo operador, fora do aplicativo).

## 2. Decisões

Ratificadas até aqui: D14 (segunda aprovação válida por até 24 h; `age.reclassify` sempre com duas pessoas quando existir), D18 a D25 (0011). **Propostas nesta revisão, para decisão do proprietário:**

- **D26 — mecanismo de duas pessoas.** Tabela `moderation_approval_requests` e seis operações (seção 4), conforme a 3.6 da S4: abertura por A é ato histórico, conclusão por B com reautenticação própria, A precisa continuar habilitado, prazo de 24 h, pedido atrelado ao recurso e ao `payload_hash`. **A cadeia fica na versão 3** (abrir e cancelar pedido não geram evento encadeado; ficam na própria tabela, imutável salvo `status`, e em `auth_events`). Alternativa: cadeia v4 com `approval_request_id`, que encadeia também abertura e cancelamento; **recomendo a v3** (menos superfície; o evento de conclusão já traz `actor_id = B` e `second_actor_id = A`), com o limite declarado na seção 9.
- **D27 — `age.confirm`.** Só `trust_safety`, só comunidade `general`, não sintética, em `pending` ou `suspended`, com `age_rating_reviewed_at` ainda nulo; **grava uma vez e nunca limpa nem repete** (reclassificar é `age.reclassify`, que não existe). Nenhum caminho cria `adult`.
- **D28 — `legal_hold.release`.** Só sobre denúncia **terminal** (`actioned`/`dismissed`); duas pessoas de `trust_safety`; motivo de lista fechada (`legal_review_completed`, `order_expired`, `misclassified`, `retention_period_ended`), sem texto livre; registro na cadeia. Exige alterar a trava da 0005 de forma estreita e uma coluna nova (seção 6). Depois da liberação a retenção do contato passa a correr a partir da liberação (D28.1, a confirmar: relógio = `max(resolved_at, legal_hold_released_at)`).
- **D29 — denúncia grave.** `report.resolve.grave` é **uma** pessoa (catálogo da S3, sem alterar), reautenticação de 600 s, com motivo de lista fechada e nota opcional de até 500 caracteres; a decisão **não** libera a retenção nem apaga o contato. Pergunta ao proprietário: o arquivamento (`dismissed`) de `minors` e `non_consensual_intimate` deve exigir duas pessoas (exige alterar o catálogo por migration)? **Recomendo manter o catálogo** e tratar o risco com lista de motivos e auditoria; a alteração fica aberta para decisão.
- **D30 — reservadas.** `age.reclassify`, `recovery.approve` e `moderator_adult` continuam `reserved` ao fim da 0012; teste de fim de etapa compara a lista `enabled` com a aprovada.
- **D31 — habilitação.** As três permissões da 0012 são habilitadas na própria migration (mesmo padrão da D23), cada uma com função, `GRANT` e testes no mesmo PR. **"A aprovação da proposta não autoriza ativação real"**: as condições de ativação acumuladas (S2/S3/S4) continuam valendo; sem pessoas, papéis ou operadores reais nada acontece.
- **D32 — publicação ponta a ponta.** Nenhuma mudança nas funções da 0011: depois de `age.confirm` a comunidade já pode ser publicada por `community.publish`; a 0012 não publica nem restaura.

## 3. O que já existe (0005 a 0011) e o que a 0012 muda

| Elemento | Situação | O que a 0012 faz |
|---|---|---|
| `moderation_authorizations.second_actor_id` e CHECK `<> user_id` (0009) | existe; sem função que o preencha | passa a ser preenchido pela autorização de conclusão (seção 5) |
| `moderation_events.second_actor_id` e CHECK de autoria (0009) | existe; copiado pelo trigger z1 | sem mudança estrutural; o canônico da cadeia já o inclui desde a v1 |
| `moderation_approval_requests` | **não existe** (só descrita na S4 3.6) | cria, com as regras da seção 3.6 |
| `age_rating_reviewed_at` (0001) | CHECK `communities_published_has_reviewed_age_rating`; o definidor **não** tem `UPDATE` (D24) | `UPDATE` só da coluna, para o definidor, mais guarda `communities_age_review_guard` |
| `reports_guard_update` (0005) | recusa `legal_hold true → false` em qualquer `UPDATE`; resolvida é imutável | exceção **estreita** (seção 6) |
| CHECK `reports_grave_reason_has_legal_hold` (0004) | motivo grave ⇒ `legal_hold` | passa a `OR legal_hold_released_at IS NOT NULL` |
| `purge_reporter_contacts` (0005) | `NOT legal_hold` e `resolved_at` | relógio passa a `COALESCE(legal_hold_released_at, resolved_at)` |
| `report_change_pending`, `moderation_events_consume_authorization` (0011) | só `status` de denúncia | estendido por `kind` (status / legal_hold); novo rastreador para `age_rating_reviewed_at` |
| `moderation_event_canonical_v3` | `report_id` incluído | **sem alteração** (v3 basta, D26) |
| Ações do evento | 0011 | novas: `confirm_age_rating`, `legal_hold_release`, `report_grave_action`, `report_grave_dismiss` |
| `moderation_action_permission` | 0011 | mapeia as quatro ações novas às três permissões |

## 4. Operações (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo, `EXECUTE` só `megagrupos_app_admin`, primeiro parâmetro o hash do token, nenhum parâmetro de identidade, papel ou escopo)

1. `moderation_open_approval(token, permission, target_id, reason_code)` → abre pedido (`age.confirm` sobre comunidade; `legal_hold.release` sobre denúncia).
2. `moderation_get_approval(token, request_id)` e `moderation_list_approvals(token, after, limit)`: o que se pede, sobre qual recurso, quem abriu e até quando; **nunca** o texto livre nem o contato de denúncia.
3. `moderation_cancel_approval(token, request_id)`: só quem abriu (A).
4. `moderation_confirm_age_rating(token, request_id)` e `moderation_release_legal_hold(token, request_id)`: conclusão por B (cada uma só aceita pedido da sua permissão).
5. `moderation_list_grave_reports(token, after, limit)`, `moderation_get_grave_report(token, id)` e `moderation_resolve_grave_report(token, id, outcome, reason_code, note)`.
6. `moderation_audit_events` recriada com `out_second_actor_id` (pseudônimo, como o ator).

Auxiliares internas sem `EXECUTE` para login. Recurso adulto é `not_found` para todos (D9), em dica e sob bloqueio.

## 5. Duas pessoas: semântica

Segue a 3.6 da S4, **sem reabri-la**; esta seção fixa o que a implementação deve provar.

- **Abertura (A).** `auth_authorize` positivo no instante da abertura (sessão AAL2 válida, usuário ativo, atribuição vigente, reautenticação dentro de 600 s, tudo com `clock_timestamp()`). Grava `opened_by`, `opened_session_id`, `opened_role_assignment_id`, `opened_reauth_at`, `payload_hash` (sha-256 canônico de permissão, alvo, ação, `from`/`to` e `reason_code`), `expires_at <= opened_at + 24 h`. No máximo **um pedido aberto por (permissão, alvo)** (índice único parcial).
- **Conclusão (B).** Ordem de bloqueios: `users(B) → sessions(B) → role_assignments(B)` (dentro de `auth_authorize_detail`, com reautenticação de B dentro de 600 s **contada nesta chamada**) `→ moderation_approval_requests FOR UPDATE → users(A), role_assignments(A) FOR SHARE NOWAIT → alvo → ...` e daí a ordem global da 0011 (denúncia → categorias → comunidade → ...). `NOWAIT` elimina ciclo com desativação ou revogação concorrente de A: falha ⇒ `55P03`, recusa fechada, tenta de novo. B ≠ A por usuário, sessão e atribuição. Estado do alvo relido sob bloqueio e comparado ao `payload_hash`: divergência ⇒ recusa (`MG023`).
- **Efeito de eventos posteriores** (tabela da S4 3.6): revogação, renovação substitutiva, expiração da atribuição de A ou desativação de A **invalidam**; logout, expiração ou revogação da **sessão** de A não têm efeito; pedido vencido, cancelado, concluído ou com alvo alterado recusa sem escrita.
- **Estado efetivo.** Uma chamada que falha reverte inclusive a gravação de `invalidated`; por isso `status` guarda só o que foi **gravado com sucesso** e o estado **efetivo** é derivado (`open` com prazo vencido ou A inabilitado = inutilizável). A materialização (`expired`/`invalidated`) ocorre em `moderation_open_approval` do mesmo alvo (sob bloqueio) e em rotina manual do operador (`db:` script, sem agendador novo).
- **Autorização e evento.** Uma autorização com `user_id = B`, `second_actor_id = A`, `valid_until = least(expires_at, fim da janela de B, abertura + 10 s)`, consumida por **exatamente um** evento `human` na mesma transação que muda `status` do pedido para `completed` (invariante da S4 3.8, item 4: `completed ⇔` um evento com `second_actor_id`). Dois "segundos" simultâneos serializam no `FOR UPDATE` do pedido; o perdedor recebe `MG020`.
- **Prazos.** `clock_timestamp()` e reconferência depois da última espera por lock (S4 3.6), inclusive depois da cabeça da cadeia (trigger z2).

## 6. Alterações estruturais

- **`age.confirm`.** Coluna `UPDATE (age_rating_reviewed_at)` ao definidor (único privilégio novo em `communities`); guarda `communities_age_review_guard` (`BEFORE UPDATE OF age_rating_reviewed_at`): só `NULL → timestamp`, só `age_rating = 'general'`, só não sintética, só no contexto do definidor e com a decisão presa ao evento por rastreador novo `age_confirmation_pending` (mesmo padrão de `report_change_pending`: só trigger escreve, uma linha por transação, `settle` deferido); superusuário e `migrator` de fixtures não são afetados. Bloqueio: `FOR NO KEY UPDATE` na comunidade (conflita com o `FOR UPDATE` da publicação, que relê `age_rating_reviewed_at` em comando novo; qualquer ordem entre confirmar e publicar é segura).
- **`legal_hold.release`.** Coluna nova `reports.legal_hold_released_at timestamptz` e, no `reports_guard_update`, **uma única** exceção: `legal_hold true → false` só se (i) `current_user = megagrupos_definer`, (ii) denúncia em `actioned`/`dismissed`, (iii) `legal_hold_released_at` passa de `NULL` a `clock_timestamp()` no mesmo `UPDATE`, (iv) nenhuma outra coluna muda e (v) existe rastreador `legal_hold` da transação ligado ao evento. A imutabilidade de denúncia resolvida e a trava `reports_legal_hold_release_blocked` valem para todo o resto (inclusive superusuário em fixtures). O definidor ganha `UPDATE (legal_hold, legal_hold_released_at)` **e nada de `reporter_contact`**.
- **Denúncia grave.** O definidor passa a poder ler `details` de denúncia grave **apenas** nas funções de `trust_safety`; o detalhe segue a regra da 0011 (cortado em 300 caracteres, sem controle nem bidirecional, marcado como não confiável), o contato nunca é devolvido e a fila não tem texto livre.
- **`auth_events`.** a lista fechada de `kind` ganha `approval_open` e `approval_cancel` (sem texto livre; `detail` só com ids numéricos).
- **Tabelas.** `moderation_approval_requests` (S4 3.6) e `age_confirmation_pending`; `report_change_pending` ganha a coluna `kind`. Todas só escritas por função/trigger, sem `DELETE`/`TRUNCATE` pela aplicação.
- **Permissões.** `UPDATE rbac_permissions SET status = 'enabled'` para `age.confirm`, `legal_hold.release` e `report.resolve.grave` na própria migration (o catálogo as aceita, vindas de `reserved`); mapeamentos de papel já existem (0008: `trust_safety`).
- **Erros tipados novos:** `MG019` pedido inexistente, `MG020` pedido não está aberto, `MG021` mesma pessoa, `MG022` primeiro aprovador sem habilitação, `MG023` estado do alvo mudou, `MG024` classificação já confirmada, `MG025` denúncia fora das condições de liberação ou de resolução grave, `MG026` já existe pedido aberto para o alvo; `55P03` continua "ocupado".

## 7. Concorrência e ordem global

A ordem única acumulada passa a ser: `users → sessions → role_assignments → moderation_approval_requests → users(A)/role_assignments(A) (NOWAIT) → submissions → reports → categories (FOR SHARE) → communities → community_categories → moderation_authorizations → *_change_pending → verification_logs → moderation_chain_head`. Cada função da 0010 e da 0011 continua válida (nenhuma toma o pedido). Pontos a provar:

1. **Dois B em corrida** no mesmo pedido: um conclui, o outro `MG020`; sem deadlock, sem dois eventos.
2. **Revogação de A × conclusão de B**: `NOWAIT`; resultado é sempre "conclui antes da revogação" ou recusa; nunca conclui com A revogado.
3. **`age.confirm` × publicação** nos dois sentidos (com `waitUntilBlocked`): confirmar antes ⇒ publica; publicar antes ⇒ `MG014` e a confirmação segue; nunca publica sem a confirmação.
4. **Resolução grave × publicação/restauração** (D20, 0011): a decisão grave toma denúncia `FOR UPDATE` e comunidade `FOR SHARE`; a publicação espera ou recusa `MG017`, nos dois sentidos, com 200 rodadas de estresse e **a contagem feita na mesma conexão/transação** do decisor.
5. **Liberação de retenção × expurgo do contato** (`purge_reporter_contacts`): o expurgo nunca vê `legal_hold = false` sem `legal_hold_released_at`.
6. **Alteração estrutural** (superusuário, fora dos fluxos humanos) de `age_rating_reviewed_at`, `legal_hold` ou `status` durante uma conclusão: serializada pelos bloqueios; no pior caso, barrada no COMMIT; **o gatilho deferido não substitui os bloqueios**.

## 8. Testes obrigatórios (banco descartável, papéis reais, dados sintéticos, **sem GRANT de fixture** para o que a migration deve conceder)

Matriz de privilégios por função e por coluna (definidor sem `reporter_contact`, sem `UPDATE` de `age_rating`, `slug`, `status` de denúncia fora das funções); `EXECUTE` só do `app_admin`; falsificação de pedido (reuso, replay, `payload_hash` trocado, alvo trocado, pedido de outra permissão, B = A por usuário/sessão/atribuição, B sem a permissão, A de outro papel); prazos (24 h, reautenticação de B vencida, janela que fecha durante lock); invalidação por revogação/renovação/expiração/desativação de A e **ausência** de efeito por logout/expiração da sessão de A; cancelamento só por A; `age.confirm` (comunidade adulta, sintética, `published`, já confirmada, `unknown`/`invalid` indiferentes, nunca limpa, nunca `age_rating` alterado, `ADULT_*` falsos); `legal_hold.release` (denúncia aberta recusa, motivo fora da lista, exceção do guard só no contexto certo, outra coluna junto recusa, superusuário continua bloqueado, CHECK da 0004 satisfeito, contato só expurgável depois); grave (fila sem texto livre, detalhe cortado e sanitizado, nunca contato, `legal_hold` intacto, evento encadeado v3); privacidade com canários em toda saída, `auth_events`, auditoria e mensagens de erro; corridas da seção 7 nos dois sentidos; cadeia verificada após cada cenário (v1, v2 e v3 continuam verificáveis) e migração sobre cadeia antiga; arquitetura (nada em `src/` escreve essas tabelas; `catalog-moderation.ts` e o novo módulo só chamam funções); manifesto e `db:verify-integrity` com a lista `enabled` aprovada (doze permissões habilitadas; `age.reclassify`, `recovery.approve` e adultas `reserved`).

## 9. Riscos, limites e condições

- **Abertura e cancelamento fora da cadeia (D26).** A prova de que A pediu está na tabela do pedido e em `auth_events`, não no encadeamento; quem controla o banco e os dois armazenamentos ainda pode forjá-la (limite geral da S4). A conclusão, que é o ato efetivo, é encadeada com os dois atores.
- **Estado efetivo derivado** (seção 5): `status = 'open'` pode já estar inutilizável até a materialização.
- **Liberação de retenção é irreversível** para o contato (o expurgo apaga) e depende de revisão jurídica **fora** do aplicativo; as condições de ativação passam a incluir um procedimento escrito de revisão jurídica e de custódia das ordens legais, com responsáveis reais.
- **Duas pessoas exigem dois `trust_safety` reais e independentes**; hoje não existe nenhum: a funcionalidade fica inerte até a ativação real. Papel `trust_safety` já exige duas validações de operador na concessão.
- **Âncora imediata** após `age.confirm` e `legal_hold.release` (S4 3.5): procedimento do operador (`db:` script existente), registrado como condição de ativação, sem código novo.
- **Sem cache, rota ou página** nesta migration; nenhuma garantia de revalidação.
- **Compatibilidade.** Migration aditiva (`0012_s4_two_person_decisions`), compatível com a 0011, **nunca aplicada a banco persistente**; sem dependência nova; sem alteração de páginas públicas, URLs, SEO ou desempenho.

## 10. Plano de entrega

1. Aprovação desta proposta (e das decisões D26 a D32) pelo proprietário, após auditoria independente.
2. PR de implementação em branch própria, com o conjunto de testes da seção 8; `pnpm validate` completo, manifesto regenerado, CI verde, **sem merge** até nova auditoria.
3. Fora desta etapa: S5, `age.reclassify`, adultos, recuperação de administrador por moderação, resolvedor de identidade.
