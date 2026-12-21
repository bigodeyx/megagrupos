# S3 — RBAC, papéis e permissões: proposta técnica (revisão 2)

Status: **proposta aprovada (PR #18, merge `569f52b`) e IMPLEMENTADA na branch `feat/rbac-roles-permissions` (migration `0008`), aguardando revisão do PR de implementação. Nenhuma permissão está habilitada: todas nascem `reserved`, logo ninguém executa nada ao fim da S3. Sem rota, interface, conta, segredo, dado real, deploy ou migration em banco persistente.** Decisão D10: como o proprietário aprovou a proposta sem responder à D10, adotou-se a opção recomendada (serviços mantêm `Actor | null`; `null` é o ator estrutural de testes e dados sintéticos; a S4 fará o banco recusar decisões humanas sem ator validado). Escopo: somente a **autorização** (quem pode o quê, em qual escopo) e o **ator tipado** no servidor. Fora do escopo: funções de moderação, autoria gravada e cadeia de hash (S4); interface e login (S5); limites de uso e monitoramento (S6/S7). Adultos (+18) continua desativado, e **nenhuma autorização adulta pode existir na S3**.

Base: `docs/STAGE-5-SECURITY-PLAN.md` (seções 5 a 7), `docs/STAGE-5-S2-PROPOSAL.md` e a S2 integrada (PR #16, merge `3e7bac9`). Prioridades: **segurança, desempenho e SEO**.

## Decisões do proprietário já registradas (revisão do ChatGPT)
- **D5:** os cinco papéis da proposta. `admin` sem moderação; `auditor` somente leitura. Permissões sensíveis que dependem da S4 ficam **reservadas, sem caminho de execução antecipado**.
- **D6:** concessão e revogação de papéis **exclusivamente pelo operador** na S3. Nenhuma função de gestão de papéis exposta ao `app_admin` nesta etapa.
- **D7:** validade máxima de **180 dias**, renovação explícita e **dois responsáveis independentes** para `admin`, `trust_safety` e `moderator_adult`.
- **D8:** `recovery.approve` permanece reservada, sem atribuição a papéis e sem alterar a recuperação da S2.
- **D9:** `moderator_adult` e quaisquer autorizações adultas continuam impossíveis até a liberação formal de Adultos (+18).

## 1. O que a S2 já entrega e o que falta

| Já existe (S2, integrado) | Falta (S3) |
|---|---|
| `users`, `sessions` (`aal`, expiração, ociosidade, `reauthenticated_at`), `auth_resolve_session`, `auth_validate_session` para a aplicação, verificador separado | Dizer **o que** um usuário autenticado poderá fazer |
| `role_assignments` só como esquema (papel e escopo em texto livre, sem catálogo, sem regra, sem função que a leia, **vazia**: nada a escreve) | Catálogo fechado, regras de concessão pelo operador, leitura segura, testes |
| `Actor = null` nos serviços | Tipo `Actor` opaco emitido apenas por uma sessão validada, e `authorize` |
| Recuperação administrativa exclusiva do operador, com identidades de operador e provas | Reaproveitar o **mesmo mecanismo** de identidades do operador para conceder papéis |

A S3 **não** cria funções de moderação, não grava autoria em decisões e não altera `communities`, `submissions`, `reports` nem `moderation_events`: isso é a S4.

## 2. Princípios
1. **Falhar fechado.** Sem sessão válida, sem concessão vigente, sem permissão **habilitada** ou fora do escopo: recusa. A S3 não concede nenhum papel e semeia todas as permissões como **reservadas**: logo, **nada é autorizado** ao fim da S3, nem para quem recebesse um papel (seção 5).
2. **A autoridade é do banco.** Papel, escopo e permissão vêm de tabelas protegidas, nunca de dado do cliente, variável de sessão ou parâmetro `actor_*`.
3. **Mínimo privilégio e separação de funções:** papéis aditivos e explícitos.
4. **Isolamento geral/adulto (P1)** dentro da permissão: entidade fora do escopo do ator devolve `not_found`.
5. **Nada novo no caminho público** (seção 11).

## 3. Duas vias de concessão, separadas

A concessão de papéis tem **duas vias que não se misturam**, para que a S3 não dependa de uma sessão de operador que não existe:

| | **Via operacional (S3, única ativa)** | **Via por sessão AAL2 (futura, S5 ou depois)** |
|---|---|---|
| Quem age | Pessoa responsável **registrada** em `operator_identities` (S2), autenticada por **token de prova** verificado por trigger e nunca gravado | Usuário com `role.grant` vigente, sessão `aal=2` reautenticada em 10 min |
| Prova exigida | Identidade do operador (não há sessão do operador, e a S3 **não a exige**) | Sessão validada pelo banco |
| Ferramenta | `pnpm auth:operator` com a conexão do dono (processo separado do verificador e da aplicação) | Função `SECURITY DEFINER` futura, **não criada na S3** |
| Colunas | `granted_via = 'operator'`, `granted_by_operator` (FK), `granted_by` nulo | `granted_via = 'session'`, `granted_by` (FK `users`) |
| Estado na S3 | Ativa | **Reservada**: `CHECK (granted_via = 'operator')` impede a linha; a migration que abrir a via por sessão relaxa o `CHECK` e cria as funções, com nova revisão |

Regras da via operacional (impostas por trigger, **inclusive contra o dono**, no mesmo padrão da recuperação da S2):
- **Papéis comuns** (`moderator_general`, `auditor`): uma identidade de operador `responsible` autenticada abre e conclui.
- **Papéis de risco** (`admin`, `trust_safety`, `moderator_adult`): **duas** validações de duas identidades `responsible` **diferentes**, nenhuma delas quem abriu o pedido; a conclusão reconta apenas validadores ainda ativos. Não existe procedimento emergencial para concessão de papéis.
- Destinatário: usuário `active`. Não existe autoconcessão por construção (o operador não é um usuário), mas o trigger também recusa que um usuário seja destinatário de um pedido cujo `granted_by` (via futura) seja ele mesmo.
- **Validade:** `expires_at` obrigatório, no máximo 180 dias após a concessão. **Renovação explícita:** é um novo pedido, com as mesmas aprovações; ao concluir, a concessão anterior daquele (usuário, papel, escopo) é revogada na mesma transação. Nada renova sozinho.
- **Revogação** pelo operador autenticado (uma identidade basta, mesmo para papel de risco, para reduzir poder rápido): grava `revoked_at`, `revoked_by_operator` e motivo; nunca apaga.
- Tudo grava evento em `auth_events` (`role_grant_opened`, `role_grant_validated`, `role_granted`, `role_revoked`, `role_expired`), sem tokens.
- Tabelas: `role_grant_requests` (pedido imutável depois de criado, como `recovery_requests`: usuário, papel, escopo, validade pedida, quem abriu, provas transitórias nunca gravadas) e `role_grant_approvals` (validador, prova transitória). **Nenhum privilégio** para aplicação, público ou verificador.

## 4. Matriz papel × escopo × permissão

Escopos de **concessão**: `general`, `adult`, `global`. Escopos de **recurso**: `general` e `adult` (um recurso nunca é `global`). `global` cobre somente permissões marcadas `global_ok` (as não relacionadas a moderação).

| Papel | Escopo(s) de concessão permitido(s) | Escopo `global` | Escopo `adult` | Estado na S3 |
|---|---|---|---|---|
| `moderator_general` | `general` | **não** | **não** | concedível |
| `trust_safety` | `general` somente | **não** | **não** | concedível (dois responsáveis) |
| `admin` | `global` somente | sim (só `global_ok`) | **não** | concedível (dois responsáveis); **sem nenhuma permissão de moderação** |
| `auditor` | `global` somente | sim (só `global_ok`) | **não** | concedível; somente `audit.read` |
| `moderator_adult` | nenhum | **não** | (futuro) | **desabilitado**: `rbac_roles.enabled = false` |

Duas barreiras **independentes** contra autorização adulta, ambas no banco:
1. `CHECK` em `role_assignments`: `scope IN ('general','global')` (a migration que um dia liberar Adultos relaxa o `CHECK`, junto com o registro formal de liberação e a revisão do ChatGPT) e `rbac_roles.enabled` verdadeiro para o papel (trigger).
2. `auth_authorize` recusa `p_scope = 'adult'` **no código da função**, qualquer que seja o dado. Sem linha adulta possível, e mesmo que uma existisse por adulteração, a função não autoriza.

Pares `(papel, escopo)` válidos ficam em `rbac_role_scopes` (semeada, imutável): `moderator_general/general`, `trust_safety/general`, `admin/global`, `auditor/global`. Um trigger recusa qualquer concessão fora dessa tabela (por exemplo `trust_safety/global` ou `admin/general`).

## 5. Permissões catalogadas × operações efetivamente habilitadas

`rbac_permissions(permission, sensitive, needs_two_people, global_ok, status)` com `status IN ('reserved','enabled')`. **Todas nascem `reserved`.**

- **`reserved`:** o nome existe no catálogo e pode estar na matriz, mas **`auth_authorize` nunca o autoriza**, para ninguém. Não há função de moderação nem de autoria que o use (isso é S4).
- **`enabled`:** só quando a migration que entrega a operação correspondente (S4 em diante) muda o `status` daquela permissão, no mesmo PR e com o hash do catálogo no manifesto. Um trigger só aceita a transição `reserved → enabled` (nunca o inverso, nunca outra coluna); a matriz e os pares papel-permissão e papel-escopo são imutáveis.
- Catalogadas na S3 (todas `reserved`): `submission.review`, `submission.approve`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `report.resolve.grave`, `age.confirm`, `age.reclassify`, `legal_hold.release`, `verification.record`, `audit.read`, mais `recovery.approve`, **que não é atribuída a nenhum papel** (D8) e só existe para reservar o nome.
- **Não catalogadas:** `role.grant`, `role.revoke`, `user.invite`. A gestão de papéis e convites é operacional (via operador) na S3; essas permissões nascem com a via por sessão, numa migration futura.
- Consequência explícita: **ao fim da S3 ninguém pode executar nenhuma operação**, mesmo com papel concedido. A S3 entrega a **primitiva** de autorização e a prova de que ela falha fechada; a primeira permissão `enabled` chega com a primeira função da S4.
- Os papéis `admin` e `auditor` recebem na matriz somente `audit.read` (e `admin` nenhuma permissão de moderação, **verificado por teste sobre a matriz**: nenhum par `admin` com permissão de moderação). Para testar a emissão ponta a ponta, o teste habilita `audit.read` apenas **no banco descartável** (`UPDATE` permitido pela transição `reserved → enabled`), nunca em seed de produção.

## 6. Modelo de dados e funções (migration `0008`)

**Migration `0008` é aditiva e compatível com a `0007`:**
- Cria tabelas e funções novas; **não** remove, renomeia nem reescreve nenhum objeto da S2; não altera funções, triggers, grants nem o `search_path` da `0007`.
- Único ajuste em objeto existente: `ALTER TABLE role_assignments ADD COLUMN ... / ADD CONSTRAINT ...` (colunas novas anuláveis ou com valor padrão, mais `CHECK` e chaves estrangeiras). A tabela está **vazia** (nada a escreve na S2). A migration começa com uma **checagem prévia** (`DO`): se `role_assignments` tiver linhas, **aborta** com mensagem clara e não muda nada. Assim, não há reescrita nem validação cara, e não há como a `0008` perder dado.
- **Nenhuma concessão automática:** nenhum papel, usuário, operador, sessão ou linha em `role_assignments` é criado pela migration. O catálogo semeado (papéis, permissões `reserved`, matriz, pares papel-escopo) é configuração fixa, não dado de pessoa. Nenhum `GRANT` a papéis de login além do `EXECUTE` de `auth_check_permission` ao `megagrupos_app_admin`; sem `ALTER DEFAULT PRIVILEGES`.
- **Manifesto e verificação:** `db/schema-manifest.json` regenerado (tabelas, ACLs, triggers, funções, hash do catálogo e da matriz); regras novas em `db:verify-integrity`: nenhum login tem privilégio em `rbac_*`, `role_grant_*` ou `role_assignments`; `auth_authorize` sem `EXECUTE` para nenhum login; `auth_check_permission` só para `app_admin`; catálogo e matriz com o hash esperado; nenhuma permissão `enabled` na `0008`.
- Teste de compatibilidade: **todos os testes da S2 passam sem alteração** sobre o banco migrado até a `0008`, e a `0008` aplicada sobre um banco com a `0007` já migrada (cenário do ensaio) produz o mesmo manifesto que a aplicação em sequência.

Funções (todas `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC`):

| Função | `EXECUTE` | O que faz |
|---|---|---|
| `auth_authorize(p_token_hash, p_permission, p_scope, p_min_recent_seconds)` (interna) | **nenhum login**; só outras funções do definer (as da S4) | Resolve a sessão, as concessões e o catálogo sob os bloqueios da seção 7; devolve o ator **derivado das leituras** (usuário, papel efetivo, escopo) ou nada; **não autoriza** permissão `reserved`, escopo `adult` nem papel desabilitado; não aceita `actor_*` de ninguém |
| `auth_check_permission(p_token_hash, p_permission, p_scope)` | `megagrupos_app_admin` | Consulta somente leitura: chama `auth_authorize` e devolve o ator efetivo ou nada, **para o dono do próprio token** (mesma classe de exposição de `auth_validate_session`). Sem token válido, não revela nada. **Não é a barreira final:** as funções da S4 repetem a verificação **dentro da própria transação** |

Não existe função de concessão, revogação ou aprovação para nenhum login (D6). Conceder e revogar são `INSERT`/`UPDATE` do **dono**, guardados por triggers e feitos apenas por `auth:operator`.

## 7. Bloqueios e ordem transacional

**Ordem global de bloqueio (a mesma da S2, estendida):** `users` → `sessions` → `role_assignments` → recursos de negócio (S4: `communities`, `submissions`, `reports`). O catálogo (`rbac_*`) é imutável e **nunca é bloqueado** (leitura sem lock). Nenhuma rotina pode pegar um bloqueio de uma etapa anterior depois de uma posterior; isso evita *deadlock* entre autorização, revogação e desativação.

**Autorização** (`auth_authorize`, dentro da transação do chamador):
1. `SELECT ... FROM users WHERE id = <dono do token> FOR SHARE` (como `auth_resolve_session` na S2, sem alterá-lo);
2. `SELECT ... FROM sessions WHERE token_hash = ... FOR UPDATE` (a S2 já bloqueia a linha da sessão; validações da mesma sessão se serializam);
3. `SELECT ... FROM role_assignments WHERE user_id = ... AND scope ... AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`. Usa `clock_timestamp()` e não `now()`: em transação longa, `now()` é o início da transação e deixaria um papel expirado passar;
4. confere catálogo, matriz, escopo e `status = 'enabled'`.
Os bloqueios **ficam até o fim da transação do chamador**: a função da S4 que age sobre um recurso faz a autorização, depois a escrita, e só então confirma. Enquanto isso, a concessão e o usuário não podem mudar sob ela.

**Revogação, expiração e desativação** (`auth:operator`, uma transação):
1. `users FOR UPDATE` (o destinatário, ou o usuário a desativar);
2. `sessions` do usuário, quando aplicável;
3. `role_assignments ... FOR UPDATE` e `revoked_at = now()`.
Uma revogação espera as autorizações em andamento (que seguram `SHARE`) até elas confirmarem ou reverterem; **toda autorização que começa depois** relê a linha (`READ COMMITTED` reavalia a linha atualizada depois da espera) e vê `revoked_at`. Autorização iniciada **antes** da revogação confirmada conclui com a autoridade então vigente, na mesma transação, e a revogação passa logo depois: não existe janela em que uma ação comece depois de a revogação ter confirmado. Em isolamento mais forte, um conflito vira `serialization_failure`: **falha fechada** (a ação é recusada, não concluída com a autoridade antiga).

**Concessão:** `users FOR UPDATE` (destinatário) → inserção em `role_assignments`; o índice parcial único (uma vigente por usuário, papel, escopo) serializa concessões concorrentes. As aprovações do pedido seguem a regra de pedido aberto da recuperação (`recovery_approvals`): trigger com o pedido bloqueado pela PK e pela linha do pedido.

**Testes de corrida com várias conexões PostgreSQL reais** (conexões separadas, esperas observadas em `pg_stat_activity`, sem `sleep` cego):
1. A mantém uma transação aberta depois de `auth_authorize` bem-sucedido; B tenta revogar → B **espera** até A confirmar; depois a revogação conclui, e uma nova autorização é negada.
2. B revoga e não confirma; A chama `auth_authorize` → A **espera**; B confirma → A é **negada** (e o inverso com B revertendo: A é autorizada).
3. Desativação do usuário concorrente com autorização: sem ação concluída depois da desativação confirmada.
4. Expiração no limite: concessão que expira durante uma transação longa é negada pela segunda chamada (`clock_timestamp()`), não pela primeira.
5. Duas concessões idênticas simultâneas: uma vence, a outra recebe violação do índice único.
6. Duas validações do mesmo pedido de papel de risco em paralelo, e validação concorrente com revogação de um validador: a conclusão só passa com dois validadores ativos no instante de conclusão.
7. Mistura aleatória (autorizar, revogar, desativar, conceder, reautenticar) com N conexões: **nenhum `deadlock_detected` (40P01)**, nenhuma ação concluída depois da revogação confirmada, nenhuma linha órfã.

## 8. `Actor` opaco, `authorize` e testes de arquitetura (sem rotas)

**Como o `Actor` nasce (e só assim):**
- Módulo `src/auth/authorize.ts` exporta apenas `authorizeSession(pool, sessionToken, permission, scope): Promise<Actor | null>`. Ele chama `auth_check_permission` (com o `app_admin` real), e **somente com a resposta positiva do banco** cria o `Actor` por uma função **não exportada**.
- `Actor` é um tipo com marca (`unique symbol` não exportado), imutável (`Object.freeze`), e cada instância é registrada num `WeakSet` privado do módulo. `isActor(x)` (exportada) consulta o `WeakSet`: um objeto com a mesma forma criado por *cast* falha em **tempo de execução**, não só na compilação. O `Actor` carrega o usuário, o papel efetivo, o escopo e **a permissão para a qual foi emitido** (um ator de `audit.read` não vale para outra), e guarda o hash da sessão num campo privado não enumerável, para a S4 repetir a verificação no banco; `toJSON` e `toString` não expõem nada (nada de token, hash ou identificadores em log).
- Nenhum outro módulo importa o construtor, porque ele não é exportado; o ESLint (`no-restricted-imports`) e um teste de arquitetura proíbem importar `src/auth/authorize.ts` fora da lista explícita de módulos de entrada autenticados. **Na S3 essa lista é vazia**: não há rota, ação de servidor nem módulo de entrada.
- Um `Actor` só pode ser emitido quando existe permissão `enabled`. Como a S3 semeia todas como `reserved`, **nenhum `Actor` real é emitido em produção na S3**; os testes habilitam uma permissão só em banco descartável.

**`authorize(actor, permission, resource)`:** função pura de TypeScript chamada antes de cada serviço; confere `isActor`, a permissão do ator e o escopo do recurso; recusa `forbidden` ou `not_found` (escopo etário errado, sem confirmar a existência). É falha precoce e conveniência; **a barreira real continua no banco** (S4 repete dentro de cada função).

**Serviços na S3 (ponto de atenção para a revisão, D10):** o plano geral dizia que os serviços "passam a exigir ator" na S3. Exigi-lo agora significaria alterar o comportamento dos serviços (e os testes) sem a barreira correspondente no banco, o que antecipa a S4. **Proposta:** na S3, `Actor` passa a ser o tipo opaco, mas os serviços **mantêm** o parâmetro `Actor | null` com `null` como ator **estrutural** explícito (testes e sintéticos, sem decisão humana), sem mudança de comportamento. A exigência de ator humano (`null` deixa de compilar) entra junto com a S4, em que o banco recusa decisões humanas sem ator validado. Se o ChatGPT preferir a exigência já na S3, os serviços passam a receber `Actor` e os testes usam o banco descartável com permissão habilitada.

**Testes de arquitetura preservados e ampliados** (nada é afrouxado):
- **Mantém-se** o teste atual: nenhuma rota, ação de servidor, middleware ou instrumentação alcança `src/services` (grafo de importações + ESLint). A lista de permissão de módulos de entrada é **vazia** e só cresce por mudança revisada deste teste.
- Novo: `src/auth/authorize.ts` e `src/auth/actor.ts` só são importados por módulos da lista explícita (vazia) e por testes; o conjunto de exportações de `actor.ts` é fixo (teste estático): nenhum construtor.
- Novo: teste de tipo (`@ts-expect-error`) de que `{ ...} as Actor` e `Actor` literal não compilam sem *cast* e de que o *cast* falha em `isActor`; teste de que `toJSON` não vaza.
- Novo: nenhum módulo de `src/app`, `src/lib` ou `src/domain` importa `src/auth/**` (as rotas públicas continuam sem tocar em autenticação).

## 9. Papéis do banco e privilégios
Sem papel novo. `megagrupos_app_admin` ganha **somente** `EXECUTE` em `auth_check_permission`. Aplicação (`app_public`), verificador e login comum: nenhum acesso novo. Nenhum papel de login tem privilégio em `rbac_*`, `role_grant_*` nem `role_assignments` (matriz de privilégios por `has_table_privilege` e `has_function_privilege`, testada com logins reais). O verificador não ganha nada: a recuperação da S2 e a regra de que o verificador não aprova nem conclui permanecem testadas.

## 10. Testes planejados (papéis PostgreSQL reais, banco descartável, CI obrigatório)
1. **Privilégios:** nenhuma tabela nova acessível a nenhum login; `EXECUTE` exato; funções do definer com `search_path` fixo.
2. **Negação por padrão:** usuário ativo `aal=2` sem concessão: tudo negado. **Com papel concedido e permissão `reserved`: tudo negado.** Sessão `aal=1`, expirada, ociosa, revogada, usuário desativado ou em recuperação: negado.
3. **Elevação e forjamento** por `app_admin` comprometido: `INSERT`/`UPDATE` em `role_assignments` e tabelas de pedidos, `set_config('app.actor_id'|'app.role', ...)`, `SET ROLE` e `SET SESSION AUTHORIZATION`, chamada a `auth_authorize`, `search_path` hostil: sem efeito, sem escrita.
4. **Matriz papel × escopo:** todos os pares fora de `rbac_role_scopes` recusados (por exemplo `trust_safety/global`, `admin/general`, `moderator_general/global`); escopo `adult` e papel `moderator_adult` recusados por `CHECK`/trigger **e** por `auth_authorize`, inclusive com linha injetada por superusuário em teste (a função ainda nega); `admin` sem nenhuma permissão de moderação.
5. **Via operacional:** pedidos sem prova, com prova alheia, de identidade revogada, com identidade do tipo errado: recusados; papel de risco com um só validador ou com o mesmo validador duas vezes ou com o opener como validador: recusado; validade acima de 180 dias, sem validade, retroativa: recusada; renovação revoga a anterior na mesma transação; revogação grava quem e quando; token de prova nunca em tabela, erro, evento ou saída do processo (processo real).
6. **Corridas** da seção 7 (itens 1 a 7), com conexões reais.
7. **Catálogo:** `UPDATE`/`DELETE`/`TRUNCATE` recusados (exceto `reserved → enabled`); hash no manifesto; `db:verify-integrity` falha ao alterar a matriz.
8. **Compatibilidade 0007/0008** e migration sem concessão automática (tabelas de pessoas vazias; nenhuma permissão `enabled`; checagem prévia aborta com `role_assignments` não vazia).
9. **Regressões da S2:** nenhum papel de aplicação ou do verificador aprova, cancela ou conclui recuperação; `recovery.approve` sem papel; a recuperação continua exclusiva do operador.
10. **TypeScript:** `Actor` não fabricável, `isActor` em tempo de execução, `authorizeSession` recusa quando o banco recusa, ator de uma permissão não vale para outra.

## 11. Desempenho e SEO
- **Zero impacto no caminho público:** nenhuma página pública, sitemap, `robots` ou renderização consulta RBAC nem importa `src/auth/**` (teste de arquitetura). A área restrita continua `noindex` e fora do sitemap, e nem existe ainda.
- Custo por chamada administrativa futura: uma resolução de sessão (já existente) e uma leitura indexada de concessões vigentes (índice parcial em `role_assignments (user_id) WHERE revoked_at IS NULL`); o catálogo é minúsculo. **Sem cache de permissão** (atrasaria a revogação); cache curto só se medido necessário na S6, invalidado por versão de concessão.

## 12. Entrega em etapas (PR de implementação, depois da aprovação)
1. Migration `0008` (catálogo `reserved`, pares papel-escopo, endurecimento de `role_assignments`, pedidos de concessão, triggers, `auth_authorize`, `auth_check_permission`), manifesto e regras de integridade.
2. Testes de banco com papéis reais, incluindo as corridas com várias conexões.
3. Comandos do operador para abrir, validar, concluir e revogar concessões (processo do operador separado do verificador; reaproveita `operator_identities`).
4. `Actor` opaco, `isActor`, `authorize`, lista de entrada vazia e testes de tipo e de arquitetura, **sem rotas**.
5. Documentação, `pnpm validate` e CI verdes. Sem nova dependência.

## 13. Decisões e riscos
**Pendências para a aprovação final:**
- **D10:** serviços mantêm `Actor | null` na S3 (recomendado) ou já exigem `Actor` (antecipa parte da S4).
- Confirmar a matriz da seção 4 (`trust_safety` só `general`; `admin` e `auditor` só `global`; nenhum `global` para moderação) e o conjunto de permissões `reserved` da seção 5.
- Confirmar que revogar exige **uma** identidade de operador, mesmo para papel de risco (reduzir poder é a direção segura).

**Riscos e limites assumidos:**
- **Roubo de sessão** é o limite honesto da autenticação: uma sessão `aal=2` válida age com os poderes daquele usuário e autoria dele (MFA, expiração curta, reautenticação, revogação imediata; detecção na S6/S7).
- O **dono do esquema** e o superusuário continuam a raiz de confiança: podem alterar catálogo e concessões, mas gatilhos, manifesto e `db:verify-integrity` tornam isso detectável (a cadeia de hash e a custódia externa chegam na S4).
- A custódia dos tokens dos operadores e a definição dos responsáveis reais continuam condições de **ativação** (já registradas), não da S3.
- O `authorize` do TypeScript não é barreira: um bug nessa camada não concede poder sobre o banco, porque nada está `enabled` na S3 e a S4 repete a verificação dentro de cada função.
