# S4, migration 0010: proposta técnica (revisão 2)

Status: **proposta documental, nada implementado.** Base: `main` em `27314f0` (0009 integrada). Fonte: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, aprovada), seções 3.1, 3.2, 4 e 7; contrato de extensão em `docs/DATABASE.md` ("Contrato de extensão 0010/0011"). **Revisão 2** incorpora as decisões ratificadas do proprietário e três correções da auditoria do PR #23: (1) contrato de eventos que separa decisão sobre submissão de transição de comunidade (3.1); (2) log mínimo de leitura da auditoria em `auth_events` e correção do que se afirma sobre reautenticação (6); (3) a publicação (`pending → published`, ação `approve`) fica integralmente fora da 0010 (1, 3.1). Fora de escopo, mesmo depois desta proposta: 0011 (comunidades, denúncias, verificação), 0012 (duas pessoas), S5, Adultos (+18), qualquer deploy, qualquer migration em banco persistente, qualquer usuário, operador ou credencial real, novas dependências.

## 1. Objetivo e escopo

A 0010 entrega a **primeira operação humana real**, só para submissões, mais a leitura de auditoria, e corrige a pendência herdada da 0009:

| Item | Permissão | Efeito |
|---|---|---|
| Revisão (leitura da fila) | `submission.review` → `enabled` | lista e detalhe de submissões `received` |
| Decisão | `submission.approve` → `enabled` | aprovar (cria comunidade `pending`), rejeitar, marcar duplicada ou spam |
| Auditoria | `audit.read` → `enabled` | leitura paginada do histórico, só leitura de dados de negócio, com log mínimo em `auth_events` |
| Triggers de categoria primária | (sem permissão) | verificações de commit passam a rodar como definidor |

Continuam `reserved`, sem função: `community.*`, `report.*`, `verification.record`, `age.*`, `legal_hold.release`, `recovery.approve`, `moderator_adult`. Nenhuma função aceita escopo adulto. **Publicar** (`pending → published`, que no banco é a ação `approve` de comunidade) **não faz parte da 0010**: nem função, nem permissão, nem caminho humano (3.1, item 4); fica para a 0011. `community.restore` (`suspended → published`, `rejected`/`archived → pending`) também é 0011.

## 2. Correção dos triggers de categoria primária (pré-requisito)

**Problema (conhecido desde o PR #22).** `communities_published_one_primary` e `community_categories_published_one_primary` são `CONSTRAINT TRIGGER … DEFERRED`: rodam no COMMIT com os privilégios do login que comita (`app_admin`). `assert_published_has_one_primary` faz `SELECT … FOR UPDATE` em `communities` e conta `community_categories`; `app_admin` não tem `EXECUTE` nem privilégio de tabela, então **qualquer** operação que insira uma comunidade (inclusive `pending`) falharia no commit. Ficou mascarado na 0009 porque o teste ajusta isso como fixture.

**Correção.** Na própria 0010, sem mudar a regra:
1. `communities_check_primary()`, `community_categories_check_primary()` e `assert_published_has_one_primary(bigint)` passam a `SECURITY DEFINER`, dono `megagrupos_definer`, `SET search_path = pg_catalog, public, pg_temp` (corpo e erro `23514`/`communities_published_one_primary_category` idênticos). É o mesmo padrão já aplicado a `community_change_pending_settle` e aos checks da 0009.
2. Privilégios mínimos novos ao definidor: `SELECT` em `communities` e `community_categories`; `UPDATE (status)` em `communities` (o `FOR UPDATE` do check exige `UPDATE` em ao menos uma coluna; uma coluna basta e não concede escrita em mais nada). Nada para nenhum login.
3. `EXECUTE` das três funções continua sem `PUBLIC`; trigger não exige `EXECUTE` do comitante.

**Testes de regressão.** (a) a suíte `0003`/`0005` inalterada; (b) transação que insere comunidade `pending` e categorias por uma função real, comitada por um login `app_admin` real: sucesso; (c) publicar sem categoria primária por superusuário-fixture continua falhando em `23514`; (d) concorrência: duas transações alterando categorias da mesma comunidade serializam sem `40P01`; (e) a fixture de `authorship-chain.test.ts` que hoje faz esse ajuste é removida e o teste passa sem ela; (f) manifesto: as três funções aparecem como definer sem `EXECUTE` para logins.

## 3. Modelo de dados e contrato de eventos

### 3.1 Dois tipos de evento, nunca confundidos

No banco existente (0005/0009), `approve` e `reject` em `moderation_events` **já têm significado de comunidade**: `moderation_action_for_change` mapeia `pending → published` para `approve` e `pending → rejected` para `reject`, e o trigger `moderation_events_consume_change` (BEFORE INSERT, dispara para `community_id` não nulo e ação em `approve, reject, suspend, restore, archive, reclassify_age`) exige uma linha **não consumida** de `community_change_pending` da mesma transação, com ação e valores iguais. Criar uma comunidade `pending` não gera essa linha (só `UPDATE` de `status`/`age_rating` gera). Reutilizar `approve`/`reject` para a decisão sobre a submissão colidiria com isso. O contrato da 0010 é separar os dois tipos:

| | Evento de **transição de comunidade** (existente) | Evento de **decisão sobre submissão** (novo) |
|---|---|---|
| Ações | `approve`, `reject`, `suspend`, `restore`, `archive`, `reclassify_age`, `confirm_age_rating`, … | `submission_approve`, `submission_reject` (novas em `MODERATION_ACTIONS` e no CHECK `moderation_events_action_valid`) |
| `submission_id` | **obrigatoriamente nulo** | **obrigatório** |
| `community_id` | obrigatório | `submission_approve`: a comunidade criada (informativo); `submission_reject`: **nulo** |
| `category_id` | nulo | nulo |
| `consume_change` | **dispara** (inalterado) | **não dispara**: a lista `WHEN` do trigger não é alterada e não contém as novas ações |
| Mudança de comunidade registrada | sim, uma por evento | **nunca**: o evento não substitui, não consome e não cobre nenhuma linha de `community_change_pending` |
| Permissão | definida em 0011 | `submission.approve` |

Restrições novas (CHECK e triggers, todos na 0010):
1. `moderation_events_targets` (substitui `moderation_events_exactly_one_target`): ou `category_id` sozinho; ou `submission_id` com ação `submission_*` (e `community_id` só em `submission_approve`); ou `community_id` com ação de comunidade e `submission_id` nulo. Qualquer combinação diferente falha (`23514`).
2. Ação `submission_*` exige `actor_kind = 'human'` (nunca `structural`) e nunca aceita `reason_code` fora do mapeamento da seção 4.
3. **Coerência com a submissão.** `moderation_events_z1_authorization` (que hoje só aceita `community_id` e `target_kind = 'community'`) é substituído (`CREATE OR REPLACE`, mesma ordem de triggers: `consume_change` < `z1_authorization` < `z2_chain`) por uma versão que, para ação `submission_*`, procura a autorização com `target_kind = 'submission'`, `target_id = NEW.submission_id`, `event_table = 'moderation_events'`, ação, permissão (`moderation_action_permission`) e `payload_hash` iguais, e exige que a submissão (já travada pela mesma transação) esteja no estado do evento (`approved`/`rejected`/`duplicate`/`spam`, definido na mesma transação) e, em `submission_approve`, que `submissions.community_id = NEW.community_id`. Para ação de comunidade mantém exatamente o comportamento da 0009 (`target_kind = 'community'`, `target_id = NEW.community_id`) e recusa `submission_id` não nulo.
4. **Nenhum caminho humano para `approve`/`reject` de comunidade na 0010.** Na 0009 `moderation_action_permission` mapeia `approve` e `reject` para `submission.approve` de forma provisória (o nome da ação era o mesmo). A 0010 troca o mapeamento: `approve` e `reject` de comunidade passam a `NULL` (sem permissão, sem autorização possível); `submission_approve`/`submission_reject` → `submission.approve`. Quem decide **publicar** (`pending → published`, ação `approve`) e qual permissão o autoriza é definição da 0011; a publicação está **integralmente fora da 0010**.
5. **Inserção de comunidade pela via humana.** O definidor só pode inserir comunidade `status = 'pending'` e `age_rating = 'general'` (`communities_adult_guard` ampliado, ou trigger irmão, `BEFORE INSERT`). Sem isso, uma função poderia inserir `published` direto (inserção não gera mudança pendente) e justificá-lo com um evento de submissão.

Os mecanismos da 0005 (`communities_track_changes`, `community_change_pending_guard`, `moderation_events_consume_change`, `community_change_pending_settle` no commit) e da 0009 (autorização única, cadeia) **não são alterados**; a única alteração a trigger existente é o `CREATE OR REPLACE` de `moderation_events_z1_authorization` e de `moderation_open_authorization`/`moderation_action_permission`/CHECK da autorização, descritos acima.

**Por que isso não abre atalho.** Uma função que mudasse a comunidade (`UPDATE … status`) e registrasse só um evento `submission_*` deixaria a linha de `community_change_pending` sem consumo: o `settle` falha no COMMIT (`23514`) e tudo é desfeito. Um evento de comunidade com `submission_id` ou um evento `submission_*` com `community_id` de outra comunidade é recusado pelas restrições 1 e 3. Uma autorização de submissão não vale para evento de comunidade (alvo e hash diferentes) e vice-versa.

### 3.2 Cadeia versão 2 (D16 ratificada)

`submission_id bigint` (FK `submissions`, `ON DELETE RESTRICT`, índice parcial). `CHAIN_VERSION` 2: a serialização canônica ganha `submission_id` **no fim**, só para eventos novos; eventos `chain_version = 1` continuam verificáveis pela forma antiga (SQL `moderation_event_canonical` e TypeScript `canonicalEvent` aceitam as duas versões; vetores fixos SQL = TypeScript para ambas; o trigger `z2_chain` grava sempre a versão 2 a partir da 0010; `verifyChain` aceita 1 e 2, com v1 só até o último evento anterior à 0010). A autorização aceita `target_kind IN ('community', 'submission')`; `report` continua recusado até a 0011, e a verificação de arquitetura da 0009 passa a esperar exatamente `["community", "submission"]`.

### 3.3 Sem outras tabelas
Nenhuma tabela nova de decisão ou aprovação (duas pessoas ficam na 0012). O log de leitura da auditoria usa a tabela existente `auth_events` (seção 6).

## 4. Funções (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último, `lock_timeout` curto; `EXECUTE` só para `megagrupos_app_admin`; os esqueletos antigos `moderation_decide_submission(session_token text, …)` da S1 são removidos na mesma migration)

Assinaturas: primeiro parâmetro sempre `p_token_hash bytea` (nunca token em claro); **nenhum** parâmetro de ator, papel, permissão ou escopo.

1. `moderation_list_submissions(p_token_hash, p_after bigint, p_limit int)`: `submission.review`. Fila `received`, paginação por id, máximo 100. Colunas: id, tipo, título, descrição, `telegram_username`, URL normalizada, idioma, proposta de classificação, categoria sugerida, `created_at`. **Não devolve** `raw_telegram_url` nem `contact` (decisão do proprietário).
2. `moderation_get_submission(p_token_hash, p_id)`: `submission.review`; mesmas colunas. Submissão inexistente, já decidida ou de proposta adulta: mesma recusa.
3. `moderation_approve_submission(p_token_hash, p_submission_id, p_age_rating text, p_category_ids bigint[], p_primary_category_id bigint)`: `submission.approve`.
4. `moderation_reject_submission(p_token_hash, p_submission_id, p_outcome text, p_reason text)`: `submission.approve`; `p_outcome ∈ {rejected, duplicate, spam}`; `p_reason` nos valores de `SUBMISSION_REJECTION_REASONS` (só para `rejected`).
5. `moderation_audit_events(p_token_hash, p_after_id bigint, p_limit int)`: `audit.read` (somente leitura de dados de negócio; escreve **uma** linha de log em `auth_events`, seção 6).

**Classificação etária decidida por quem modera, nunca copiada.** `p_age_rating` só aceita `general`; qualquer outro valor, e submissão com `proposed_age_rating = 'adult'`, resulta em recusa tipada `adult_not_supported` (a submissão adulta só pode ser rejeitada com `policy`). A guarda `communities_adult_guard` (0009) é a segunda barreira. As categorias precisam ter `age_scope = 'general'`.

**Mapeamento ação/permissão/evento** (única fonte: `moderation_action_permission`, seção 3.1 item 4):

| Operação | Ação do evento | `from_value` → `to_value` | `reason_code` |
|---|---|---|---|
| aprovar | `submission_approve` | `received` → `approved` | nulo |
| rejeitar | `submission_reject` | `received` → `rejected` | `policy→policy_violation`, `invalid_link→invalid_link`, `not_public→policy_violation`, `wrong_type→other`, `low_quality→other`, `other→other` (o motivo fino fica em `submissions.rejection_reason`) |
| duplicada | `submission_reject` | `received` → `duplicate` | `duplicate` |
| spam | `submission_reject` | `received` → `spam` | `spam` |

O hash de payload da autorização (`moderation_event_payload_hash(from, to, reason)`) liga a autorização a esse par; uma autorização de aprovar não vale para rejeitar.

## 5. Ordem de locks e consistência transacional

Ordem global (herdada da 0009, ampliada): `users → sessions → role_assignments → submissions → categories → communities (nova linha) → moderation_authorizations → community_change_pending → moderation_chain_head`. Para a aprovação, a única mudança em `communities` é um `INSERT` (sem `UPDATE` de status): não há linha em `community_change_pending` e nada a consumir; a invariante "uma mudança, um evento" da 0005 não é tocada. Passos de cada decisão, sempre na mesma ordem:

1. Validação sintática dos parâmetros (sem ler dados); recusa idêntica à de autorização.
2. `auth_authorize(p_token_hash, permissão, 'general', 0)`: negativo → `42501`; **precede** `not_found`.
3. `SELECT … FROM submissions WHERE id = … FOR UPDATE`; estado diferente de `received` → recusa `already_decided` (o segundo moderador concorrente espera e recebe isto; nada é gravado). Proposta adulta → `adult_not_supported` (aprovar) ou segue (rejeitar).
4. Aprovar: `SELECT … FROM categories … FOR SHARE` (ordenado por id); `INSERT INTO communities … status 'pending', age_rating 'general', is_synthetic = false` com a geração de slug da S1 (`withSavepoint`, tentativas fixas); `INSERT INTO community_categories`. Link já existente (`communities_normalized_telegram_url_key`) → desfecho `duplicate` (uma decisão, um evento `submission_reject`).
5. `moderation_open_authorization(p_token_hash, permissão, 'submission', p_submission_id, ação, payload)` (reexecuta a autorização sem novos locks), `UPDATE submissions SET status, reviewed_at, reviewed_by = <usuário da autorização>, community_id, rejection_reason` (a guarda da 0009 aceita `reviewed_by` só sob autorização aberta do mesmo usuário) e `INSERT INTO moderation_events (…)`; os triggers consomem a autorização e encadeiam (cabeça por último).
6. Retorno: `community_id`/`slug` (aprovar) ou o novo estado.

**Atomicidade.** Tudo na mesma transação; qualquer falha desfaz comunidade, categorias, submissão, autorização e evento. Exatamente um evento por decisão (invariante testada); autorização sem evento reprova no commit (0009). Transição de estado e imutabilidade terminal da submissão continuam nos triggers da 0005.

## 6. Leitura de auditoria (`audit.read`) e seu log

**Dados devolvidos.** `moderation_audit_events` devolve eventos por `id` crescente, máx. 200 por chamada: `id`, `created_at`, `action`, `community_id`, `submission_id`, `from_value`, `to_value`, `reason_code`, `actor_kind`, `actor_id`, `actor_role`, `permission`, `chain_seq`, `chain_version`, `prev_hash`, `row_hash`. Identificadores pseudônimos apenas (nunca e-mail, nome, contato, `raw_telegram_url` nem texto livre); escopo de autorização `global` (papéis `admin` e `auditor`, já mapeados na S3); eventos de comunidade adulta ficam fora (inexistentes até a ativação de Adultos). Os hashes permitem a conferência independente da cadeia.

**Política de reautenticação (verificada no catálogo da S3).** `audit.read` tem `sensitive = false` e `reauth_seconds = 0`. Logo, **a 0010 não exige nem afirma reautenticação recente** para ler a auditoria. O catálogo é imutável e `sensitive = (reauth_seconds > 0)` é CHECK; mudar a política exige revisão formal própria da S3 (ponto 9.2), que **não** faz parte desta migration. Controles que valem hoje: sessão AAL2 válida, expiração e ociosidade da S2, papel `global` ativo (revogação imediata), teto de 200 linhas, saída pseudônima e o log abaixo.

**Log mínimo em `auth_events` (decisão ratificada).** Estrutura existente verificada (migration 0007): `id` identity, `at timestamptz` (`now()`), `kind text` (1 a 60 caracteres), `user_id`/`session_id`/`credential_id` com FK `RESTRICT`, `detail jsonb` objeto com menos de 2048 bytes; `UPDATE`, `DELETE` e `TRUNCATE` bloqueados por trigger; o definidor já tem `SELECT, INSERT` na tabela e `USAGE` na sequência e existe o auxiliar `auth_record_event(kind, user, session, credential, detail)` (sem `EXECUTE` para logins). Contrato:
- Uma linha por chamada **autorizada**, escrita na mesma transação da leitura por `auth_record_event`: `kind = 'audit_read'`, `user_id` e `session_id` da autorização (para isso a função chama `auth_authorize_detail`, ver abaixo), `credential_id` nulo, `detail = {"rows": <n devolvidas>}`. **Nada mais**: sem cursor, sem ids lidos, sem filtros, sem conteúdo. Chamada recusada pela autorização não grava (a recusa não tem identidade confiável); a recusa fica fora do log por desenho e é registrada como limite.
- Sem alterar a tabela, sem nova coluna, sem nova restrição, sem novo privilégio (o definidor já tem o necessário). `kind` novo é só um valor de texto dentro do limite existente.
- `auth_authorize_detail` passa a ser chamada por `moderation_audit_events` além das duas funções da 0009: a verificação estática de `pg_proc` (0009) é atualizada para a lista exata `auth_authorize`, `moderation_open_authorization`, `moderation_audit_events`; nenhum login ganha `EXECUTE`.
- **Limite honesto:** se a aplicação (login `app_admin`) abrir uma transação explícita, ler e der `ROLLBACK`, a linha de log some com a transação. A garantia é "toda leitura confirmada tem registro"; o banco não pode forçar o `COMMIT` do chamador. Mitigações: o log de instrução do PostgreSQL (condição de ativação já registrada: logs sem parâmetros sensíveis) e a revisão periódica de `auth_events`; a leitura devolve só dados pseudônimos.
- `moderation_list_submissions` e `moderation_get_submission` **não** são registradas em `auth_events` (a ratificação cobre a auditoria; a fila não devolve dado pessoal nem contato); usam `auth_authorize` simples.
- Privacidade: a linha identifica **quem** leu e **quando**, nunca **o quê**; retenção igual à de `auth_events` (3.7 da proposta principal, pendente de validação jurídica).

## 7. Privacidade, retenção e riscos

- `reviewed_by`, `actor_id` e o log de leitura são dados pessoais indiretos: seguem 3.7 da proposta principal; sem promessa de anonimização.
- Risco: a cadeia serializa decisões (volume humano, aceitável, medido nos testes).
- Risco: aprovar cria comunidade `pending` **real** (não sintética). Ela só aparece publicamente após a publicação (0011, fora desta migration). Nenhum caminho da 0010 publica, e nenhuma rota ou Server Action é criada.
- Nada é habilitado em produção antes das condições de ativação da S2, S3 e S4 (já registradas).

## 8. Serviços e testes

**Serviços.** `approveSubmission`, `rejectSubmission`, `markDuplicate` e `markSpam` passam a exigir `Actor` (tipo não nulo) e a chamar as funções com o hash de sessão do ator, em transação curta; o código atual que escreve direto nas tabelas deixa de ser o caminho de produção (mantido apenas como fixture de testes de domínio). A lista de módulos que podem importar `authorize` continua vazia; **sem rotas, sem Server Actions, sem interface**; páginas públicas, `robots`, `sitemap` e URLs inalterados (E2E existente).

**Testes (banco descartável, papéis reais, dados sintéticos, mesma disciplina da 0009):**
1. **Privilégios:** só `app_admin` executa as cinco funções; `app_public`, `auth_verifier`, exportador e sem papel, não; nenhum login toca tabelas novas; privilégios de `submission.review`, `submission.approve` e `audit.read` testados separadamente (cada papel só alcança a função da sua permissão: `moderator_general` não lê auditoria; `auditor`/`admin` não decidem nem listam submissões).
2. **Falsificação:** ator/papel/permissão/escopo não existem como parâmetros; `INSERT` direto de evento, `UPDATE submissions SET reviewed_by`, `SET ROLE`, `set_config`, `search_path` hostil recusados.
3. **Negativas sem escrita nem evento:** token inválido/expirado/revogado, usuário desativado, papel sem permissão, escopo errado, permissão ainda `reserved` (banco que aplica só até a 0009), submissão inexistente/já decidida/adulta, categorias fora de escopo. **Nenhum teste afirma reautenticação recente para `audit.read`**; um teste fixa a política atual (`reauth_seconds = 0`) para que qualquer mudança futura seja deliberada.
4. **Decisões:** aprovar cria exatamente uma comunidade `pending` `general`, categorias com uma primária, submissão `approved`, um evento `submission_approve` encadeado com autor correto e **nenhuma** linha em `community_change_pending`; os três desfechos negativos geram um evento `submission_reject`; link duplicado vira `duplicate`.
5. **Adversariais (contrato 3.1):** (a) função de fixture que faz `UPDATE communities SET status` (`pending → published`, `published → suspended`, …) e insere só evento `submission_*`: o commit é recusado (`settle`) e nada persiste; (b) evento `submission_*` com `community_id` de comunidade não ligada à submissão ou sem `submission_id`; (c) evento de comunidade (`approve`, `reject`, `suspend`, …) com `submission_id`; (d) evento `approve`/`reject` de comunidade sem mudança pendente (recusado por `consume_change`) e sem caminho de autorização (mapeamento `NULL`); (e) `submission_approve` sem `community_id`, `submission_reject` com `community_id`; (f) autorização de submissão usada em evento de comunidade e vice-versa; (g) replay, segunda decisão da mesma submissão, autorização de outra submissão; (h) definidor inserindo comunidade `published` ou adulta (recusado); (i) o evento `submission_*` jamais consome ou marca `matched` uma linha pendente; (j) trigger `consume_change` e a lista `WHEN` não foram alterados (comparação com o manifesto) e a ordem `consume_change < z1 < z2` é verificada por `verifyChain`.
6. **Concorrência (conexões reais):** dois moderadores na mesma submissão (um vence, outro `already_decided`); revogação de papel durante a decisão; mesmo link em duas submissões; aprovação e auditoria concorrentes; sem `40P01`; cadeia íntegra; `db:verify-integrity` limpo; verificação das âncoras.
7. **Cadeia v2:** vetores canônicos fixos SQL = TypeScript para v1 e v2; eventos v1 continuam válidos; adulteração do `submission_id` detectada; eventos v1 depois da 0010 detectados.
8. **Categoria primária (seção 2)** e suítes `0003`/`0005`/S1/S2/S3/0009 inalteradas; manifesto regenerado e revisado (diferenças esperadas listadas no PR).
9. **Auditoria e seu log:** `admin`/`auditor` leem, `moderator_general` e sem papel, não; paginação estável; nenhum campo pessoal na saída; eventos adultos de fixture não aparecem; **cada leitura confirmada gera exatamente uma linha** `audit_read` com `user_id`/`session_id` corretos e `detail` contendo apenas `rows`; a linha não contém cursor, ids nem dados; chamada recusada não grava; log append-only (`UPDATE`/`DELETE`/`TRUNCATE` recusados); leitura revertida pelo chamador não deixa linha (limite documentado, teste fixa o comportamento); a saída da função não depende do log.
10. **Arquitetura:** constante de alvos suportados `["community", "submission"]`; `report` recusado; lista de importadores de `authorize` vazia; lista de chamadores de `auth_authorize_detail` exata.

## 9. Decisões do proprietário e pontos ainda em aberto

**Ratificadas (PR #23, auditoria 1):** D16 (cadeia com `submission_id`, versão 2, eventos v1 preservados); `contact` e `raw_telegram_url` não aparecem na fila; log de leitura da auditoria em `auth_events`, mínimo e sem os dados consultados; `submission.review`, `submission.approve` e `audit.read` habilitadas na mesma migration 0010, com testes e privilégios separados.

**Em aberto (não bloqueiam a aprovação):**
1. Contrato 3.1 (ações `submission_approve`/`submission_reject`, `NULL` provisório para `approve`/`reject` de comunidade): confirmar os nomes.
2. **D17:** `audit.read` com reautenticação recente exigiria revisão formal do catálogo da S3 (`sensitive` e `reauth_seconds`), fora da 0010; decidir se isso é feito antes da ativação real. Até lá a 0010 não a afirma.
3. Permissão que autoriza a publicação de comunidade (ação `approve`, `pending → published`) e a leitura de eventos de comunidade na 0011.
