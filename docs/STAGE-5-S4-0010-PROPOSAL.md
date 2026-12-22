# S4, migration 0010: proposta técnica (revisão 1)

Status: **proposta documental, nada implementado.** Base: `main` em `27314f0` (0009 integrada). Fonte: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, aprovada), seções 3.1, 3.2, 4 e 7; contrato de extensão em `docs/DATABASE.md` ("Contrato de extensão 0010/0011"). Fora de escopo, mesmo depois desta proposta: 0011 (comunidades, denúncias, verificação), 0012 (duas pessoas), S5, Adultos (+18), qualquer deploy, qualquer migration em banco persistente, qualquer usuário, operador ou credencial real, novas dependências.

## 1. Objetivo e escopo

A 0010 entrega a **primeira operação humana real**, só para submissões, mais a leitura de auditoria, e corrige a pendência herdada da 0009:

| Item | Permissão | Efeito |
|---|---|---|
| Revisão (leitura da fila) | `submission.review` → `enabled` | lista e detalhe de submissões `received` |
| Decisão | `submission.approve` → `enabled` | aprovar (cria comunidade `pending`), rejeitar, marcar duplicada ou spam |
| Auditoria | `audit.read` → `enabled` | leitura paginada do histórico, só leitura |
| Triggers de categoria primária | (sem permissão) | verificações de commit passam a rodar como definidor |

Continuam `reserved`, sem função: `community.*`, `report.*`, `verification.record`, `age.*`, `legal_hold.release`, `recovery.approve`, `moderator_adult`. Nenhuma função aceita escopo adulto. Publicar (`pending → published`) **não** faz parte da 0010 (é `community.restore`/catálogo, 0011).

## 2. Correção dos triggers de categoria primária (pré-requisito)

**Problema (conhecido desde o PR #22).** `communities_published_one_primary` e `community_categories_published_one_primary` são `CONSTRAINT TRIGGER … DEFERRED`: rodam no COMMIT com os privilégios do login que comita (`app_admin`). `assert_published_has_one_primary` faz `SELECT … FOR UPDATE` em `communities` e conta `community_categories`; `app_admin` não tem `EXECUTE` nem privilégio de tabela, então **qualquer** operação que insira uma comunidade (inclusive `pending`) falharia no commit. Ficou mascarado na 0009 porque o teste ajusta isso como fixture.

**Correção.** Na própria 0010, sem mudar a regra:
1. `communities_check_primary()`, `community_categories_check_primary()` e `assert_published_has_one_primary(bigint)` passam a `SECURITY DEFINER`, dono `megagrupos_definer`, `SET search_path = pg_catalog, public, pg_temp` (corpo e erro `23514`/`communities_published_one_primary_category` idênticos). É o mesmo padrão já aplicado a `community_change_pending_settle` e aos checks da 0009.
2. Privilégios mínimos novos ao definidor: `SELECT` em `communities` e `community_categories`; `UPDATE (status)` em `communities` (o `FOR UPDATE` do check exige `UPDATE` em ao menos uma coluna; uma coluna basta e não concede escrita em mais nada). Nada para nenhum login.
3. `EXECUTE` das três funções continua sem `PUBLIC`; trigger não exige `EXECUTE` do comitante.

**Testes de regressão.** (a) a suíte `0003`/`0005` inalterada; (b) transação que insere comunidade `pending` e categorias por uma função real, comitada por um login `app_admin` real: sucesso; (c) publicar sem categoria primária por superusuário-fixture continua falhando em `23514`; (d) concorrência: duas transações alterando categorias da mesma comunidade serializam sem `40P01`; (e) a fixture de `authorship-chain.test.ts` que hoje faz esse ajuste é removida e o teste passa sem ela; (f) manifesto: as três funções aparecem como definer sem `EXECUTE` para logins.

## 3. Modelo de dados

**3.1 Evento de submissão (decisão D16, a confirmar pelo proprietário).** `moderation_events` exige hoje exatamente um alvo (`community_id` ou `category_id`); rejeitar uma submissão não tem comunidade. Recomendação: **estender o mesmo histórico encadeado** em vez de criar uma tabela paralela sem cadeia:
- coluna `submission_id bigint` (FK `submissions`, `ON DELETE RESTRICT`); CHECK `moderation_events_targets`: `category_id` sozinho, ou `community_id` e/ou `submission_id` (ao menos um; `approve` carrega os dois: a submissão e a comunidade criada);
- `CHAIN_VERSION` 2: a serialização canônica ganha o campo `submission_id` **no fim**, só para eventos novos; eventos `chain_version = 1` continuam verificáveis pela forma antiga (a verificação TypeScript e a função SQL aceitam as duas versões; vetores fixos para ambas);
- `moderation_action_permission` e o trigger `z1` passam a aceitar `target_kind = 'submission'` (CHECK da autorização e primeiro teste do `moderation_open_authorization` ampliados **só** para `submission`; `report` continua recusado até a 0011, e a verificação de arquitetura da 0009 é atualizada para `["community", "submission"]`).
Alternativa descartada: tabela `submission_decisions` fora da cadeia (rejeições ficariam sem a proteção de adulteração da cadeia e das âncoras). Alternativa de menor custo, se o proprietário preferir: registrar só `reviewed_by`/`status`/`reviewed_at` na própria submissão (já protegidos pela guarda da 0009), sem evento para rejeições; perde-se a cadeia nelas.

**3.2 Sem outras tabelas.** Nenhuma tabela de aprovação (duas pessoas ficam na 0012). Sem log de leitura de auditoria na 0010 (ver 7).

## 4. Funções (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último, `lock_timeout` curto; `EXECUTE` só para `megagrupos_app_admin`; os esqueletos antigos `moderation_decide_submission(session_token text, …)` da S1 são removidos na mesma migration)

Assinaturas: primeiro parâmetro sempre `p_token_hash bytea` (nunca token em claro); **nenhum** parâmetro de ator, papel, permissão ou escopo.

1. `moderation_list_submissions(p_token_hash, p_after bigint, p_limit int)` — `submission.review`. Fila `received`, paginação por id, máximo 100. Colunas: id, tipo, título, descrição, `telegram_username`, URL normalizada, idioma, proposta de classificação, categoria sugerida, `created_at`. **Não devolve** `raw_telegram_url` nem `contact` (dado pessoal; revisão não precisa dele).
2. `moderation_get_submission(p_token_hash, p_id)` — `submission.review`; mesmas colunas. Submissão inexistente, decidida ou de proposta adulta: mesma recusa.
3. `moderation_approve_submission(p_token_hash, p_submission_id, p_age_rating text, p_category_ids bigint[], p_primary_category_id bigint)` — `submission.approve`.
4. `moderation_reject_submission(p_token_hash, p_submission_id, p_outcome text, p_reason text)` — `submission.approve`; `p_outcome ∈ {rejected, duplicate, spam}`; `p_reason` nos valores de `SUBMISSION_REJECTION_REASONS` (só para `rejected`).
5. `moderation_audit_events(p_token_hash, p_after_id bigint, p_limit int)` — `audit.read` (somente leitura, `global_ok`; papéis `admin` e `auditor`, já mapeados na S3).

**Classificação etária decidida por quem modera, nunca copiada.** `p_age_rating` só aceita `general`; qualquer outro valor, e submissão com `proposed_age_rating = 'adult'`, resulta em recusa tipada `adult_not_supported` (a submissão adulta só pode ser rejeitada com `policy`). A guarda `communities_adult_guard` (0009) é a segunda barreira. As categorias precisam ter `age_scope = 'general'`.

**Mapeamento ação/permissão/evento** (única fonte: `moderation_action_permission`):

| Operação | Ação do evento | `from_value` → `to_value` | `reason_code` |
|---|---|---|---|
| aprovar | `approve` | `received` → `approved` | nulo |
| rejeitar | `reject` | `received` → `rejected` | `policy→policy_violation`, `invalid_link→invalid_link`, `not_public→policy_violation`, `wrong_type→other`, `low_quality→other`, `other→other` (o motivo fino fica em `submissions.rejection_reason`) |
| duplicada | `reject` | `received` → `duplicate` | `duplicate` |
| spam | `reject` | `received` → `spam` | `spam` |

O hash de payload da autorização (`moderation_event_payload_hash(from, to, reason)`) liga a autorização a exatamente esse par; uma autorização de aprovar não vale para rejeitar.

## 5. Ordem de locks e consistência transacional

Ordem global (herdada da 0009, ampliada): `users → sessions → role_assignments → submissions → categories → communities (nova linha) → moderation_authorizations → community_change_pending → moderation_chain_head`. Passos de cada decisão, sempre na mesma ordem:

1. Validação sintática dos parâmetros (sem leitura de dados): recusa idêntica à de autorização quando inválida.
2. `auth_authorize(p_token_hash, permissão, 'general', 0)`: resultado negativo → `42501`; **precede** `not_found`.
3. `SELECT … FROM submissions WHERE id = … FOR UPDATE`; estado diferente de `received` → recusa `already_decided` (segundo moderador concorrente espera e recebe isto; nada é gravado). Proposta adulta → `adult_not_supported` (aprovar) ou segue (rejeitar).
4. Aprovar: `SELECT … FROM categories … FOR SHARE` (ordenado por id); `INSERT INTO communities … status 'pending', age_rating 'general', is_synthetic = false` com a geração de slug da S1 (`withSavepoint`, tentativas fixas); `INSERT INTO community_categories`. Link já existente (`communities_normalized_telegram_url_key`) → vira `duplicate` (uma só decisão, um só evento `reject`/`duplicate`).
5. `moderation_open_authorization(p_token_hash, permissão, 'submission', p_submission_id, ação, payload)` (reexecuta a autorização sem novos locks, 0009), `UPDATE submissions SET status, reviewed_at, reviewed_by = <usuário da autorização lido da própria linha>, community_id, rejection_reason` (a guarda da 0009 aceita `reviewed_by` só sob autorização aberta do mesmo usuário) e `INSERT INTO moderation_events (…)`: os triggers consomem a autorização e encadeiam (cabeça por último).
6. Retorno: apenas `community_id`/`slug` (aprovar) ou o novo estado.

**Atomicidade.** Tudo na mesma transação; qualquer falha desfaz comunidade, categorias, submissão, autorização e evento. Exatamente um evento por decisão (invariante testada); autorização sem evento reprova no commit (0009). Transição de estado e imutabilidade terminal da submissão continuam nos triggers da `0005`; nenhuma função os contorna.

## 6. Leitura de auditoria (`audit.read`)

`moderation_audit_events` devolve eventos por `id` crescente, máx. 200 por chamada: `id`, `created_at`, `action`, `community_id`, `submission_id`, `from_value`, `to_value`, `reason_code`, `actor_kind`, `actor_id`, `actor_role`, `permission`, `chain_seq`, `chain_version`, `prev_hash`, `row_hash`. Regras:
- **Só leitura e sem efeito colateral nos dados** (nenhum evento, autorização ou escrita em tabela de negócio; a autorização via `auth_authorize` só mantém os locks e o carimbo de uso de sessão da S2).
- **Dados mínimos:** identificadores pseudônimos (`actor_id`), nunca e-mail, nome, contato nem `raw_telegram_url`; sem texto livre.
- **Escopo:** eventos de comunidades `general` e eventos sem comunidade; eventos de comunidade adulta (inexistentes até a ativação de Adultos) ficam fora. Escopo de autorização `global` (papéis `admin` e `auditor`); moderadores não têm `audit.read`.
- Os hashes permitem a conferência independente da cadeia sem acesso ao banco inteiro; a verificação externa continua sendo `db:verify-anchors`.

## 7. Privacidade, retenção e riscos

- O nome do revisor (`reviewed_by`, `actor_id`) é dado pessoal indireto: segue 3.7 da proposta principal (retenção e base legal pendentes de validação jurídica; sem promessa de anonimização).
- Log de leitura de auditoria **fora da 0010** (decisão do proprietário no ponto 9.3); como a resposta é pseudônima e o acesso exige papel e reautenticação conforme o catálogo, o risco é baixo, mas fica registrado.
- Risco: a cadeia serializa decisões (volume humano, aceitável, medido nos testes).
- Risco: aprovar cria comunidade `pending` **real** (não sintética) no banco; ela só aparece publicamente após publicação (0011). Nenhum caminho da 0010 publica, e nenhuma rota ou Server Action é criada.
- Nada é habilitado em produção antes das condições de ativação da S2, S3 e S4 (já registradas).

## 8. Serviços e testes

**Serviços.** `approveSubmission`, `rejectSubmission`, `markDuplicate` e `markSpam` passam a exigir `Actor` (tipo não nulo) e a chamar as funções com o hash de sessão do ator, em transação curta; o código atual que escreve direto nas tabelas deixa de ser o caminho de produção (mantido apenas como fixture de testes de domínio, em módulo de teste). A lista de módulos que podem importar `authorize` continua vazia; **sem rotas, sem Server Actions, sem interface**; páginas públicas, `robots`, `sitemap` e URLs inalterados (E2E existente).

**Testes (banco descartável, papéis reais, dados sintéticos, mesma disciplina da 0009):**
1. Matriz de privilégios: só `app_admin` executa as cinco funções; `app_public`, `auth_verifier`, exportador e sem papel, não; nenhum login toca tabelas novas.
2. Falsificação: ator/papel/permissão/escopo não existem como parâmetros; `INSERT` direto de evento ou `UPDATE submissions SET reviewed_by` recusados; `SET ROLE`, `set_config`, `search_path` hostil.
3. Negativas sem escrita nem evento: token inválido/expirado/revogado, usuário desativado, papel sem permissão, escopo errado, reautenticação (a 0010 não exige), permissão ainda `reserved` (antes de a migration habilitar, em banco de teste que aplica só até 0009), submissão inexistente/já decidida/adulta, categorias fora de escopo.
4. Decisões: aprovar cria exatamente uma comunidade `pending` `general`, categorias com uma primária, submissão `approved`, um evento `approve` encadeado com autor correto; os três desfechos negativos geram um evento `reject`; link duplicado vira `duplicate`.
5. Concorrência com conexões reais: dois moderadores na mesma submissão (um vence, outro `already_decided`); revogação de papel durante a decisão; mesmo link em duas submissões; aprovação e auditoria concorrentes; sem `40P01`; cadeia íntegra; `db:verify-integrity` limpo; verificação das âncoras.
6. Cadeia v2: vetores canônicos fixos SQL = TypeScript para v1 e v2; eventos v1 antigos continuam válidos; adulteração do `submission_id` detectada.
7. Triggers de categoria primária (seção 2), `0003`/`0005` inalterados, suítes S1/S2/S3/0009 inalteradas, manifesto regenerado e revisado (diferenças esperadas listadas no PR).
8. Auditoria: papéis `admin`/`auditor` leem; `moderator_general` e sem papel, não; paginação estável; nenhum campo pessoal na saída; eventos adultos de fixture não aparecem.
9. Arquitetura: constante de alvos suportados `["community", "submission"]`; `report` recusado; nenhum importador de `authorize` fora da lista vazia.

## 9. Pontos em aberto para o proprietário (não bloqueiam a aprovação)
1. **D16:** estender a cadeia com `submission_id` e versão 2 (recomendado) ou limitar-se a `reviewed_by` na submissão.
2. Revisor ver `contact` do enviante: a proposta **não** devolve; confirmar.
3. Log de leitura de auditoria: adiar (recomendado) ou incluir na 0010.
4. Habilitar `submission.review` e `submission.approve` na mesma migration (recomendado, a função de leitura não grava) ou separar a leitura em migration própria.
