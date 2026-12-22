# S4, migration 0011: proposta técnica (revisão 3)

Status: **proposta documental, nada implementado.** Base: `main` em `f938a53` (0010 integrada). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 4 e 7), `docs/STAGE-5-S4-0010-PROPOSAL.md`, contrato de extensão em `docs/DATABASE.md` e as lições da auditoria do PR #24 (bloqueio explícito de linhas dependentes, vínculo entre evento e transição real, helpers estruturais fora de `src/`, nenhum privilégio "emprestado" por fixture nos testes de privilégio).

**Revisão 3** incorpora a auditoria do PR #25 sobre a revisão 2: D24 e D25 **aprovadas** (seção 2) e o ajuste obrigatório, um **protocolo transacional contra a corrida entre publicação/restauração e a entrada de denúncia grave** (seção 8.1), com a confirmação de que cada pré-requisito permanece válido até o `COMMIT` (seção 8.2), as consequências na ordem de locks (seção 9) e na compatibilidade (seção 10). Nada mais mudou de escopo.

**Revisão 2** incorporou as decisões D18 a D23 ratificadas e as sete correções da auditoria do PR #25: (1) ordem de locks única, com testes adversariais; (2) `verification_logs_sync_community` documentado; (3) suspensão preventiva separada da resolução de denúncia grave; (4) pré-requisitos exatos de `community.publish` e efeitos de cache; (5) `reports.details` como texto não confiável, com retorno limitado e testes de privacidade; (6) conferência de compatibilidade com 0005, 0009 e 0010 (seção 10); (7) somente documentos. Ao conferir os pré-requisitos apareceu **uma consequência decidida depois (D24, aprovada na revisão 3)**: a publicação exige `age_rating_reviewed_at`, que só `age.confirm` (0012, duas pessoas) preenche.

## 1. Objetivo e escopo

A 0011 entrega as **decisões de catálogo** sobre comunidades e denúncias gerais, mais o registro de verificações, como operações humanas autorizadas, de uso único e (exceto verificações, ver 5.2) encadeadas, no padrão da 0010:

| Item | Permissão | Efeito |
|---|---|---|
| Publicar comunidade | `community.publish` (**nova**, nasce `reserved`; **sensível, `reauth_seconds = 600`**, ver alteração de D19 abaixo) | `pending → published` (ação de banco `approve`) |
| Suspender | `community.suspend` | `published → suspended` |
| Restaurar | `community.restore` | **somente** `suspended → published` (D21) |
| Arquivar | `community.archive` | `published → archived`, `suspended → archived` |
| Denúncias gerais | `report.resolve` | listar, ver, resolver (`actioned`/`dismissed`); suspensão opcional é **outra** operação autorizada (4.2) |
| Verificação | `verification.record` | linha em `verification_logs` com autoria |

Permanecem `reserved`, sem função: `report.resolve.grave` (D20), `age.confirm`, `age.reclassify`, `legal_hold.release`, `recovery.approve`, `moderator_adult`. **Nenhuma função aceita escopo adulto.** Fora de escopo: segunda aprovação (0012), S5, rotas, Server Actions, revalidação de cache e qualquer mudança em páginas públicas, URLs, `sitemap` ou metadados. A aprovação desta proposta **não autoriza ativação real** (D23).

## 2. Decisões

**Ratificadas pelo proprietário (auditoria do PR #25):**
- **D18** cadeia **v3** com `report_id`, preservando a verificação de v1 e v2.
- **D19** nova permissão `community.publish`, distinta de `community.restore`. **Alteração formal (auditoria do PR #26):** a permissão é `sensitive = true` com `reauth_seconds = 600` (a proposta original não fixava janela). Política mais conservadora, mantida pelo proprietário: sem reautenticação nos últimos 600 s a publicação é recusada (`42501`, sem escrita); `community.restore`, `community.suspend`, `community.archive`, `report.resolve` e `verification.record` seguem com a janela própria do catálogo (testes em `tests/integration/catalog-decisions.test.ts`).
- **D20** resolução de denúncias **graves** fora da 0011, sem enfraquecer `legal_hold`; suspensão preventiva de comunidade geral continua possível por `community.suspend` (seção 6).
- **D21** `restore` só para `suspended → published`.
- **D22** `reject` de comunidade sem caminho humano.
- **D23** seis permissões habilitadas na mesma 0011 (`community.publish`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `verification.record`), com testes e privilégios separados por permissão; sem ativação real.

**Ratificadas na auditoria da revisão 2 (PR #25):**
- **D24 — aprovada.** A 0011 **não** preenche `age_rating_reviewed_at` (constraint `communities_published_has_reviewed_age_rating`, 0001); só `age.confirm` (ação `confirm_age_rating`, duas pessoas, 0012) o preenche. `moderation_publish_community` e `moderation_restore_community` recusam com `MG014` toda comunidade sem confirmação etária; a publicação humana de ponta a ponta só passa a funcionar após a 0012. A aprovação por duas pessoas **não é contornada** por nenhum caminho da 0011. A 0011 é testada com comunidades cujo `age_rating_reviewed_at` é semeado pela fixture (superusuário, banco descartável), e há teste de que a função nunca escreve o campo.
- **D25 — aprovada.** Publicar e restaurar aceitam `verification_status` `unknown` ou `active`; `invalid` recusa com `MG015`.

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
6. nenhuma denúncia grave `open`/`reviewing` sobre a comunidade (`MG017`), **com o protocolo da seção 8.1** (uma consulta simples não basta).
7. `published_at`: preenchido com `clock_timestamp()` apenas na **primeira** publicação; restaurar preserva o valor existente (a constraint só exige não nulo).
`UPDATE communities SET status = 'published' [, published_at = …]`: o trigger da 0005 grava a linha pendente, o evento `approve` (permissão `community.publish`) a consome, e o `COMMIT` falha se faltar evento. `index_policy`, slug, categorias e contagens não mudam.

### 8.1 Protocolo contra a corrida com denúncia grave

**Problema.** Publicar/restaurar verifica "não há denúncia grave aberta" e depois comita. Se uma denúncia grave entrar e comitar entre a verificação e o `COMMIT`, a comunidade fica publicada com a denúncia aberta, e nenhum dos dois `COMMIT` percebe o outro (cada um vê o outro ainda não comitado).

**Mecanismo: o lock da própria chave estrangeira.** `reports.community_id` referencia `communities` (0004). Todo `INSERT` em `reports` (de qualquer origem: a futura função pública da S6, fixture, operador) toma **automaticamente `FOR KEY SHARE`** na linha da comunidade ao verificar a FK. `FOR UPDATE` **conflita** com `FOR KEY SHARE`; `FOR NO KEY UPDATE` não conflita. Logo, o protocolo não depende de a função de entrada de denúncias ser escrita corretamente:

**Lado da publicação/restauração** (único caso em que a 0011 usa `FOR UPDATE` na comunidade; suspender, arquivar e verificar continuam em `FOR NO KEY UPDATE` e **não** bloqueiam a entrada de denúncias):
1. a função exige `transaction_isolation = 'read committed'` e recusa outro nível (`MG018`), porque em `REPEATABLE READ` o snapshot congelado não enxergaria denúncias comitadas depois;
2. trava as categorias `FOR SHARE` (ordem de id) e relê o conjunto (seção 9);
3. `SELECT … FROM communities WHERE id = … FOR UPDATE`, **comando separado**: se uma denúncia está sendo inserida e ainda não comitou, esta instrução **espera** o fim dela (`COMMIT` ou `ROLLBACK`), com `lock_timeout` curto (5 s; `55P03` vira o erro de serviço "ocupado, repita");
4. só **depois** do lock, em instruções novas (em `READ COMMITTED` cada instrução toma um snapshot novo, que já inclui o que comitou durante a espera), lê o estado da comunidade e consulta as denúncias graves `open`/`reviewing` (`reason IN ('illegal','minors','non_consensual_intimate')` **ou** `legal_hold`);
5. segura o lock até o `COMMIT`: qualquer `INSERT` de denúncia que chegue depois **espera** a publicação terminar.

**Lado da entrada de denúncia** (contrato para a futura função pública da S6; a 0011 não a cria): `READ COMMITTED`; primeira instrução `SELECT 1 FROM communities WHERE id = … FOR KEY SHARE` (torna explícito o lock que a FK tomaria de qualquer forma, antes de qualquer outro) e só então o `INSERT`; `lock_timeout` ≤ 3 s com resposta genérica "tente de novo" (a denúncia **nunca** é descartada em silêncio); nenhum outro lock (sem `reports` existentes, sem categorias). Um `INSERT` de linha **nova** não é aquisição de lock para a ordem global: ninguém mais consegue enxergar nem esperar essa linha.

**Sem inversão da ordem global.** O inserente segura apenas `communities (KEY SHARE)` e cria uma linha nova; não pede nenhum lock que a ordem coloque antes. Quem publica pede `categories → communities` e nunca espera por `reports`. Não há ciclo possível: o inserente, enquanto espera `FOR UPDATE`, não segura nada de que a publicação precise além do próprio `KEY SHARE`, e a publicação só espera o `COMMIT` dele, que não depende de mais nada.

**Resultados permitidos.**
| Quem começa | Desfecho |
|---|---|
| Denúncia grave primeiro, ainda não comitada | publicação espera; se a denúncia **comita** → `MG017`, comunidade segue `pending`/`suspended`, nenhum evento; se **faz `ROLLBACK`** → publicação prossegue e comita |
| Denúncia grave comitada antes do lock | `MG017` imediato |
| Publicação primeiro (lock tomado) | a denúncia espera; ao `COMMIT` da publicação a denúncia é inserida **depois**, sobre comunidade publicada (ordem serial válida: o tratamento é a suspensão preventiva humana, seção 6); se a publicação faz `ROLLBACK`, a denúncia entra sobre comunidade não publicada |
| Estouro de `lock_timeout` de qualquer lado | erro `55P03`, nada gravado, repetir |
**Proibido:** comunidade publicada pela função cujo `COMMIT` seja posterior ao `COMMIT` de uma denúncia grave aberta que a função não tenha visto; e qualquer `40P01`.

**Defesa em profundidade (não substitui o protocolo).** Um trigger de restrição `communities_publish_prerequisites` (`DEFERRABLE INITIALLY DEFERRED`, `AFTER UPDATE OF status`, `WHEN` a nova situação é `published` e a antiga não, `SECURITY DEFINER`) roda no `COMMIT` **somente** quando a transação tem uma autorização consumida de `community.publish`/`community.restore` para aquela comunidade (caminho humano); reavalia, em instruções novas, os itens 2 a 6 da seção 8 e falha com `23514` (`communities_publish_prerequisites`) se algum deixou de valer. Mudanças estruturais de status (fixtures, operador) não são afetadas.

**Testes de concorrência (conexões reais, banco descartável, sem GRANT de fixture, `lock_timeout` curto no lado que espera):**
1. *Direção A:* conexão 1 inicia `BEGIN` e insere denúncia grave (sem comitar); conexão 2 chama publicar e **não retorna** em 500 ms; (a) conexão 1 `COMMIT` → publicar retorna `MG017`, status inalterado, zero eventos; (b) repetir com `ROLLBACK` → publicar tem sucesso, um evento, cadeia verificada.
2. *Direção B:* conexão 1 executa publicar sem comitar; conexão 2 tenta inserir denúncia grave e **não retorna** em 500 ms; após `COMMIT` da 1, a denúncia entra, a comunidade está `published` e a denúncia `open`; repetir com `ROLLBACK` → comunidade `pending`, denúncia inserida.
3. As mesmas duas direções para **restaurar** (`suspended → published`).
4. Denúncia **não** grave concorrente: não impede a publicação e nunca causa `MG017`.
5. Insert por três origens: função de teste que segue o contrato do lado da denúncia, `INSERT` direto do dono e `INSERT` por superusuário; todas se comportam igual (prova de que o protocolo é da FK, não da função).
6. Estresse: 200 rodadas com um publicador e um ou dois inseridores iniciados juntos, com atrasos aleatórios; em cada rodada o publicador executa, **dentro da mesma transação, logo antes do `COMMIT`**, uma contagem de denúncias graves visíveis, que tem de ser zero sempre que a publicação comita; estados finais só podem ser os da tabela acima; `40P01` = falha; `55P03` aceito só quando o teste o provoca; cadeia verificada ao final.
7. Isolamento: publicar em `REPEATABLE READ` e `SERIALIZABLE` recusa com `MG018` e não grava nada.
8. Denúncia grave que **já existe** quando a comunidade está `suspended`: restaurar recusa (`MG017`); suspensão e arquivamento seguem possíveis.
9. Revogação de papel e encerramento de sessão do moderador durante a espera do lock: ao liberar, a função recusa (`42501`) e nada é publicado.
10. Confirmação do trigger de defesa: força-se (por fixture que viole o protocolo, por exemplo `UPDATE communities` com a autorização aberta, sem o lock da função) uma denúncia grave comitada entre a verificação e o `COMMIT`; o `COMMIT` falha com `communities_publish_prerequisites`.

### 8.2 Cada pré-requisito continua válido até o `COMMIT`

| # | Pré-requisito | O que o mantém até o `COMMIT` | Defesa final |
|---|---|---|---|
| 1 | estado `pending`/`suspended` | lock da linha da comunidade (`FOR UPDATE`) desde o início | `community_change_pending` + evento obrigatório (0005); trigger de defesa |
| 2 | `general` e não sintética | mesmo lock (qualquer `UPDATE` da linha conflita); a guarda de adulto da 0009 | constraints `communities_adult_only_synthetic`/`synthetic_never_published`; trigger de defesa |
| 3 | `age_rating_reviewed_at` não nulo (D24) | mesmo lock (só `age.confirm` altera, e tomaria o lock da comunidade) | constraint `communities_published_has_reviewed_age_rating` |
| 4 | categorias `general` | `FOR SHARE` nas categorias em ordem de id (a FK não basta, lição do PR #24; o FK composto (`category_id`, `age_rating`) do 0001 também tende a impedir reclassificar categoria já ligada, mas a 0011 não depende disso) | trigger de defesa |
| 5 | uma única primária | novas ligações: o `INSERT` em `community_categories` toma `KEY SHARE` da comunidade e **espera** o `FOR UPDATE`; remoção ou troca de primária: a verificação de commit da S1 (`assert_published_has_one_primary`) trava a comunidade `FOR UPDATE` e **reconta depois de esperar**, então quem comitar depois falha | os dois triggers deferidos da S1 e o de defesa |
| 6 | `verification_status <> 'invalid'` (D25) | a verificação humana trava a comunidade (`FOR NO KEY UPDATE`, conflita com `FOR UPDATE`); `UPDATE` direto também | trigger de defesa |
| 7 | sem denúncia grave aberta | protocolo da seção 8.1 (FK `KEY SHARE` × `FOR UPDATE`) | trigger de defesa |
| 8 | `published_at` | mesmo lock | constraint `communities_published_has_published_at` |

Limites declarados: (i) a reclassificação de `reports.reason` ou de `legal_hold` por escrita estrutural não toma lock da comunidade (não existe caminho humano; o motivo é fixado na inserção e a 0006 o liga ao `legal_hold`); o trigger de defesa reavalia no `COMMIT`; (ii) a troca de `category_id` de uma ligação existente por escrita estrutural não conflita com o lock da comunidade e é coberta apenas pela S1 e pelo trigger de defesa; qualquer função **futura** que altere categorias de comunidade deve tomar `FOR NO KEY UPDATE` da comunidade (que conflita com `FOR UPDATE`) e seguir a ordem da seção 9.

**Efeito público e cache.** A publicação é só uma gravação no banco: as páginas públicas leem as visões `public_*` (`status = 'published' AND age_rating = 'general' AND NOT is_synthetic`). Hoje o site só tem a página inicial, `robots` e `sitemap`, sem rotas de comunidade nem camada de cache própria. **Não há garantia de que uma publicação, suspensão ou arquivamento fique imediatamente visível** (ou deixe de estar) em nenhuma página, no `sitemap`, em caches de CDN/navegador ou em buscadores: isso depende da política de cache e revalidação das rotas futuras, que **não** fazem parte da 0011 nem da S4, e nenhum código de revalidação é criado. Requisito registrado para a etapa de rotas: a revalidação de remoção (suspensão/arquivamento) precisa ter tempo máximo de obsolescência definido e testado antes de qualquer ativação real. Custo: uma gravação encadeada por decisão (lock da cadeia, `lock_timeout` curto); nenhum efeito em leituras públicas, URLs ou desempenho.

## 9. Ordem de locks única e testes adversariais

**Ordem global, válida para todas as funções da 0010 e da 0011** (a 0010 já cumpre o trecho que lhe cabe):

`users → sessions → role_assignments` (dentro de `auth_authorize_detail`) → `submissions` → `reports` → `categories` (`FOR SHARE`, em ordem de id) → `communities` (`FOR NO KEY UPDATE`) → `community_categories` → `moderation_authorizations` → `community_change_pending` / `submission_change_pending` / `report_change_pending` → `verification_logs` → `moderation_chain_head`.

Regras que tornam a ordem aplicável: (i) **categorias antes da comunidade** em publicar/restaurar, exatamente como a 0010 já faz em aprovar (qualquer operação futura que reclassifique categoria trava a categoria primeiro e depois as comunidades, no mesmo sentido); (ii) como o conjunto de categorias de uma comunidade só é conhecido lendo-a, a função lê os ids **sem lock**, trava as categorias em ordem de id, trava a comunidade e **relê** o conjunto: se mudou, aborta com `MG016` (a transação inteira é desfeita e o cliente repete), nunca trava categoria fora de ordem; (iii) suspender, arquivar e verificar travam só a comunidade; resolver denúncia trava a denúncia e, se for o caso, nada mais (a suspensão é outra transação); (iv) as funções tomam os locks na ordem **mesmo quando vão recusar** (sem atalho que inverta a ordem); (v) **publicar e restaurar tomam `FOR UPDATE` na comunidade** (de propósito: é o lock que conflita com o `KEY SHARE` da FK de `reports` e fecha a corrida da seção 8.1); suspender, arquivar e verificar tomam `FOR NO KEY UPDATE` e não bloqueiam a entrada de denúncias; resolver denúncia trava a denúncia `FOR UPDATE` e a comunidade `FOR SHARE` (só leitura consistente do escopo); (vi) **a inserção de uma linha nova (denúncia) não conta como aquisição de lock** na ordem; o inserente só segura `communities (KEY SHARE)`, seção 8.1.

**Testes adversariais (duas ou mais conexões reais, sem fixture de privilégio, sem `40P01`, cadeia verificada ao final):** (a) publicar × reclassificação de categoria, nas duas ordens (o timeout em `55P03` de quem chega depois; a aprovação vê o `age_scope` novo e recusa); (b) publicar × alteração do conjunto de categorias por fixture estrutural (`MG016`, sem lock fora de ordem); (c) duas publicações da mesma comunidade; (d) publicar × suspender; restaurar × arquivar; (e) suspender × verificar; duas verificações; (f) resolver denúncia × suspensão da mesma comunidade; duas resoluções da mesma denúncia; (g) **entrada de denúncia (INSERT em `reports`) durante suspensão, arquivamento e verificação** (não bloqueia nem causa deadlock) e **durante publicação/restauração** (espera, resultados da tabela da seção 8.1, sem deadlock), nas duas direções, mais os testes 1 a 10 da seção 8.1; (h) revogação de papel durante cada decisão (espera e depois recusa); (i) revogação de sessão e desativação do usuário durante a decisão; (j) 6+ moderadores em paralelo sobre comunidades e categorias compartilhadas, com leituras de auditoria no meio; (k) varredura estática do corpo de cada função verificando a sequência de tabelas travadas contra a ordem acima.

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
| FK `reports.community_id → communities` (0004) e checks de grave (0006) | `KEY SHARE` automático em todo `INSERT` | usada como mecanismo do protocolo da seção 8.1; nenhuma mudança na tabela `reports` |
| `assert_published_has_one_primary`/triggers deferidos (S1, 0010) | `FOR UPDATE` + contagem no `COMMIT` | inalterados; o trigger novo `communities_publish_prerequisites` roda **além** deles (ordem alfabética dos triggers deferidos, sem dependência entre si) |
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
- Publicar e restaurar bloqueiam a entrada de denúncias (e a de ligações de categoria) daquela comunidade pelo tempo da transação (milissegundos); a função pública da S6 deve usar `lock_timeout` curto e responder "tente de novo". Uma denúncia grave comitada depois da publicação cai sobre comunidade publicada e exige suspensão preventiva humana (seção 6): o banco não suspende sozinho.
- Verificações ficam fora da cadeia de hash (seção 5.2).
- Linhas de `report_change_pending` nunca são apagadas (uma por decisão): volume proporcional às denúncias decididas.
- `record_reviewer_guard` aceita qualquer autorização de revisão do mesmo usuário na mesma transação; a função abre a autorização específica antes do `UPDATE`, e o evento só é aceito com a autorização do alvo certo.
- D17 (`audit.read` com reautenticação) e o limite do log de leitura sob `ROLLBACK` seguem pendentes.
- Sem efeito imediato garantido em páginas, `sitemap`, CDN ou buscadores (seção 8).

## 14. Faseamento e restrições

Uma migration aditiva (`0011_s4_catalog_decisions`), compatível com a 0010, em PR próprio com auditoria independente; **nunca aplicada a banco persistente**; sem deploy; sem credenciais, operadores ou usuários reais; sem dependências novas; sem 0012 nem S5; Adultos (+18) desativado; SEO, URLs públicas e desempenho preservados. A implementação só começa após a aprovação desta revisão 3 (D18 a D25 já decididas).
