# S4, migration 0011: proposta técnica (revisão 1)

Status: **proposta documental, nada implementado.** Base: `main` em `f938a53` (0010 integrada). Fontes: `docs/STAGE-5-S4-PROPOSAL.md` (revisão 4, seções 3.1, 3.2, 4 e 7), `docs/STAGE-5-S4-0010-PROPOSAL.md`, contrato de extensão em `docs/DATABASE.md` e as lições da auditoria do PR #24 (bloqueio explícito de linhas dependentes, vínculo entre evento e transição real, helpers estruturais fora de `src/`). Esta proposta não altera código, banco, permissões nem migrations.

## 1. Objetivo e escopo

A 0011 entrega as **decisões de catálogo** sobre comunidades e denúncias, mais o registro de verificações, todas como operações humanas autorizadas e encadeadas, seguindo o mesmo padrão da 0010:

| Item | Permissão | Efeito |
|---|---|---|
| Publicar comunidade | **`community.publish` (nova, nasce `reserved`, decisão D19)** | `pending → published` (ação de banco `approve`) |
| Suspender / restaurar / arquivar | `community.suspend`, `community.restore`, `community.archive` | transições já existentes em `community_status_transition_allowed` |
| Fila e decisão de denúncias gerais | `report.resolve` | listar, ver, resolver (`actioned`/`dismissed`), com suspensão opcional na mesma transação |
| Registrar verificação | `verification.record` | linha em `verification_logs` com autoria (caminho `record_verification` da 0009) |

Permanecem `reserved`, sem função: `report.resolve.grave` (D20), `age.confirm`, `age.reclassify`, `legal_hold.release`, `recovery.approve`, `moderator_adult`. **Nenhuma função aceita escopo adulto.** Fora de escopo: segunda aprovação (0012), S5, rotas/Server Actions, revalidação de cache e qualquer mudança em páginas públicas, URLs, `sitemap` ou metadados.

## 2. Decisões do proprietário necessárias

- **D18 — cadeia versão 3.** Eventos de denúncia precisam do `report_id` na cadeia (mesmo raciocínio da D16): serialização canônica ganha `report_id` **no fim**; `moderation_chain_head.v3_from`; eventos v1 e v2 continuam verificáveis; `src/db/chain.ts` e `moderation_event_canonical_v3` independentes, com vetores fixos SQL = TypeScript.
- **D19 — permissão de publicação.** O catálogo da S3 não tem permissão para `pending → published`. Recomendação: criar `community.publish` (não sensível, `reauth_seconds = 0`, escopo `general`, `moderation = true`), concedida só a `moderator_general`, nascendo `reserved` e habilitada na mesma 0011. O trigger `check_rbac_permission_change` aceita `INSERT` de permissão nova só como `reserved`; os testes de catálogo da S3 (lista TypeScript = catálogo, matriz de papéis) são atualizados na mesma migration. Alternativa rejeitada: reaproveitar `community.restore` (confunde publicação inicial com reversão sensível, que exige reautenticação de 600 s).
- **D20 — denúncias graves.** Motivos `illegal`, `minors`, `non_consensual_intimate` já nascem com `legal_hold` (S1) e pertencem a `report.resolve.grave` (papel `trust_safety`, sensível, reautenticação de 600 s). Recomendação: **fora da 0011**; `moderation_resolve_report` recusa denúncia grave com `MG013` e a deixa aberta sob `legal_hold`; a decisão fica para a 0012 junto de `legal_hold.release`. Não é preciso nenhuma função para o dever legal de preservação, que o S1 já cumpre.
- **D21 — `restore` tem dois significados.** No banco a ação `restore` cobre `suspended → published`, `rejected → pending` e `archived → pending`. Recomendação: a 0011 só implementa `suspended → published` e `archived → pending`/`rejected → pending` ficam **sem função** (continuam impossíveis para humanos) até decisão futura; o payload do evento já inclui `from`/`to`, então nenhuma ambiguidade entra na cadeia.
- **D22 — rejeitar comunidade `pending`.** A ação `reject` (`pending → rejected`) continua **sem permissão mapeada** (0010). Recomendação: manter assim; uma comunidade nasce de submissão já aprovada e o caminho legítimo para descartá-la é não publicá-la ou arquivá-la após publicada.
- **D23.** Habilitar `community.publish`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve` e `verification.record` na própria 0011, em testes e privilégios separados por permissão (padrão da 0010).

## 3. Modelo de dados e contratos

### 3.1 Eventos
- **Comunidade** (`target_kind = 'community'`): ações `approve` (publicar), `suspend`, `restore`, `archive`, usando o mecanismo da 0005 (`community_change_pending`) e da 0009 (autorização de uso único). `moderation_action_permission`: `approve → community.publish`; `reject` continua `NULL`; `restore` só aceita `suspended → published`.
- **Denúncia** (`target_kind = 'report'`, **novo**): ações `report_action` e `report_dismiss`, com coluna nova `moderation_events.report_id` (FK `RESTRICT`, índice parcial, CHECK de alvo coerente: denúncia ⇔ ação de denúncia, sem sobrepor `submission_id`). Uma resolução com suspensão grava **dois** eventos na mesma transação: `report_action` (autorização `report.resolve`) e `suspend` (autorização `community.suspend`); se o moderador não tiver `community.suspend`, a função recusa tudo (`42501`).
- **Verificação**: `verification_logs` com `actor_kind = 'human'` e `authorization_id`, ação `record_verification` (já suportada pela 0009). `checked_at` vem do relógio do servidor (`clock_timestamp()`), nunca do chamador (sem retroagir).
- **Vínculo com a transição real** (lição do PR #24): tabela nova `report_change_pending` (mesma forma de `submission_change_pending`: só triggers escrevem, uma linha por mudança de `status` da denúncia, consumida por exatamente um evento da mesma transação, verificação adiada que falha o `COMMIT` se sobrar linha). Para comunidade já existe `community_change_pending`.

### 3.2 Cadeia versão 3
`ChainEvent.reportId`, canonical v3 = v2 || campo(2, `report_id`), `chain_version := 3` nos novos eventos, `v3_from` na cabeça (preenchido uma vez, protegido pelo `moderation_chain_head_guard`), `verifyChain` aceitando v1 antes de `v2_from`, v2 entre `v2_from` e `v3_from`, v3 depois. Testes: vetores fixos para os três formatos, adulteração de `report_id`, v2 lido como v3 e vice-versa.

### 3.3 Sem outras tabelas
Nenhuma tabela de decisão, aprovação ou fila nova além de `report_change_pending`. Duas pessoas ficam na 0012.

## 4. Funções (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último, `lock_timeout` curto; `EXECUTE` só para `megagrupos_app_admin`; sem parâmetro de identidade, papel ou escopo; primeiro parâmetro `p_token_hash bytea`)

Os esqueletos antigos da S1 (`moderation_resolve_report(text, …)`, `moderation_change_community_status(text, …)`, `moderation_record_verification(text, …)`) são **removidos** na mesma migration. Erros tipados no mesmo padrão `MG0xx` (`MG001` não encontrada, `MG002` já decidida/estado inválido, `MG003` adulto não suportado, `MG010` comunidade sem categoria primária, `MG011` sintética não publicável, `MG012` transição não permitida, `MG013` denúncia grave).

1. `moderation_list_reports(p_token_hash, p_after, p_limit)` e `moderation_get_report(p_token_hash, p_id)` — `report.resolve`; só denúncias `open`/`reviewing` **não graves** de comunidade `general`; **nunca** devolvem `reporter_contact`; `details` é texto público, devolvido truncado e tratado como dado não confiável pela interface.
2. `moderation_resolve_report(p_token_hash, p_report_id, p_outcome, p_note, p_suspend)` — `report.resolve` (+ `community.suspend` quando `p_suspend`); `outcome ∈ {actioned, dismissed}`; nota até 500 caracteres; grava `reviewed_by` pelo usuário autorizado.
3. `moderation_publish_community(p_token_hash, p_community_id)` — `community.publish`; exige `pending`, `general`, não sintética, com exatamente uma categoria primária (a verificação de commit da 0010 continua como defesa final).
4. `moderation_suspend_community`, `moderation_restore_community`, `moderation_archive_community` — permissão própria cada; transições conforme D21; motivo (`reason_code`) de lista fechada.
5. `moderation_record_verification(p_token_hash, p_community_id, p_outcome, p_method, p_evidence)` — `verification.record`; não muda `communities.status`.
6. `moderation_audit_events` (0010) passa a incluir eventos de denúncia, com os mesmos limites e o mesmo log mínimo em `auth_events`.

Escopo e idade são **derivados do recurso real**, sob lock: comunidade pelo seu `age_rating`; denúncia pela comunidade denunciada; qualquer valor diferente de `general` é recusado (`42501`/`MG003`). Comunidades adultas não existem como reais (guarda da 0009 já proíbe o definidor de criar ou reclassificar).

## 5. Ordem de locks e consistência transacional

Ordem global (estende a da 0010): `users → sessions → role_assignments → submissions → reports → categories → communities → community_categories → moderation_authorizations → community_change_pending/report_change_pending → verification_logs → moderation_chain_head`. Cada função toma os locks nessa ordem, mesmo quando recusa. Pontos específicos: publicar trava a comunidade (`FOR UPDATE`) e as categorias ligadas em ordem de id (`FOR SHARE`, mesmo motivo do PR #24: `FOR KEY SHARE` da FK não bloqueia mudança de `age_scope`); resolver denúncia com suspensão trava a denúncia antes da comunidade; uma segunda decisão concorrente sobre o mesmo recurso espera e depois recebe `MG002`. Sem `40P01` nos testes de concorrência.

## 6. Efeito público, SEO e desempenho

Publicar altera só `communities.status`; as páginas públicas já leem apenas as visões `public_*` (S1), então nenhuma URL, metadado, `sitemap` ou rota muda na 0011, e **nenhum código de revalidação de cache é criado** (decisão da etapa de rotas, fora de S4). Sintéticas continuam impossíveis de publicar (`communities_synthetic_never_published`, mais `MG011`). Custo: uma gravação encadeada por decisão (cadeia global, `lock_timeout` curto), sem efeito em leituras públicas.

## 7. Privacidade, retenção e riscos

- Fila de denúncias nunca expõe `reporter_contact`; retenção e purga seguem as funções da 0005; denúncia sob `legal_hold` nunca perde contato (guarda existente).
- Risco: `details` livre pode conter dado pessoal ou instrução maliciosa; é tratado como dado, truncado, nunca interpretado.
- Risco: publicar é a primeira ação que torna conteúdo visível ao público; por isso exige primária, `general`, não sintética e evento encadeado; a ativação real continua condicionada às mesmas condições de S2 a S4 (pessoas e papéis reais, custódia de tokens, `pg_hba`, monitoramento, ensaio de restauração, âncoras).
- Risco: acúmulo de linhas de `report_change_pending` (uma por decisão, nunca apagadas); volume proporcional ao de denúncias decididas, aceitável.
- Limite herdado da 0010: o log de leitura de auditoria some se o chamador der `ROLLBACK`; D17 (`audit.read` com reautenticação) segue pendente antes da ativação real.

## 8. Serviços e testes

Serviços: ampliar `src/services/moderation.ts` com funções que só chamam o banco com o hash do token e traduzem `MG0xx`; nenhum parâmetro de ator; helpers estruturais continuam só em `tests/fixtures/`. Arquitetura: nada em `src/` faz `UPDATE reports`/`communities` fora da migração e de `moderation.ts`; `SUPPORTED_AUTHORIZATION_TARGETS` passa a `["community", "submission", "report"]`; `DEFERRED_AUTHORIZATION_TARGETS` fica vazio e o teste de contrato é atualizado.

Testes obrigatórios (banco descartável, papéis reais, dados sintéticos), por função e por tipo de alvo:
1. Matriz de privilégios (só `app_admin` executa; definidor sem acesso a `reporter_contact`).
2. Autorização: token ruim, sessão expirada/revogada, usuário desativado, papel errado (auditor/admin não decidem), permissão ainda `reserved` (`report.resolve.grave`, `age.*`), escopo adulto, `community.suspend` ausente em resolução com suspensão.
3. Falsificação: escrita direta, evento forjado, autorização emprestada de outro alvo/tipo, replay, `reviewed_by` falso, `report_id` adulterado na cadeia.
4. Vínculo transição↔evento: evento sem transição, transição sem evento, evento duplicado, `ROLLBACK`, `ROLLBACK TO SAVEPOINT` (denúncia e comunidade).
5. Decisões: publicar com/sem primária, sintética, adulta, já publicada; suspender/restaurar/arquivar nas transições permitidas e proibidas; resolver com e sem suspensão (atômico); denúncia grave recusada (`MG013`); verificação sem alterar status.
6. Concorrência (duas conexões reais): duas decisões sobre a mesma denúncia; publicar enquanto categoria é reclassificada; revogação de papel durante decisão; suspensão concorrente com resolução; sem `40P01`; cadeia verificada ao final.
7. Cadeia v3: vetores SQL = TypeScript para v1, v2 e v3; migração com eventos v1/v2 existentes; `db:verify-integrity` e `db:verify-anchors` após a migration.
8. Regressões S1 a S4 inalteradas, E2E público inalterado, manifesto regenerado, `pnpm validate` completo e CI (`validate` e `integration`) verdes.

## 9. Faseamento e restrições

Uma migration (`0011_s4_catalog_decisions`) aditiva, compatível com a 0010, em PR próprio com auditoria independente; **nunca aplicada a banco persistente**; sem deploy; sem credenciais ou operadores reais; sem dependências novas; sem 0012 nem S5; Adultos (+18) desativado. A implementação só começa após a aprovação desta proposta e das decisões D18 a D23.

## 10. Pontos em aberto

D18 a D23 acima; nome final de `community.publish` e dos eventos `report_action`/`report_dismiss`; se `moderation_audit_events` deve ganhar filtro por tipo de alvo; se a fila de denúncias deve ordenar por antiguidade ou por motivo (padrão proposto: antiguidade, por `id`).
