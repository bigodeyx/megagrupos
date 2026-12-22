# S4, migration 0011: proposta técnica (revisão 2)

Status: **proposta documental, nada implementado.** Base: `main` em `f938a53` (0010 integrada). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 4 e 7), `docs/STAGE-5-S4-0010-PROPOSAL.md`, contrato de extensão em `docs/DATABASE.md` e as lições da auditoria do PR #24 (bloqueio explícito de linhas dependentes, vínculo entre evento e transição real, helpers estruturais fora de `src/`, nenhum privilégio "emprestado" por fixture nos testes de privilégio).

**Revisão 2** incorpora as decisões D18 a D23 ratificadas e as sete correções da auditoria do PR #25: (1) ordem de locks única, com testes adversariais; (2) `verification_logs_sync_community` documentado; (3) suspensão preventiva separada da resolução de denúncia grave; (4) pré-requisitos exatos de `community.publish` e efeitos de cache; (5) `reports.details` como texto não confiável, com retorno limitado e testes de privacidade; (6) conferência de compatibilidade com 0005, 0009 e 0010 (seção 10); (7) somente documentos. Ao conferir os pré-requisitos apareceu **uma consequência que o proprietário precisa decidir (D24)**: a publicação exige `age_rating_reviewed_at`, que só `age.confirm` (0012, duas pessoas) preenche.

## 1. Objetivo e escopo

A 0011 entrega as **decisões de catálogo** sobre comunidades e denúncias gerais, mais o registro de verificações, como operações humanas autorizadas, de uso único e (exceto verificações, ver 5.2) encadeadas, no padrão da 0010:

| Item | Permissão | Efeito |
|---|---|---|
| Publicar comunidade | `community.publish` (**nova**, nasce `reserved`) | `pending → published` (ação de banco `approve`) |
| Suspender | `community.suspend` | `published → suspended` |
| Restaurar | `community.restore` | **somente** `suspended → published` (D21) |
| Arquivar | `community.archive` | `published → archived`, `suspended → archived` |
| Denúncias gerais | `report.resolve` | listar, ver, resolver (`actioned`/`dismissed`); suspensão opcional é **outra** operação autorizada (4.2) |
| Verificação | `verification.record` | linha em `verification_logs` com autoria |

Permanecem `reserved`, sem função: `report.resolve.grave` (D20), `age.confirm`, `age.reclassify`, `legal_hold.release`, `recovery.approve`, `moderator_adult`. **Nenhuma função aceita escopo adulto.** Fora de escopo: segunda aprovação (0012), S5, rotas, Server Actions, revalidação de cache e qualquer mudança em páginas públicas, URLs, `sitemap` ou metadados. A aprovação desta proposta **não autoriza ativação real** (D23).

## 2. Decisões

**Ratificadas pelo proprietário (auditoria do PR #25):**
- **D18** cadeia **v3** com `report_id`, preservando a verificação de v1 e v2.
- **D19** nova permissão `community.publish`, distinta de `community.restore`.
- **D20** resolução de denúncias **graves** fora da 0011, sem enfraquecer `legal_hold`; suspensão preventiva de comunidade geral continua possível por `community.suspend` (seção 6).
- **D21** `restore` só para `suspended → published`.
- **D22** `reject` de comunidade sem caminho humano.
- **D23** seis permissões habilitadas na mesma 0011 (`community.publish`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `verification.record`), com testes e privilégios separados por permissão; sem ativação real.

**Novas, para o proprietário decidir:**
- **D24 — publicação × confirmação etária.** A constraint `communities_published_has_reviewed_age_rating` (0001) exige `age_rating_reviewed_at IS NOT NULL` para `status = 'published'`, e só `age.confirm` (ação `confirm_age_rating`, duas pessoas, 0012) preenche esse campo. A 0010 cria comunidades com o campo nulo. Recomendação: **`moderation_publish_community` e `moderation_restore_community` nunca preenchem o campo** (preencher seria uma confirmação etária por uma pessoa só, enfraquecendo a D14). Consequência assumida: na 0011 a função recusa com `MG014` toda comunidade sem confirmação; a publicação humana de ponta a ponta só funciona depois da 0012. A 0011 é testada com comunidades cujo `age_rating_reviewed_at` é semeado pela fixture (superusuário, banco descartável). Alternativas: (b) mover a habilitação de `community.publish` para a 0012; (c) deixar a publicação confirmar `general` sozinha (**rejeitada**).
- **D25 — verificação como pré-requisito.** Recomendação: publicar/restaurar recusa (`MG015`) quando `verification_status = 'invalid'`; `unknown` e `active` são aceitos (a primeira verificação humana pode ocorrer antes ou depois). Política mais rígida (exigir `active`) fica como alternativa.

## 3. Cadeia versão 3 (D18)

`moderation_events.report_id bigint` (FK `RESTRICT`, índice parcial). Serialização canônica v3 = bytes v2 || campo(inteiro, `report_id`) **no fim**; `chain_version := 3` em todo evento novo (inclusive os de comunidade) a partir da posição `moderation_chain_head.v3_from` (preenchida uma vez, imutável, protegida por `moderation_chain_head_guard`, como `v2_from`). `verifyChain` aceita v1 antes de `v2_from`, v2 entre `v2_from` e `v3_from`, v3 depois; qualquer outra combinação é problema. CHECKs: `moderation_events_report_v3` (`report_id IS NULL OR chain_version = 3`) e o `moderation_events_targets` ganha o ramo de denúncia. Testes: vetores fixos SQL = TypeScript para v1, v2 e v3, adulteração de `report_id`, v2 lido como v3 e o inverso, migração sobre cadeia com eventos v1 e v2, `db:verify-integrity`/`db:verify-anchors` depois da migration.

## 4. Eventos, permissões e funções

### 4.1 Mapeamento ação → permissão (`moderation_action_permission`, única fonte)
`approve → community.publish`; `restore → community.restore`; `suspend → community.suspend`; `archive → community.archive`; `report_action`, `report_dismiss → report.resolve`; `record_verification → verification.record`; `reject → NULL` (D22). Ações novas em `moderation_events_action_valid`: `report_action`, `report_dismiss`.

### 4.2 Funções
Todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último, `lock_timeout` curto, `EXECUTE` só para `megagrupos_app_admin`, primeiro parâmetro `p_token_hash bytea`, **nenhum parâmetro de identidade, papel ou escopo**. Os três esqueletos da S1 (`moderation_resolve_report(text, …)`, `moderation_change_community_status(text, …)`, `moderation_record_verification(text, …)`) são removidos na mesma migration. Erros tipados (`MG001` não encontrada, `MG002` estado/decisão já tomada, `MG003` adulto não suportado, `MG010` sem categoria primária, `MG011` sintética, `MG012` transição não permitida, `MG014` idade não confirmada, `MG015` verificação inválida, `MG016` categorias mudaram (repetir), `MG017` denúncia grave aberta).

1. `moderation_list_reports(p_token_hash, p_after, p_limit)`, `moderation_get_report(p_token_hash, p_id)`: `report.resolve`; só denúncias `open`/`reviewing` **não graves** de comunidade `general`. Retorno limitado (seção 7).
2. `moderation_resolve_report(p_token_hash, p_report_id, p_outcome, p_note)`: `report.resolve`; `outcome ∈ {actioned, dismissed}`; `status`, `resolved_at`, `resolution_note` (até 500) e `reviewed_by` na **mesma** atualização (a denúncia resolvida é imutável pela 0005); evento `report_action`/`report_dismiss`. **Não suspende.** A suspensão é uma segunda chamada, a `moderation_suspend_community`, que exige `community.suspend` por si (uma denúncia `actioned` sem suspensão é uma decisão válida; suspensão sem denúncia também). Isso elimina o parâmetro `p_suspend` da revisão 1.
3. `moderation_publish_community(p_token_hash, p_community_id)`: seção 8.
4. `moderation_suspend_community(p_token_hash, p_community_id, p_reason)`, `moderation_restore_community(p_token_hash, p_community_id)`, `moderation_archive_community(p_token_hash, p_community_id, p_reason)`: permissão própria cada; `p_reason` de lista fechada (`suspend`: `policy_violation`, `adult_content`, `illegal_content`, `spam`, `invalid_link`, `inactive`, `owner_request`, `other`; `archive`: `inactive`, `owner_request`, `policy_violation`, `other`; `restore`: sem motivo). `archived → pending` e `rejected → pending` continuam sem função.
5. `moderation_record_verification(p_token_hash, p_community_id, p_outcome, p_evidence)`: seção 5.
6. `moderation_audit_events` (0010) passa a incluir eventos de denúncia, com os mesmos limites e o mesmo log mínimo.

Escopo e idade são **derivados do recurso real**, sob lock: comunidade pelo próprio `age_rating`; denúncia pela comunidade denunciada; qualquer valor diferente de `general` é recusado (`42501`/`MG003`).

## 5. Verificações (`verification.record`)

### 5.1 O que o banco já faz (0005) e o que a 0011 depende dele
`verification_logs` é só de inserção (`verification_logs_append_only`, sem `TRUNCATE`); `verification_logs_check_date` (BEFORE INSERT) recusa `checked_at` no futuro; `verification_logs_z1_authorization` (BEFORE INSERT, 0009) exige uma autorização aberta com o mesmo `payload_hash` (que inclui `outcome`, `method`, `evidence_summary` e `checked_at` em microssegundos); `verification_logs_sync_community` (AFTER INSERT) **atualiza `communities.verification_status` e `last_verified_at`** quando `outcome IN ('active','invalid')` **e** `last_verified_at IS NULL OR last_verified_at < NEW.checked_at` (estritamente mais novo). `unknown` e `error` ficam só no log e não alteram a comunidade. Essa atualização **não** toca `status` nem `age_rating`, logo não gera linha em `community_change_pending` nem exige evento de moderação.

### 5.2 Contrato da função
- **Ordem e locks.** A função trava a comunidade (`FOR NO KEY UPDATE`, que não bloqueia a entrada de denúncias pela FK) **antes** de qualquer outra coisa, depois abre a autorização e só então lê `clock_timestamp()` para `checked_at` e o insere no payload. Como o relógio é lido **depois** do lock e o lock vai até o commit, duas verificações da mesma comunidade se serializam e a segunda sempre tem `checked_at` maior: a ordenação por `checked_at` coincide com a ordem de commit, e nunca se retroage (o chamador não informa data).
- **Autoria.** A linha grava `actor_kind = 'human'`, `actor_id`, `actor_role`, `permission`, `second_actor_id` (nulo) e `authorization_id` (UNIQUE) pelo trigger z1; `method` humano é sempre `manual` (`format_check` é automático e recusado); `outcome` aceito: `active`, `invalid`, `unknown`; `evidence_summary` até 280 caracteres, tratado como dado.
- **Limite declarado.** Linhas de `verification_logs` **não entram na cadeia de hash** de `moderation_events` (como na 0009); a prova de autoria é a autorização consumida, e `db:verify-integrity` já confere que cada autorização `verification_logs` tem exatamente uma linha. A 0011 não muda isso.
- **Estados aceitos da comunidade:** `pending`, `published`, `suspended`, general, não sintética.
- **Privilégios mínimos do definidor** (sem fixture nos testes): `INSERT` em `verification_logs` (colunas de dados), `SELECT(id, status, age_rating, last_verified_at, is_synthetic)` e `UPDATE(verification_status, last_verified_at)` em `communities` (o trigger roda como o definidor).
- **Testes de concorrência:** duas verificações simultâneas (ordem por `checked_at`, `last_verified_at` final = a mais nova); verificação durante suspensão; verificação durante publicação; `checked_at` igual não sobrescreve; `unknown`/`error` não alteram a comunidade; revogação de papel durante a verificação; tentativa de `UPDATE communities SET verification_status` direto por `app_admin`/`app_public` e pelo próprio definidor fora da função; nenhuma linha em `community_change_pending`.

## 6. Suspensão preventiva × resolução de denúncia grave (D20)

`moderation_suspend_community` e `moderation_resolve_report` são operações independentes. **A suspensão nunca altera nada de denúncia, evidência ou retenção:**
- não recebe `report_id`, não escreve em `reports` (nem `status`, `resolved_at`, `resolution_note`, `reviewed_by`, `legal_hold`, `reporter_contact`), não grava evento de denúncia, não consome autorização de denúncia;
- não apaga nem altera `reports`, `verification_logs`, `moderation_events`, `submissions` ou `community_categories` (FKs `RESTRICT`); a comunidade suspensa continua existindo com todo o histórico;
- não libera `legal_hold` (a 0005 já bloqueia; a 0011 não tem função para isso, que é a 0012) e não reinicia o relógio de retenção do contato;
- uma denúncia grave continua `open`/`reviewing` sob `legal_hold` até a decisão futura; suspender a comunidade denunciada é a única ação possível pelo caminho geral e é permitida **mesmo com** denúncia grave aberta (é a medida preventiva).
**Salvaguardas na direção oposta:** publicar e restaurar são **recusados** (`MG017`) enquanto houver denúncia grave `open`/`reviewing` sobre a comunidade, para que um moderador geral não recoloque no ar conteúdo sob alegação grave. Arquivar é permitido (preserva todos os dados).
**Testes:** (a) suspender comunidade com denúncia grave aberta: `reports` idêntica byte a byte (`legal_hold`, contato, status, `xmin` da linha inalterado), nenhum evento de denúncia, nenhum acesso do definidor a `reporter_contact`; (b) suspender, restaurar e arquivar não alteram `verification_logs`/`moderation_events` existentes; (c) publicar/restaurar com denúncia grave aberta falha com `MG017` e nada muda; (d) a tentativa de resolver denúncia grave por `report.resolve` falha e a denúncia permanece; (e) `report.resolve.grave` continua `reserved` e sem função; (f) a suspensão é possível por quem só tem `community.suspend`; (g) resolução de denúncia geral não suspende nada.

## 7. `reports.details` e privacidade

`details`, `reporter_contact` e `resolution_note` são **texto livre de terceiros**, potencialmente pessoal e não confiável (pode conter dados pessoais, links maliciosos ou instruções dirigidas a quem lê). Regras:
- **Fila (`moderation_list_reports`) nunca devolve `details`**, `reporter_contact` nem `resolution_note`: só `id`, motivo, estado, `created_at` e dados públicos da comunidade (id, slug, título).
- **Detalhe (`moderation_get_report`) devolve `details` truncado a 300 caracteres**, com caracteres de controle removidos e um indicador `details_truncated`; **nunca** devolve `reporter_contact`. O definidor tem `SELECT(details)` mas **nenhum** privilégio em `reporter_contact`.
- Denúncias graves nunca passam por essas funções (D20); logo seus `details` (que podem descrever conteúdo ilegal) não circulam na 0011.
- Nenhuma mensagem de erro (`RAISE`), `auth_events`, evento de moderação ou saída de `moderation_audit_events` contém `details`, contato ou nota; o log de leitura da fila não é gravado (limite da 0010).
- O serviço TypeScript tipa o campo como texto não confiável; a interface futura o exibe como texto puro (sem HTML, sem autolink, sem pré-visualização) e nunca o registra em log.
**Testes de privacidade:** (1) com `details`/contato canário (e-mail, número, `@usuario`, `javascript:` e uma instrução textual), a serialização da fila não contém nenhum; (2) o detalhe trunca `details` de 1000 caracteres em 300 e remove controles; (3) `has_column_privilege` do definidor em `reporter_contact` é falso; (4) `app_admin` e `app_public` não leem `reports` por nenhuma via; (5) `auth_events` e `moderation_audit_events` após leitura/resolução não contêm o canário; (6) erros de todas as funções não interpolam `details`; (7) `purge_reporter_contacts` continua funcionando e respeitando `legal_hold`.

## 8. Publicar: pré-requisitos exatos e efeitos

`moderation_publish_community` (e `moderation_restore_community`, com `suspended` no lugar de `pending`) só prossegue se **todos** os itens forem verdadeiros, lidos **sob lock** na ordem da seção 9; qualquer falha recusa sem escrever nada:
1. `status = 'pending'` (restaurar: `suspended`), senão `MG012`; a transição é a da 0005 (`community_status_transition_allowed`).
2. `age_rating = 'general'` e `is_synthetic = false` (`MG003`/`MG011`); o escopo é derivado daqui, nunca do chamador.
3. `age_rating_reviewed_at IS NOT NULL` (`MG014`, D24); a função **não** preenche esse campo.
4. **Exatamente uma** categoria primária e pelo menos uma categoria; **toda** categoria ligada existe com `age_scope = 'general'` (`MG010`/`MG004`-equivalente), conferido com as categorias travadas `FOR SHARE` (a FK não basta, lição do PR #24). O check de commit da 0010 (`assert_published_has_one_primary`) continua como defesa final.
5. `verification_status <> 'invalid'` (`MG015`, D25).
6. nenhuma denúncia grave `open`/`reviewing` sobre a comunidade (`MG017`).
7. `published_at`: preenchido com `clock_timestamp()` apenas na **primeira** publicação; restaurar preserva o valor existente (a constraint só exige não nulo).
`UPDATE communities SET status = 'published' [, published_at = …]`: o trigger da 0005 grava a linha pendente, o evento `approve` (permissão `community.publish`) a consome, e o `COMMIT` falha se faltar evento. `index_policy`, slug, categorias e contagens não mudam.

**Efeito público e cache.** A publicação é só uma gravação no banco: as páginas públicas leem as visões `public_*` (`status = 'published' AND age_rating = 'general' AND NOT is_synthetic`). Hoje o site só tem a página inicial, `robots` e `sitemap`, sem rotas de comunidade nem camada de cache própria. **Não há garantia de que uma publicação, suspensão ou arquivamento fique imediatamente visível** (ou deixe de estar) em nenhuma página, no `sitemap`, em caches de CDN/navegador ou em buscadores: isso depende da política de cache e revalidação das rotas futuras, que **não** fazem parte da 0011 nem da S4, e nenhum código de revalidação é criado. Requisito registrado para a etapa de rotas: a revalidação de remoção (suspensão/arquivamento) precisa ter tempo máximo de obsolescência definido e testado antes de qualquer ativação real. Custo: uma gravação encadeada por decisão (lock da cadeia, `lock_timeout` curto); nenhum efeito em leituras públicas, URLs ou desempenho.

## 9. Ordem de locks única e testes adversariais

**Ordem global, válida para todas as funções da 0010 e da 0011** (a 0010 já cumpre o trecho que lhe cabe):

`users → sessions → role_assignments` (dentro de `auth_authorize_detail`) → `submissions` → `reports` → `categories` (`FOR SHARE`, em ordem de id) → `communities` (`FOR NO KEY UPDATE`) → `community_categories` → `moderation_authorizations` → `community_change_pending` / `submission_change_pending` / `report_change_pending` → `verification_logs` → `moderation_chain_head`.

Regras que tornam a ordem aplicável: (i) **categorias antes da comunidade** em publicar/restaurar, exatamente como a 0010 já faz em aprovar (qualquer operação futura que reclassifique categoria trava a categoria primeiro e depois as comunidades, no mesmo sentido); (ii) como o conjunto de categorias de uma comunidade só é conhecido lendo-a, a função lê os ids **sem lock**, trava as categorias em ordem de id, trava a comunidade e **relê** o conjunto: se mudou, aborta com `MG016` (a transação inteira é desfeita e o cliente repete), nunca trava categoria fora de ordem; (iii) suspender, arquivar e verificar travam só a comunidade; resolver denúncia trava a denúncia e, se for o caso, nada mais (a suspensão é outra transação); (iv) as funções tomam os locks na ordem **mesmo quando vão recusar** (sem atalho que inverta a ordem); (v) `FOR NO KEY UPDATE` em vez de `FOR UPDATE` para não bloquear a FK de denúncias novas; o check de commit da 0003 já usa `FOR UPDATE` e é aceito.

**Testes adversariais (duas ou mais conexões reais, sem fixture de privilégio, sem `40P01`, cadeia verificada ao final):** (a) publicar × reclassificação de categoria, nas duas ordens (o timeout em `55P03` de quem chega depois; a aprovação vê o `age_scope` novo e recusa); (b) publicar × alteração do conjunto de categorias por fixture estrutural (`MG016`, sem lock fora de ordem); (c) duas publicações da mesma comunidade; (d) publicar × suspender; restaurar × arquivar; (e) suspender × verificar; duas verificações; (f) resolver denúncia × suspensão da mesma comunidade; duas resoluções da mesma denúncia; (g) **entrada de denúncia pública (INSERT em `reports`) durante suspensão e publicação** (não pode bloquear nem causar deadlock); (h) revogação de papel durante cada decisão (espera e depois recusa); (i) revogação de sessão e desativação do usuário durante a decisão; (j) 6+ moderadores em paralelo sobre comunidades e categorias compartilhadas, com leituras de auditoria no meio; (k) varredura estática do corpo de cada função verificando a sequência de tabelas travadas contra a ordem acima.

## 10. Compatibilidade com 0005, 0009 e 0010 (conferida contra o código)

| Elemento | Situação | O que a 0011 faz |
|---|---|---|
| `moderation_events_action_valid` (0010) | lista fechada | substituída, acrescentando `report_action`, `report_dismiss` |
| `moderation_events_targets` (0010) | ramos: submissão; demais = `submission_id IS NULL` e 1 de comunidade/categoria | novo ramo: denúncia ⇒ `report_id` e `community_id` (a denunciada) não nulos, `category_id`/`submission_id` nulos, `actor_kind = 'human'`; demais ações exigem `report_id IS NULL` |
| `moderation_authorizations_target` (0010) | `community` ou `submission` | acrescenta `report` com as ações de denúncia |
| `moderation_events_consume_change` (0005, WHEN: `approve, reject, suspend, restore, archive, reclassify_age` com `community_id`) | só ações de comunidade | **inalterado**; `report_action`/`report_dismiss` não estão na lista e portanto não o disparam, ainda que carreguem `community_id` |
| `communities_track_changes`/`community_change_pending` (0005) | roda como invocador; o definidor da 0009 só tem `SELECT` | **a 0011 precisa conceder ao definidor** `INSERT(community_id, kind, from_value, to_value)`, `DELETE` (linhas de transações antigas) e `UPDATE(matched)` em `community_change_pending`, **provados nos testes sem os GRANTs de fixture da 0009** (que hoje mascaram essa lacuna) |
| `community_change_pending_settle` (0009) | `SECURITY DEFINER` | inalterada |
| `moderation_action_for_change` (0005) | `(pending,published)→approve`, `(suspended,published)→restore`, `(published,suspended)→suspend`, … | inalterada; D21 limita as funções, não a regra do banco |
| `moderation_events_consume_authorization` (0010) | ramos comunidade e submissão | novo ramo `report` (`target_kind='report'`, vínculo com `report_change_pending`, `report_id` e `community_id` coerentes com a linha da denúncia); ramo de comunidade só aceita `report_id IS NULL` |
| `moderation_open_authorization` (0010) | alvos `community`/`submission` | aceita `report`; escopo derivado da comunidade da denúncia; exige denúncia `open`/`reviewing` e não grave |
| `reports_guard_update` (0005) | transições; denúncia resolvida imutável; `legal_hold` não cai | inalterado; a função grava tudo na mesma atualização |
| `record_reviewer_guard` (0009) | aceita `reviewed_by` sob autorização do mesmo usuário e txid, com `report.resolve` na lista | inalterado; a autorização é aberta **antes** do `UPDATE` |
| `reports_assign_legal_hold`, `reports_born_open` (0005/0006) | na inserção pública | inalterados; a 0011 não insere denúncias |
| `verification_logs_*` (0005/0009) | `check_date` < `z1_authorization` (ordem alfabética) < AFTER `sync_community` | inalterados; função usa `clock_timestamp()` já lido |
| `communities_adult_guard` (0009/0010) | recusa adulto e INSERT não-`pending` do definidor | inalterado; só dispara em `INSERT`/`UPDATE OF age_rating` |
| `communities_published_has_*` (0001) | `published_at` e `age_rating_reviewed_at` não nulos; sintética nunca publicada | respeitados; D24 |
| Triggers BEFORE INSERT de `moderation_events` | `consume_change`, `z1_authorization`, `z2_chain` | **mesma lista e ordem** (`EXPECTED_EVENT_TRIGGERS`); o vínculo de denúncia mora dentro de `z1`, como o de submissão |
| `moderation_chain_head` (0009/0010) | `v2_from` imutável | ganha `v3_from` com as mesmas guardas |
| `SUPPORTED_AUTHORIZATION_TARGETS` (TS) | `["community","submission"]` | `["community","submission","report"]`; `DEFERRED_…` vazio; teste de contrato atualizado |
| `PERMISSIONS` (TS) e catálogo | 12 nomes | `community.publish` entra nos dois (teste de igualdade); `INSERT` como `reserved` é aceito por `check_rbac_permission_change`, depois `UPDATE` para `enabled` na mesma migration; mapeamento só para `moderator_general`, escopo `general`; matriz `admin`/`auditor` sem moderação inalterada; **conferir por teste** que a inserção de linha de matriz é aceita pelos guards de catálogo |
| `db:verify-integrity` | autoria de eventos humanos por `target_id`/`target_kind` | estendido para `report` (como a 0010 fez para `submission`); lista de triggers inalterada |
| Manifesto, testes de privilégio, `migrations.test.ts` | listas de tabelas/funções | atualizados (`report_change_pending`, novas funções, esqueletos removidos); manifesto regenerado |

## 11. Vínculo com a transição real de denúncia

Tabela nova `report_change_pending` (mesmo molde de `submission_change_pending`, sem `DELETE`/`TRUNCATE`, só triggers escrevem, uma linha por mudança de `status` da denúncia, `UNIQUE (report_id)`): o trigger de `reports` grava a linha **somente** quando `current_user = megagrupos_definer`; o evento `report_action`/`report_dismiss` consome exatamente uma linha não casada da mesma transação com os mesmos `from`/`to`; uma linha sem evento derruba o `COMMIT` (verificação adiada, `SECURITY DEFINER`). Mudanças de outros papéis (fixtures, operador) não são rastreadas e nunca carregam evento humano. Testes: evento sem transição, transição sem evento, evento duplicado, divergente, `ROLLBACK`, `ROLLBACK TO SAVEPOINT`, forja por `app_admin`/`app_public`/definidor/dono. As publicações e demais mudanças de comunidade usam o vínculo da 0005/0009 já existente.

## 12. Serviços, testes e regressões

Serviços: ampliar `src/services/moderation.ts` (só chama as funções com o hash do token e traduz `MG0xx`; sem parâmetro de ator; `details` tipado como texto não confiável); helpers estruturais continuam só em `tests/fixtures/`; arquitetura: nada em `src/` faz `UPDATE reports`/`communities`/`verification_logs` fora de `moderation.ts` e da migração.
Testes obrigatórios (banco descartável, papéis reais, dados sintéticos, **sem GRANT de fixture** para o que a migration deve conceder): matriz de privilégios por função (só `app_admin` executa; definidor sem `reporter_contact`); autorização (token ruim, sessão expirada/revogada, usuário desativado, papel errado, permissão `reserved` — `report.resolve.grave`, `age.*` —, escopo adulto); falsificação (escrita direta, evento forjado, autorização de outro alvo/tipo, replay, `reviewed_by` falso, `report_id` adulterado na cadeia); vínculo transição↔evento para denúncia e comunidade; decisões (publicar com e sem cada pré-requisito da seção 8, sintética, adulta, já publicada; transições permitidas e proibidas; resolução sem suspensão; denúncia grave recusada); seções 5, 6, 7 e 9; cadeia v3; regressões S1 a S4 inalteradas, E2E público inalterado, manifesto regenerado, `pnpm validate` completo e CI (`validate`, `integration`) verdes.

## 13. Riscos e limites

- Publicar é a primeira ação que torna conteúdo visível ao público; por isso exige tudo da seção 8 e evento encadeado. Pelo D24 ela só se completa após a 0012; a ativação real continua condicionada às condições de S2 a S4 (pessoas e papéis reais, custódia de tokens, `pg_hba`, monitoramento, ensaio de restauração, âncoras).
- Verificações ficam fora da cadeia de hash (seção 5.2).
- Linhas de `report_change_pending` nunca são apagadas (uma por decisão): volume proporcional às denúncias decididas.
- `record_reviewer_guard` aceita qualquer autorização de revisão do mesmo usuário na mesma transação; a função abre a autorização específica antes do `UPDATE`, e o evento só é aceito com a autorização do alvo certo.
- D17 (`audit.read` com reautenticação) e o limite do log de leitura sob `ROLLBACK` seguem pendentes.
- Sem efeito imediato garantido em páginas, `sitemap`, CDN ou buscadores (seção 8).

## 14. Faseamento e restrições

Uma migration aditiva (`0011_s4_catalog_decisions`), compatível com a 0010, em PR próprio com auditoria independente; **nunca aplicada a banco persistente**; sem deploy; sem credenciais, operadores ou usuários reais; sem dependências novas; sem 0012 nem S5; Adultos (+18) desativado; SEO, URLs públicas e desempenho preservados. A implementação só começa após a aprovação desta revisão e a decisão de D24 e D25.
