# S3 — RBAC, papéis e permissões: proposta técnica

Status: **proposta para revisão do ChatGPT. Nada foi implementado: sem migration, código, dependência, rota, interface, conta, segredo, dado real ou deploy.** Escopo: somente a **autorização** (quem pode o quê, em qual escopo) e o **ator tipado** no servidor. Fora do escopo: autoria gravada nas decisões, cadeia de hash e funções de moderação (S4); interface e login (S5); limites de uso e monitoramento (S6/S7). Adultos (+18) continua desativado e sem nenhum usuário com papel adulto.

Base: `docs/STAGE-5-SECURITY-PLAN.md` (seções 5, 6 e 7), `docs/STAGE-5-S2-PROPOSAL.md` e a S2 integrada (PR #16, merge `3e7bac9`). Prioridades do projeto: **segurança, desempenho e SEO**.

## 1. O que a S2 já entrega e o que falta

| Já existe (S2) | Falta (S3) |
|---|---|
| `users`, `sessions` com `aal`, expiração, ociosidade e `reauthenticated_at`; `auth_validate_session(token_hash)` para a aplicação; verificador separado | Dizer **o que** um usuário autenticado pode fazer |
| `role_assignments` apenas como esquema (usuário, papel texto livre, escopo texto livre, quem concedeu, validade, revogação), sem trigger, sem catálogo e sem função que a leia | Catálogo fechado de papéis e permissões, regras de concessão, leitura segura e testes |
| `Actor = null` nos serviços (`src/services`) | Tipo `Actor` opaco, construído só pela camada de sessão, e `authorize` antes de cada serviço |
| Recuperação administrativa exclusiva do operador (fail-closed) | **Não** habilitar contas comuns para ela na S3 (ver 7) |

Nenhuma decisão de moderação é gravada com autoria na S3: isso é a S4 (colunas `actor_id` com chave estrangeira, `actor_kind`, funções de moderação `SECURITY DEFINER` e cadeia de hash). A S3 entrega a **primitiva de autorização** que a S4 chama.

## 2. Princípios (herdados do plano)
1. **Falhar fechado:** sem sessão válida, sem papel vigente, sem a permissão ou fora do escopo, a resposta é recusa. Sem papéis concedidos, ninguém pode nada, e a S3 não concede nenhum.
2. **A autoridade é do banco.** Papel, escopo e permissão vêm de `role_assignments` e do catálogo, nunca de dado enviado pelo cliente, de variável de sessão (`set_config`) ou de parâmetro `actor_*`.
3. **Mínimo privilégio e separação de funções:** papéis aditivos e explícitos; `admin` gere usuários e papéis mas não decide moderação; `auditor` só lê.
4. **Isolamento geral/adulto (P1):** o escopo etário faz parte da permissão. Entidade fora do escopo do ator devolve `not_found`, não `forbidden` (não confirmar existência).
5. **Concessão de papel é ação sensível:** reautenticação recente e, para papéis de risco, dois responsáveis distintos (regra dos quatro olhos).
6. **Nada novo no caminho público.** As funções de autorização só rodam na área restrita. Páginas públicas, SEO e desempenho não mudam (ver 9).

## 3. Modelo de dados proposto (migration `0008`, aditiva)

Todas as tabelas do `megagrupos_migrator`, **sem nenhum privilégio** para os papéis da aplicação, público e verificador (mesmo padrão da S2); o `megagrupos_definer` recebe só o que cada função precisa.

- **Catálogo fechado, semeado pela própria migration (sem dados reais):**
  - `rbac_roles(role text PK, description, adult_scope_only boolean)`: `moderator_general`, `moderator_adult`, `trust_safety`, `admin`, `auditor`.
  - `rbac_permissions(permission text PK, sensitive boolean, needs_two_people boolean, adult_aware boolean)`: nomes como `submission.review`, `submission.approve`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `report.resolve.grave`, `age.reclassify`, `age.confirm`, `legal_hold.release`, `verification.record`, `user.invite`, `role.grant`, `role.revoke`, `audit.read`.
  - `rbac_role_permissions(role, permission)`: a matriz, versionada na migration. Trigger de proteção contra `UPDATE`, `DELETE` e `TRUNCATE` (mudar a matriz exige nova migration revisada). A matriz entra no `db/schema-manifest.json` (hash do conteúdo) e no `db:verify-integrity`.
- **`role_assignments` endurecida** (a tabela de S2 passa a ter regras):
  - `role` e `scope` com chave estrangeira para o catálogo; `scope` limitado a `general`, `adult` e `global` (global só para `admin` e `auditor`, nunca para moderação);
  - `moderator_adult` só com `scope = 'adult'` e **bloqueado por uma regra de banco enquanto `adult_section_enabled` não for liberado por migration/decisão formal** (a linha só pode ser criada quando existir o registro de liberação; hoje não existe, logo nenhum usuário recebe o papel adulto);
  - `granted_by` obrigatório e diferente do próprio usuário (ninguém concede papel a si mesmo); usuário concedente precisa ter `role.grant` vigente, sessão `aal=2` reautenticada, estado `active`;
  - concessão com validade máxima (por exemplo, 180 dias, renovação explícita); revogação não apaga (`revoked_at`, `revoked_by`, motivo); histórico append-only em `auth_events` (`role_granted`, `role_revoked`, `role_expired`);
  - índice parcial único: uma concessão vigente por (usuário, papel, escopo).
- **Segunda aprovação** (`role_grant_requests` + `role_grant_approvals`): para papéis de risco (`trust_safety`, `admin`, `moderator_adult`) a concessão só conclui com dois responsáveis distintos, válidos e com `role.grant`, nenhum deles o destinatário; mesma disciplina de gatilhos da recuperação (prova no banco, pedido imutável, atraso opcional). Para `moderator_general` e `auditor`, uma concessão por quem tem `role.grant`.

## 4. Funções do banco (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo, `EXECUTE` fechado por padrão)

| Função | Quem executa | O que faz |
|---|---|---|
| `auth_authorize(p_token_hash, p_permission, p_scope, p_min_recent_seconds)` (interna) | nenhum papel de login diretamente; chamada pelas funções da S4 e pela função abaixo | Resolve a sessão (reaproveita `auth_resolve_session`: não revogada, não expirada, ociosidade, `aal`, usuário ativo), lê concessões vigentes, confere permissão no catálogo **e** escopo, exige reautenticação recente quando a permissão é sensível; devolve o ator (`user_id`, papel efetivo, escopo) **derivado das leituras** ou nada. Não aceita `actor_*` de ninguém |
| `auth_check_permission(p_token_hash, p_permission, p_scope)` | `megagrupos_app_admin` | Versão de **consulta** para a camada de servidor decidir o que mostrar e para o `authorize` do TypeScript falhar cedo; devolve apenas `allowed boolean` (e papel efetivo). **Não é a barreira final:** a barreira são as funções da S4, que repetem a verificação dentro da mesma transação, sob bloqueio de linha |
| `auth_grant_role`, `auth_revoke_role`, `auth_approve_role_grant` | **ninguém por login na S3** (somente o operador, como na recuperação) | Gestão de papéis fica **exclusiva do operador** até a S5 e a revisão do ChatGPT, evitando criar uma superfície de elevação antes de existir interface e processo de custódia. Os gatilhos garantem as mesmas regras contra o dono |

Concorrência: leitura da concessão sob `FOR SHARE` na sessão e no usuário; revogar papel ou sessão durante a ação não deixa a ação concluir com a autorização antiga (mesma ordem de bloqueio da S2: `users` → credenciais → `sessions` → `role_assignments`).

## 5. Camada TypeScript (sem rotas)
- **`Actor` opaco:** o tipo `Actor = null` dos serviços é substituído por um tipo de marca (`unique symbol`) cujo único construtor, `actorFromSession`, não é exportado ao resto do código e só é chamado pelo módulo de sessão. Um teste de tipo (`@ts-expect-error`) e um teste de arquitetura impedem fabricar um `Actor`.
- **`authorize(actor, permission, resource)`:** função única chamada **antes** de cada serviço; permissões são constantes nomeadas (união fechada), nunca papéis soltos. Falha fechada com `forbidden` (ou `not_found` no escopo etário errado). Também registra recusas relevantes em `auth_events` (sem segredos).
- **Teste de arquitetura trocado por lista explícita:** hoje "nenhuma rota alcança `src/services`". Passa a ser "somente módulos de entrada autenticados (por exemplo `src/server/admin/**`, ainda inexistente) podem importar serviços, e toda função exportada de serviço recebe `Actor` e chama `authorize`" (verificação estática). **A regra atual continua valendo até existir esse módulo**, portanto nenhuma rota é criada na S3.
- Os serviços passam a exigir o ator; os testes existentes recebem um ator sintético só em banco descartável. `Actor = null` deixa de compilar.

## 6. Matriz inicial de papéis (a confirmar pelo proprietário, D5)

| Papel | Escopo | Permissões iniciais |
|---|---|---|
| `moderator_general` | `general` | `submission.review/approve`, `community.suspend/restore/archive`, `report.resolve` (não graves), `verification.record` |
| `moderator_adult` | `adult` | as mesmas, só no escopo adulto. **Não pode ser concedido** enquanto Adultos (+18) estiver desativado |
| `trust_safety` | `general` (e `adult` no futuro) | `report.resolve.grave`, `legal_hold.release` (dois responsáveis), `age.confirm` |
| `admin` | `global` | `user.invite`, `role.grant/revoke` (dois responsáveis nos papéis de risco), `audit.read`; **sem** nenhuma permissão de moderação |
| `auditor` | `global` | `audit.read` somente |
| (reservada) `recovery.approve` | — | **definida no catálogo, sem nenhum papel associado na S3**; a recuperação administrativa continua exclusiva do operador (seção 7) |

`age.reclassify` e `legal_hold.release` ficam como permissões sensíveis com dois responsáveis, reautenticação em 10 minutos e, em S4, evento com a cadeia de hash.

## 7. Recuperação administrativa e a S3
A auditoria do PR #16 exigiu que contas comuns jamais aprovem recuperação e que o fluxo permaneça fail-closed até a S3. **Proposta:** a S3 só registra a permissão `recovery.approve` no catálogo, **sem associá-la a papel algum e sem função de verificador ou da aplicação**. Habilitar aprovação por papel é decisão separada, depois de definir os responsáveis reais, a custódia dos tokens e o ensaio em ambiente de teste (condições de ativação já registradas). Os gatilhos da S2 (prova do operador, atraso de 24 h, aprovadores distintos) permanecem a barreira.

## 8. Testes planejados (papéis PostgreSQL reais, banco descartável)
1. **Matriz de privilégios:** nenhum login (`app_admin`, `app_public`, verificador, comum) tem privilégio em tabelas de RBAC; `EXECUTE` exato (`auth_check_permission` só para `app_admin`; o restante fechado); funções do definer com `search_path` fixo.
2. **Negação por padrão:** usuário ativo `aal=2` sem concessão: recusado para todas as permissões; sessão `aal=1`, expirada, ociosa, revogada, usuário desativado ou em recuperação: recusado.
3. **Elevação e forjamento:** `app_admin` comprometido tenta `INSERT`/`UPDATE` em `role_assignments`, `set_config('app.actor_id'|'app.role', ...)`, `SET ROLE` para definer/migrator/superusuário, chamar funções internas, `search_path` hostil: sem efeito e sem escrita.
4. **Escopo etário:** `moderator_general` sobre entidade adulta recebe `not_found`; `moderator_adult` não pode ser concedido; concessão `adult` a quem não tem o papel adulto recusada por CHECK/trigger.
5. **Regras de concessão (contra o dono também):** ninguém concede a si mesmo; concedente precisa de `role.grant` vigente; validade máxima; concessão duplicada; papel de risco com um único responsável recusado; segundo responsável igual ao primeiro ou ao destinatário recusado; revogação imediata invalida a autorização na próxima chamada (inclusive com ação em voo, por bloqueio de linha).
6. **Catálogo e matriz imutáveis:** `UPDATE`, `DELETE`, `TRUNCATE` recusados; o hash da matriz está no manifesto e `db:verify-integrity` falha se alterado.
7. **Recuperação preservada:** as regressões da S2 (nenhum papel de aplicação/verificador aprova ou conclui recuperação; `recovery.approve` sem papel) continuam verdes.
8. **TypeScript:** `Actor` não fabricável (teste de tipo), `authorize` obrigatório (teste estático), recusa sem sessão e sem papel, ator sintético somente em teste.
9. **Sem vazamento:** tokens, hashes e identidades não aparecem em mensagens de erro, `auth_events` ou saída de processos.

## 9. Desempenho e SEO
- **Zero impacto no caminho público:** nenhuma página pública, sitemap, `robots` ou renderização consulta RBAC; as páginas continuam estáticas ou cacheáveis. RBAC existe apenas na área restrita (que continua `noindex` e fora do sitemap).
- Custo por chamada administrativa: uma consulta indexada por sessão e uma por (usuário, escopo) com concessões vigentes; índices parciais em `role_assignments (user_id) WHERE revoked_at IS NULL`. Sem cache de permissão no cliente nem no servidor da aplicação (um cache atrasaria a revogação); se medido necessário na S6, cache curto, em memória, invalidado por versão de concessão.
- O catálogo é pequeno e semeado; nenhum `JOIN` novo entra nas consultas das visões públicas.

## 10. Entrega em etapas (para o PR de implementação, após aprovação)
1. Migration `0008`: catálogo, matriz semeada, regras de `role_assignments`, pedidos de concessão, gatilhos, funções `auth_authorize`/`auth_check_permission`, manifesto e integridade.
2. Testes de banco com papéis reais (itens 1 a 7).
3. `Actor` opaco, `authorize` e testes de tipo e de arquitetura (item 8), sem rotas.
4. Comandos do operador para conceder e revogar papéis (com os mesmos gatilhos), sem interface.
5. Documentação (`DATABASE.md`, `DECISIONS.md`, plano de segurança) e `pnpm validate` com CI verde.

Sem nova dependência. Sem rota, interface, dado real, deploy ou migration em banco persistente.

## 11. Decisões pedidas ao proprietário (ChatGPT/proprietário)
- **D5 — matriz de papéis** da seção 6: aprovar, cortar ou ajustar permissões, em especial `trust_safety` (graves e `legal_hold`) e a separação do `admin`.
- **D6 — concessão exclusiva do operador na S3** (recomendado) ou concessão por `admin` com dois responsáveis já na S3.
- **D7 — validade máxima de concessão** (proposta: 180 dias com renovação explícita) e quais papéis exigem dois responsáveis (proposta: `trust_safety`, `admin`, `moderator_adult`).
- **D8 — `recovery.approve`:** manter apenas reservada (recomendado) até o ensaio de recuperação e a definição dos responsáveis reais.
- **D9 — papel adulto:** manter impossível de conceder até existir o registro formal de liberação de Adultos (+18) (recomendado).

## 12. Riscos e limites assumidos
- **Roubo de sessão** continua o limite honesto da autenticação: uma sessão `aal=2` válida age com os poderes **daquele** usuário e com autoria dele (mitigação: MFA, expiração curta, reautenticação para ações sensíveis, revogação imediata, S6/S7 para detecção).
- O **dono do esquema** (migrator) e o superusuário continuam raiz de confiança: podem alterar catálogo e concessões, mas os gatilhos e o `db:verify-integrity` tornam isso detectável; a cadeia de hash e a custódia externa da cabeça chegam na S4.
- O `authorize` do TypeScript é **conveniência e falha precoce**; a barreira real é a verificação repetida dentro de cada função de moderação (S4). Um bug na camada TypeScript não concede poder sobre o banco.
