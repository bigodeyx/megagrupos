# Etapa de segurança: plano de autenticação, autorização, privilégios do banco, autoria de eventos e liberação gradual

Status: **plano aprovado (PR #13). A etapa S1 (seções 6.1 a 6.5, parte de privilégios) está implementada no PR de S1: ver `docs/DATABASE.md`, "Papéis, privilégios e verificação de integridade". S2 a S7 continuam apenas planejadas.** Desvios da S1 em relação ao texto: os papéis da aplicação nascem `NOLOGIN` (login e senha habilitados por um operador, fora do repositório); `megagrupos_app_admin` não recebe, por enquanto, nenhuma escrita nem `EXECUTE` (nada de moderação humana antes de S2 a S4); após a auditoria do PR #14 `app_public` não tem nenhum grant direto em `submissions`, `submission_categories` e `reports` (apenas as visões públicas; entradas voltam com as funções da S6); `createSubmission` ainda lê `communities` para o aviso `already_listed` e por isso não roda com `app_public` (será uma função do definidor em S6); a regra de "gone" para slugs arquivados ainda não tem visão pública. O restante deste parágrafo descreve o plano original.

_Texto original:_ nada abaixo foi implementado além da S1. Não há autenticação, RBAC, migration, dependência, rota, formulário, interface, dado real nem deploy neste PR. Adultos (+18) continua **desativado** e exclusivamente em `megagrupos.com/adultos/`.

Base: `docs/STAGE-2-DELIVERY-3-PLAN.md` (seções 1.1, 8, 14), `docs/DECISIONS.md`, `docs/STAGE-2-DATABASE-PLAN.md` (seções 10 e 16), `docs/ARCHITECTURE.md` e o código integrado na `main` (`6e07da4`). Fontes externas (OWASP, NIST, W3C, PostgreSQL) são **citadas pelo nome, não foram lidas nesta sessão** e precisam ser consultadas antes de cada decisão marcada como **[DECISÃO DO PROPRIETÁRIO]** ou **[A VERIFICAR]**.

## 1. Ponto de partida (estado verificado no repositório)
| Item | Estado atual |
|---|---|
| Serviços internos (`src/services/`) | Existem e são testados. Recebem `Actor` **sempre `null`**. Nenhuma rota, ação de servidor, middleware ou instrumentação os alcança (teste de grafo de importações + regra de ESLint). |
| Banco | Migrations 0000 a 0005. Dono dos objetos e executor das migrations: `megagrupos_migrator`. `megagrupos_app` existe (login, sem DDL) e **não recebeu nenhum privilégio**: a aplicação ainda não consulta o banco. Testes usam o papel migrator em bancos descartáveis. |
| Integridade por trigger | Transições de estado, terminais imutáveis, histórico append-only (`23001`), evento obrigatório por mudança de status ou de classificação etária (`community_change_pending`, com `txid`), limites de categorias, travas de adulto real e de sintético publicado. |
| Autoria | `moderation_events.actor_id`, `verification_logs.actor_id`, `submissions.reviewed_by` e `reports.reviewed_by` são **nulos e sem chave estrangeira**. `age_rating_reviewed_at` é só um carimbo. |
| Funcionalidade pública | Nenhuma: sem cadastro, publicação, moderação, denúncias ou submissões públicas. |
| Pendências | **P1** isolamento etário; **P2** autenticação, RBAC e autoria confiável; **P3** privilégios mínimos e proteção de triggers; **P4** revisão do mecanismo de `txid` (seção 8). |

## 2. Princípios
1. **Nada público sem controles em camadas.** Cada função que escreve só é exposta depois de: autenticação (quando houver ator), autorização no servidor, validação, limite de uso, trilha de auditoria e teste que tente burlá-la.
2. **O banco é a última barreira, não a única.** O que o banco já impõe continua; os privilégios do papel da aplicação passam a limitar o que um bug ou uma invasão da aplicação consegue fazer.
3. **Privilégio mínimo e separação de funções.** Quem lê o catálogo público não escreve; quem escreve submissões não modera; quem modera não administra usuários; quem migra não roda a aplicação.
4. **Identidade verificável, nunca declarada pelo cliente.** O ator de uma decisão vem da sessão validada no servidor e é gravado pelo banco, não por um campo que a aplicação preenche livremente.
5. **Falhar fechado.** Sem ator, sem sessão válida, sem permissão, sem a flag de liberação: recusa. Todas as flags de liberação nascem desligadas.
6. **Adultos (+18) isolado.** Permissão, fila, rota e flag próprias; segue desativado até conformidade legal, verificação de idade e moderação (seção 9). O isolamento geral/adulto (P1) é testado em cada camada nova.
7. **Minimização (LGPD).** Sem contas de usuários públicos. Dados pessoais limitados aos contatos já previstos; nada de IP, user agent ou identificadores de dispositivo no banco de catálogo.
8. **Sem segredos em repositório, logs ou erros.** Credenciais só em variáveis de ambiente (`.env.local` ignorado pelo git localmente; cofre do provedor depois).

## 3. Modelo de ameaças (resumo)
| Ativo | Ameaça | Controle principal | Seção | Residual |
|---|---|---|---|---|
| Decisões de moderação e classificação etária | Alguém sem permissão decide; decisão atribuída a outra pessoa; adulteração posterior | RBAC no servidor, autoria gravada pelo banco, histórico append-only, cadeia de hash | 4, 5, 7 | Superusuário do banco |
| Conta de moderador | Roubo de credencial, força bruta, fixação ou roubo de sessão, CSRF | MFA obrigatório, sessões opacas no banco, cookies `__Host-`, limites, CSRF | 4 | Dispositivo comprometido |
| Banco | Injeção de SQL, aplicação comprometida alterando dados ou triggers | Consultas parametrizadas, papéis sem DDL e sem `TRIGGER`, funções do definidor, verificação de integridade | 6 | Superusuário do banco |
| Submissões e denúncias públicas | Spam, abuso de formulário, injeção de conteúdo, texto sensível em `details` | Limite de uso, escape na saída, tamanho máximo, fila, retenção | 9, 10 | Ataque distribuído |
| Dados pessoais (contatos) | Vazamento, retenção excessiva | Acesso só pela área restrita, funções de retenção, backups cifrados | 10 | Backups antigos |
| Isolamento geral/adulto | Vazamento de conteúdo adulto na área geral ou redirecionamento entre escopos | `resolveSlug`/`findBySlug` (P1), permissões separadas, testes por camada | 4.4, 9 | Erro humano de classificação |
| Cadeia de suprimentos | Dependência maliciosa ou comprometida | Versões exatas, lockfile, `allowBuilds` explícito, revisão de atualizações, CI com SHA fixo | 11 | Zero-day |
| Backups e restauração | Restauração que reintroduz dados apagados, quebra o mecanismo de `txid` | Procedimento escrito e testado | 8 | Atraso na detecção |

## 4. Autenticação e sessões

### 4.1 Escopo e decisão de produto
- **Somente a equipe interna tem conta** (moderadores, administradores). Visitantes **não** têm contas: submissões e denúncias são anônimas, o que remove uma classe inteira de riscos e de dados pessoais. Nenhum login público.
- Cadastro de usuários internos **somente por convite** de um administrador; sem autoatendimento.

### 4.2 Opções de mecanismo **[DECISÃO DO PROPRIETÁRIO] [A VERIFICAR]**
Antes de escolher, consultar a documentação oficial atual, a manutenção, a licença, o custo, a região dos dados e a conformidade com a LGPD de cada candidato. Critérios fixos: MFA obrigatório; sessões revogáveis; sem senha em texto, nem em logs; trilha de eventos de autenticação; funciona com o servidor do Next.js sem expor segredos no cliente; sem dependência de uma única conta de terceiro para o acesso de emergência.
| Opção | Ideia | Pontos a verificar |
|---|---|---|
| A. Sessões próprias em PostgreSQL + passkeys (WebAuthn) como método principal, com TOTP como alternativa | Mais controle e menos dados com terceiros; exige implementação cuidadosa e testes | Biblioteca de WebAuthn (manutenção, auditoria), recuperação de conta, esforço |
| B. Biblioteca de autenticação de código aberto integrada ao Next.js | Reduz código próprio; ainda exige sessões no banco, MFA e revisão de configuração | Estado atual do projeto escolhido, suporte a MFA/passkeys, formato do adaptador |
| C. Provedor de identidade gerenciado | Menos código; cria dependência, custo e dados em terceiros | Preço atual, região, SLA, exportação de dados, bloqueio por custo |
**Recomendação provisória:** A ou B, com usuários e papéis **no nosso banco**, e passkeys mais TOTP. Reservar C apenas se o proprietário preferir terceirizar a operação; nesse caso a autorização (RBAC) continua no nosso banco. Nenhuma instalação de dependência sem aprovação explícita (regra do projeto).

### 4.3 Requisitos de senhas e fatores (se houver senha)
Preferir **sem senha** (passkey). Se houver senha: comprimento mínimo longo e verificação contra senhas vazadas conhecidas, sem regras de composição obrigatória, hash com algoritmo de custo adaptativo recomendado atualmente (confirmar: Argon2id ou equivalente), limite de tentativas sem revelar se o usuário existe, nada de dicas ou perguntas secretas. Referências: NIST SP 800-63B e OWASP Authentication Cheat Sheet **[A VERIFICAR]**.

### 4.4 Sessões
- **Opacas e do lado do servidor:** token aleatório de pelo menos 256 bits, gravado no banco apenas como hash; tabela com usuário, criação, último uso, expiração, método de autenticação (`aal`), `user_agent` resumido e IP **somente** se a análise de privacidade permitir, nesta tabela restrita e com retenção curta.
- **Cookie:** prefixo `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict` (ou `Lax` se um fluxo de login exigir), sem `Domain`, `Path=/`. Nunca `localStorage`.
- **Validade:** ociosidade de 30 minutos e duração absoluta de 8 horas para moderadores (valores iniciais **[DECISÃO DO PROPRIETÁRIO]**); reautenticação recente (por exemplo 10 minutos) para ações sensíveis (seção 5.3).
- **Rotação** do identificador no login e em mudança de privilégio; **revogação** imediata ao desativar o usuário ou mudar papéis; encerramento de todas as sessões em suspeita de comprometimento.
- **CSRF:** `SameSite` mais verificação de `Origin`/`Host` em toda mutação, mais token por sessão nos formulários. Nenhuma mutação por `GET`.
- **Cabeçalhos da área restrita:** `Cache-Control: no-store`, `X-Robots-Tag: noindex`, CSP restritiva (a CSP geral foi adiada para esta etapa: iniciar em `Report-Only`, depois endurecer), `frame-ancestors 'none'`. A área restrita fica fora do sitemap e do `robots` público e **separada** de `/adultos/`.
- **Limites de uso** no login e na recuperação (por conta e por origem), respostas uniformes, atraso progressivo, alerta ao proprietário em picos.
  - *Nota (critério inalterado):* o limite por origem depende de uma garantia verificável do provedor sobre o endereço do cliente, que ainda não existe. A proposta pendente (D48 e D51) está em `docs/STAGE-5-S5-VERIFIER-HARDENING.md`.
- **Eventos de autenticação** (login, falha, MFA, revogação, mudança de papel) em tabela de auditoria própria, sem segredos.

### 4.5 Recuperação de conta e emergência
Procedimento escrito: dois fatores cadastrados por usuário, códigos de recuperação de uso único guardados fora do sistema, e um papel administrativo de reserva sob controle do proprietário. Recuperação de um administrador exige validação fora de banda. Teste da recuperação antes de liberar.

## 5. RBAC e identidade do moderador (P2)

### 5.1 Papéis (propostos)
| Papel | Pode | Não pode |
|---|---|---|
| `moderator_general` | Ver filas gerais; aprovar, rejeitar e marcar submissões; decidir denúncias não graves; suspender, restaurar e arquivar comunidades **gerais**; registrar verificações | Qualquer coisa adulta; denúncias graves; gerir usuários |
| `moderator_adult` | O mesmo no escopo adulto. **Só existirá quando Adultos (+18) for liberado** | Gerais, a menos que também receba o papel geral |
| `trust_safety` | Denúncias graves (`illegal`, `minors`, `non_consensual_intimate`) e `legal_hold`, conforme procedimento jurídico aprovado | Alterar o catálogo fora do procedimento |
| `admin` | Gerir usuários, papéis e convites; ver a auditoria | Decidir moderação (separação de funções), alterar auditoria |
| `auditor` (somente leitura) | Ler trilhas e relatórios de integridade | Qualquer escrita |
Papéis são **aditivos e explícitos**; ninguém tem todos por padrão. O papel adulto é independente e nasce sem nenhum usuário.

### 5.2 Autorização no servidor
- Função única `authorize(actor, permission, resource)` chamada **antes** de cada serviço; permissões nomeadas (`submission.approve`, `community.suspend`, `report.resolve.grave`, `age.reclassify`, `legal_hold.release`...), nunca papéis soltos no código.
- **Ator tipado:** o parâmetro `Actor` dos serviços deixa de ser `null` e passa a ser um tipo que só pode ser construído pela camada de sessão (tipo opaco/branded, construtor não exportado). Uma rota não consegue "inventar" um ator. Teste de tipo e de arquitetura.
- **Novo teste de arquitetura:** a regra atual (nenhuma rota alcança `src/services`) é substituída por uma **lista de permissões explícita**: somente os módulos de entrada autenticados (por exemplo `src/server/admin/**`) podem importar os serviços, e cada função exportada deles precisa chamar `authorize` (verificação estática e teste de integração que tenta chamar sem sessão e sem papel e espera recusa).
- Escopo etário **dentro** da permissão: `community.suspend` vale para um escopo; um moderador geral agindo sobre entidade adulta recebe `not_found`, não `forbidden` (mesma regra de P1: não confirmar existência).
- Autorização **não** depende de dados do cliente (papel, escopo e ator vêm da sessão e do banco).

### 5.3 Ações sensíveis
Exigem reautenticação recente e, quando indicado, **dois responsáveis distintos** (regra dos quatro olhos): confirmar classificação etária (`confirm_age_rating`), reclassificar para adulto, liberar `legal_hold`, restaurar conteúdo suspenso por motivo grave, conceder ou revogar papéis. O segundo responsável não pode ser o primeiro nem alguém com o papel apenas de auditoria. Tabela de solicitações pendentes de segunda aprovação (migration futura).

## 6. Privilégios mínimos no PostgreSQL (P3)

### 6.1 Papéis do banco (propostos)
| Papel | Login | Função | Privilégios |
|---|---|---|---|
| `megagrupos_migrator` | sim, usado só por `db:migrate` e CI | Dono dos objetos; executa DDL | Dono de tabelas, funções e triggers. **Nunca usado pelo servidor da aplicação.** |
| `megagrupos_app_public` | sim | Leitura do catálogo público; criação de submissões e denúncias | Só o necessário (6.2) |
| `megagrupos_app_admin` | sim | Operações da área restrita | Só execução das funções de moderação e leituras de filas; separado do papel público |
| `megagrupos_definer` | **não** (`NOLOGIN`) | **Dono apenas das funções `SECURITY DEFINER` de moderação e internas** (6.3) | Somente os privilégios de DML que cada função precisa nas tabelas que ela escreve (concedidos por `megagrupos_migrator`); não é dono de tabelas, não cria objetos, sem `LOGIN`, sem associação a outros papéis |
| `megagrupos_readonly` | opcional | Relatórios e verificação de integridade | `SELECT` nos catálogos do sistema e nas tabelas de auditoria |
**Propriedade dos objetos (explícita):** `megagrupos_migrator` é dono de **tabelas, visões, sequências, triggers e funções de gatilho** (o esquema) e executa as migrations; ele **não** é usado pela aplicação. `megagrupos_definer` é dono **apenas das funções `SECURITY DEFINER`** (criadas e transferidas pelo migrator por `ALTER FUNCTION ... OWNER TO megagrupos_definer` na migration). Os papéis `megagrupos_app_public` e `megagrupos_app_admin` **não são donos de nenhum objeto, não têm `CREATE` em nenhum esquema, não podem `ALTER`/`DROP`/`CREATE OR REPLACE` nada, não são membros de `megagrupos_migrator` nem de `megagrupos_definer` e não têm `SET ROLE` para eles**; recebem somente `USAGE` no esquema e `EXECUTE`/`SELECT`/`INSERT` do que a seção 6.2 lista. O `db:verify-integrity` confere o dono de cada objeto contra o manifesto.
Todos: `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, `CONNECTION LIMIT` definido, `statement_timeout` e `idle_in_transaction_session_timeout` por papel, `search_path` fixo por papel, senha forte no cofre/ambiente, autenticação `scram-sha-256` e acesso restrito por `pg_hba.conf` (local; remoto só com decisão explícita e TLS).

### 6.2 Concessões por tabela (rascunho)
| Tabela | `app_public` | `app_admin` | Observação |
|---|---|---|---|
| `communities`, `categories`, `community_categories` | `SELECT` por **visões** que já filtram (publicado e escopo geral) | `SELECT` por visões de fila; **sem** `UPDATE` direto | Mudanças de estado só pelas funções da 6.3 |
| `submissions`, `submission_categories` | `INSERT` (colunas explícitas, sem `status`, `reviewed_*`, `community_id`) | `SELECT`; mudanças só por função | O trigger `born_received` e os `CHECK` continuam |
| `reports` | `INSERT` (colunas explícitas **sem** `status`, `legal_hold`, `resolved_at`, `reviewed_by`, `resolution_note`) | `SELECT`; mudanças por função | `legal_hold` é atribuído **pelo banco** (6.2.1); a aplicação pública nunca o define |
| `verification_logs`, `moderation_events`, `slug_redirects` | **nada** | `SELECT`; escrita só por função | Append-only já imposto por trigger |
| `community_change_pending` | nada | nada | Só os triggers escrevem |
| `users`, `sessions`, `role_assignments`, auditoria | nada | conforme módulo de autenticação | Futuras tabelas, com o mesmo critério |
Regras gerais: **nunca** conceder `TRUNCATE`, `TRIGGER`, `REFERENCES`, `CREATE` em esquema, nem a posse de objetos; `REVOKE ALL ON SCHEMA public FROM PUBLIC`; `ALTER DEFAULT PRIVILEGES` para que novos objetos não herdem concessões; nenhuma associação a papéis `pg_*` (como `pg_write_all_data`); nenhum `SET ROLE`; `session_replication_role` e `GRANT SET ON PARAMETER` negados.

### 6.2.1 `legal_hold` em denúncias graves: atribuição automática pelo banco
Hoje o banco **exige** `legal_hold = true` para os motivos `illegal`, `minors` e `non_consensual_intimate` (`CHECK reports_grave_reason_has_legal_hold`), e a coluna nasce `false`. Com `app_public` sem `INSERT` em `legal_hold`, o `INSERT` de uma denúncia grave **falharia no CHECK**. Mecanismo proposto (migration futura, parte de S1):
- **Trigger `BEFORE INSERT` em `reports`** (função de gatilho de `megagrupos_migrator`, **sem** `SECURITY DEFINER`, pois só altera `NEW` e não precisa de privilégio extra): define `NEW.legal_hold := (NEW.reason IN ('illegal', 'minors', 'non_consensual_intimate'))`, **ignorando qualquer valor enviado pelo cliente**, tanto para ligar quanto para desligar. Como o `BEFORE INSERT` roda antes dos `CHECK`, a restrição existente continua como rede de segurança e **não é enfraquecida**. Por não depender de coluna concedida, funciona igual para `app_public`, `app_admin` e para o serviço `createReport` (que deixa de enviar a coluna).
- **Bloqueio contra liberação indevida preservado:** o gatilho atual `reports_legal_hold_release_blocked` (0005) já recusa `legal_hold: true → false` para qualquer `UPDATE`, e `reports_legal_hold_keeps_contact` mantém o contato. O `BEFORE INSERT` não os altera. A **liberação** de uma retenção legal (hoje impossível) só poderá existir como função `SECURITY DEFINER` própria, restrita ao papel `trust_safety`, com segunda aprovação, motivo e evento, e exige **migration e revisão específicas**; até lá, ninguém libera.
- **Alterar o motivo depois** (por exemplo de `spam` para `illegal`) só por função de moderação, que liga a retenção; nunca desliga.
- **Testes planejados com `app_public` real:** (a) `INSERT` de denúncia grave sem informar `legal_hold` resulta em `legal_hold = true`; (b) o mesmo informando `legal_hold = false` (se a coluna fosse concedida em teste de regressão) continua `true`; (c) denúncia não grave informando `legal_hold = true` fica `false`; (d) tentativas de `INSERT` com a coluna `legal_hold` (ou `status`, `resolved_at`, `reviewed_by`) pelo papel público: `42501`; (e) `UPDATE reports SET legal_hold = false` por `app_public`, `app_admin` e pelo próprio dono: recusado (`42501` para a aplicação, `23514 reports_legal_hold_release_blocked` para o dono); (f) `ALTER TABLE ... DISABLE TRIGGER` pela aplicação: `42501`; (g) o contato de denúncia com retenção não é purgado.

### 6.3 Funções do definidor para as escritas sensíveis
- As operações de moderação (aprovar, suspender, restaurar, arquivar, reclassificar, resolver denúncia, registrar verificação) viram **funções SQL/PL/pgSQL** de `megagrupos_definer`, com `SECURITY DEFINER`, `SET search_path = pg_catalog, public` (já é o padrão do projeto), nomes de objetos qualificados, `REVOKE EXECUTE ... FROM PUBLIC` e `GRANT EXECUTE` somente ao papel que precisa.
- Cada função **valida o ator** (seção 7), aplica a regra e escreve o evento na mesma transação. A aplicação deixa de ter `UPDATE` direto em `communities`; o evento obrigatório e o ator passam a ser impostos por quem tem o privilégio, não por convenção.
- Risco conhecido de `SECURITY DEFINER`: sequestro de `search_path` e elevação por parâmetros. Mitigações: `search_path` fixo, sem SQL dinâmico com entrada do cliente, testes que chamam as funções com papéis sem permissão e com entradas hostis.

### 6.4 Proteção contra alteração de triggers e funções
- **Quem altera triggers é o dono da tabela** (ou superusuário). Como os papéis da aplicação não são donos e não têm `TRIGGER`, não conseguem criar, desabilitar nem remover triggers, nem alterar funções (`CREATE OR REPLACE` exige posse). Isto é testado com um papel restrito real.
- **Verificação de integridade do esquema** (`db:verify-integrity`, script e job de CI, e execução periódica depois do deploy): compara com um manifesto versionado (gerado a partir das migrations) todos os triggers (nome, tabela, habilitado = `O`, adiável), as funções (hash do corpo, `search_path`, `SECURITY DEFINER`, dono), as restrições e as concessões; falha se houver diferença, incluindo `tgenabled <> 'O'`. Detecta alteração feita por superusuário, que nenhum privilégio impede.
- **Gatilho de evento (`event trigger`) opcional**, criado por superusuário, que registra ou bloqueia `ALTER TABLE ... DISABLE TRIGGER`, `DROP TRIGGER` e `CREATE OR REPLACE FUNCTION` fora do papel migrator **[A VERIFICAR]** (exige superusuário e cuidado operacional).
- **Superusuário** do PostgreSQL: conta de emergência fora da aplicação, com uso registrado; ninguém a usa para trabalho cotidiano; migrations por `megagrupos_migrator`.
- O mecanismo de `community_change_pending` usa `pg_trigger_depth()` e `txid`; ambos pressupõem papéis sem poder de criar triggers. Esse pressuposto passa a ser **testado** (tentativas de criar função/trigger e de gravar na tabela por papel restrito).

### 6.5 Testes de privilégios (a implementar)
Além dos testes das seções 6.2.1, 7.2 (item 8) e 8.3:
Os testes de integração passam a rodar também **como `app_public` e `app_admin` reais** (em banco descartável): tentativas de `UPDATE communities`, `DELETE`, `TRUNCATE`, `CREATE TRIGGER`, `ALTER TABLE ... DISABLE TRIGGER`, `DROP FUNCTION`, `SET session_replication_role`, leitura de tabelas negadas e de colunas negadas, `INSERT` com colunas proibidas (`status`, `legal_hold`). Todas devem falhar com o SQLSTATE esperado (`42501`), e o caminho feliz de cada papel deve funcionar.

## 7. Autoria verificável dos eventos de moderação

### 7.1 Meta
Cada decisão aponta para **uma pessoa identificada, com sessão válida e permissão no momento da ação**, e essa ligação não pode ser fabricada nem alterada pela aplicação comum.

### 7.2 Desenho proposto
**Premissa de ameaça:** um cliente SQL com as credenciais de `megagrupos_app_admin` (por exemplo, após invasão da aplicação) consegue executar `SET`, `set_config()` e chamadas diretas a qualquer função em que tenha `EXECUTE`. Portanto **nenhuma variável de sessão ou de transação (`set_config`/`current_setting`) vale como prova de identidade**, e nenhum parâmetro `actor_id`, `actor_role` ou `permission` recebido de quem chama é confiável.
1. **Tabelas futuras (migrations):** `users` (identificador interno, e-mail, estado, criado/desativado), `role_assignments` (usuário, papel, escopo, quem concedeu, validade, revogação), `sessions` (apenas o **hash** do token, usuário, `aal`, expiração, `reauthenticated_at`, revogação) e `auth_events`. As colunas `actor_id`/`reviewed_by` ganham **chave estrangeira** para `users` (RESTRICT; usuário nunca é apagado, só desativado). Essas tabelas pertencem a `megagrupos_migrator`; nenhum papel da aplicação tem `INSERT`, `UPDATE`, `DELETE` ou `SELECT` direto nelas (apenas `EXECUTE` das funções da seção 6.3).
2. **A prova de identidade é a credencial de sessão, validada dentro da própria função privilegiada.** Cada função de moderação (`SECURITY DEFINER`, seção 6.3) recebe como parâmetro o **token de sessão em texto (ou o seu identificador opaco)** e, **dentro da mesma transação e sob bloqueio de linha**, faz tudo isto antes de qualquer escrita:
   - calcula o hash do token e busca a sessão em `sessions` (registro protegido pelo banco): não revogada, não expirada (ociosidade e duração absoluta), `aal` suficiente;
   - confirma `users.state = 'active'`;
   - resolve o papel e o escopo em `role_assignments` (concessão vigente, não revogada) e verifica que a **permissão nomeada** da função pertence a esse papel **e** ao escopo etário do recurso (geral/adulto);
   - exige `reauthenticated_at` recente quando a ação é sensível (seção 5.3) e, quando a regra pedir, a **segunda aprovação** de outro usuário válido;
   - só então executa a regra e grava o evento com `actor_id`, `actor_role` e `permission` **derivados dessas leituras**, nunca de parâmetros.
   Assim, um `app_admin` comprometido que **não possui um token de sessão válido** não consegue agir; e quem possui um token válido só consegue o que **aquele** usuário pode, com autoria dele (limite honesto: roubo de sessão, tratado na seção 4 com MFA, expiração curta, reautenticação e revogação).
3. **O contexto transacional é apenas auxiliar.** Se uma função validada gravar `set_config(..., true)` para que triggers do mesmo comando leiam o ator, esse valor **não é aceito** pelos triggers como prova: o trigger de evento **revalida** gravando o ator por uma **função interna de posse de `megagrupos_definer`**, sem `EXECUTE` para a aplicação, e confere que a chamada veio de uma função validada (`pg_trigger_depth()` e uma marca de transação que só a função interna escreve em tabela protegida, não em variável de sessão). O `actor_id` do evento **nunca** vem de `current_setting` sem essa revalidação; `app_admin` não pode escolher `actor_id` nem `actor_role` livremente. Alternativa mais simples e preferível: o trigger de evento **não lê contexto algum**; a própria função validada insere o evento com o ator derivado, e o trigger só recusa eventos de moderação cujo `actor_id`/`actor_role` não correspondam a uma linha de "autorização consumida" criada na mesma transação pela função validada (tabela protegida, sem privilégio para a aplicação).
4. **Autenticação e autoria são obrigatórias independentemente de `MODERATION_ENABLED`.** A flag apenas controla se a funcionalidade está exposta; **a regra do banco vale sempre**: qualquer evento de decisão humana (`approve`, `reject`, `suspend`, `restore`, `archive`, `reclassify_age`, `confirm_age_rating`, resolução de denúncia, `legal_hold`) sem ator validado é **recusado**, com a flag ligada ou desligada. Desligar a flag nunca abre um caminho sem identidade.
5. **Eventos estruturais continuam distinguíveis das decisões reais.** Os eventos e decisões criados antes desta etapa (testes, sintéticos, serviços com `Actor = null`) recebem `actor_kind = 'structural'`; decisões humanas recebem `actor_kind = 'human'` com `actor_id` obrigatório (CHECK: `human` exige `actor_id` não nulo e `structural` exige nulo). `structural` só pode ser gravado pelo papel migrator e por fixtures sintéticas (linhas com `is_synthetic`); a aplicação não consegue gravar `structural` em dado real. Relatórios e a regra de publicação **ignoram** eventos `structural` como prova de decisão.
6. **Dois responsáveis** nas ações sensíveis: tabela de aprovações (protegida) com os dois atores; a função só conclui se ambos forem distintos, válidos, com papéis adequados e dentro da validade.
7. **Evidência de adulteração:** cadeia de hash no `moderation_events` (cada linha guarda o hash da anterior e o hash dos campos canônicos, incluindo `actor_id`, `actor_role`, `permission`). `db:verify-integrity` recalcula. Âncoras periódicas da cabeça da cadeia fora do banco (por exemplo, no armazenamento de backup, ou em registro assinado) **[DECISÃO DO PROPRIETÁRIO]**. Prova que **houve** alteração; não impede um superusuário, mas torna a mudança detectável.
8. **Testes planejados de falsificação (com `app_admin` e `app_public` reais, em banco descartável):**
   - `SELECT set_config('app.actor_id', '<id de outro usuário>', true)` (e variantes de nome) seguido de chamada à função de moderação: o evento **não** pode registrar esse ator; a chamada sem token válido falha;
   - `SET`/`SET LOCAL`/`RESET`/`ALTER ROLE ... SET` da variável personalizada não altera o ator gravado, nem o papel efetivo;
   - chamada direta às funções privilegiadas **sem** token, com token expirado, revogado, de usuário desativado, de papel sem a permissão, de escopo errado (moderador geral sobre entidade adulta devolve `not_found`), sem reautenticação recente, e com a segunda aprovação do **mesmo** usuário: todas recusadas, sem escrita nem evento;
   - chamada às funções internas e às tabelas protegidas (`sessions`, `role_assignments`, autorizações consumidas): `42501`;
   - `INSERT` direto em `moderation_events` com `actor_id`/`actor_role` forjados, e `UPDATE`/`DELETE` do histórico: recusados;
   - troca de papel: `SET ROLE`, `SET SESSION AUTHORIZATION`, `RESET ROLE` para `megagrupos_migrator`/`megagrupos_definer`/superusuário: negados (papéis sem `SET` e sem associação);
   - `SECURITY DEFINER` com `search_path` hostil (esquema do atacante com função homônima): sem efeito;
   - concorrência: revogar a sessão ou o papel durante a ação não deixa a ação concluir com a autorização antiga (bloqueio de linha);
   - com `MODERATION_ENABLED=false`, as mesmas tentativas continuam recusadas (a regra é do banco);
   - eventos `structural` não aceitos para dado real e ignorados como prova de decisão.

### 7.3 `age_rating_reviewed_at`
Deixa de ser um simples carimbo: a regra de publicação passa a exigir um evento `confirm_age_rating` com ator identificado e papel adequado (e segunda aprovação para o escopo adulto). Sem isso a publicação segue estruturalmente impossível (como hoje, por falta de rota e de papel).

## 8. Revisão do mecanismo de `txid` após restauração e troca de cluster (P4)
`community_change_pending` guarda `txid_current()` para distinguir a transação corrente de linhas antigas. Análise e plano:
- **Comportamento seguro por construção:** uma linha antiga e já correspondida é inerte; nunca justifica um evento novo. Se, depois de uma restauração em outro cluster (contador de transações reiniciado), uma transação nova tiver o **mesmo** `txid` de uma linha antiga, o efeito é uma **recusa indevida e transitória** (a nova mudança encontra a linha "da própria transação" e viola a unicidade); a transação seguinte tem outro `txid` e substitui a linha. Nunca há aceitação indevida.
- **Como a tabela pode ser limpa, dado o guarda.** O gatilho `community_change_pending_guard` é `BEFORE INSERT OR UPDATE OR DELETE ... FOR EACH ROW` e recusa escrita direta (só aceita em `pg_trigger_depth() >= 2`, isto é, vinda dos outros triggers). Portanto **`DELETE` direto é recusado, também para o dono**, de propósito. A limpeza de manutenção usa **`TRUNCATE`**, que **não dispara gatilhos de linha** e **não existe `BEFORE TRUNCATE` nesta tabela** (diferente de `moderation_events`, `slug_redirects` e `verification_logs`, que têm `*_no_truncate`). `TRUNCATE` exige ser o **dono da tabela** (`megagrupos_migrator`) ou o privilégio `TRUNCATE`, que **nenhum papel da aplicação recebe**. Isto é uma **propriedade a confirmar por teste** (o teste da seção 8.3 deve falhar se uma migration futura adicionar `BEFORE TRUNCATE` à tabela ou conceder `TRUNCATE` à aplicação). **`TRUNCATE` nunca é aplicado a `moderation_events`, `verification_logs` nem `slug_redirects`.**
- **8.1 Procedimento controlado de manutenção** (executado pelo proprietário do banco, com `megagrupos_migrator`, nunca pela aplicação; registro de quem executou e quando):
  1. **Aplicação desligada** (todos os processos que usam `megagrupos_app*` parados e conexões encerradas) e **sem transações concorrentes**: conferir `pg_stat_activity` sem sessões de aplicação e `pg_prepared_xacts` vazio (transações preparadas pendentes impediriam a garantia).
  2. **Verificação prévia:** `SELECT count(*) FROM community_change_pending WHERE NOT matched` **deve ser 0**. Se houver linha não correspondida, **não limpar**: é uma mudança de status ou de classificação etária sem evento, o que indica inconsistência a investigar (a restauração não é liberada até explicar).
  3. **Fotografia do histórico:** registrar `count(*)`, o maior `id`, o hash da cabeça da cadeia (seção 7.2) e um resumo (`md5` sobre os campos canônicos, ordenado) de `moderation_events`, e as contagens de `verification_logs` e `slug_redirects`.
  4. **Limpeza:** `TRUNCATE community_change_pending;` em transação própria (`TRUNCATE` bloqueia a tabela com `ACCESS EXCLUSIVE`, o que reforça a ausência de concorrência).
  5. **Comprovação de que o histórico não mudou:** repetir a fotografia do passo 3 e exigir igualdade exata (contagem, maior `id`, cabeça da cadeia e resumo) em `moderation_events`, `verification_logs` e `slug_redirects`; exigir `count(*) = 0` em `community_change_pending`.
  6. **Verificação do esquema pós-restauração:** `db:verify-integrity` (seção 6.4): todos os triggers presentes e habilitados (`tgenabled = 'O'`), funções com o corpo e o `search_path` esperados, restrições, **privilégios** (nenhuma concessão fora do manifesto, nenhuma posse pela aplicação) e a cadeia de hash íntegra.
  7. **Teste de fumaça com dados sintéticos** em transação com `ROLLBACK`: uma mudança de status sem evento é recusada; uma com evento é aceita; uma segunda mudança do mesmo tipo na mesma transação é recusada.
  8. Só então religar a aplicação. Qualquer falha em 2, 5, 6 ou 7 **interrompe** o procedimento e mantém a aplicação desligada.
- **8.2 Restauração propriamente dita:** (1) restaurar em ambiente isolado primeiro; (2) conferir que papéis, concessões e propriedade vieram corretos (`pg_dump` com `--no-owner`/`--no-privileges` **não** serve sem reaplicar o manifesto; preferir restauração que preserve propriedade e depois verificar); (3) executar 8.1; (4) comparar contagens e a cadeia com a fotografia feita antes do backup; (5) liberar.
- **8.3 Testes (banco descartável, sem dados reais):** (a) simular linha antiga com `txid` igual ao da transação corrente e provar a recusa segura e a recuperação na transação seguinte; (b) provar que `DELETE` direto na tabela é recusado também para o dono, e que `TRUNCATE` pelo dono funciona; (c) provar que papéis da aplicação **não** conseguem `TRUNCATE` (`42501`); (d) provar que, após o `TRUNCATE`, `moderation_events`, `verification_logs` e `slug_redirects` ficam idênticos (contagem, `id`, resumo e cadeia); (e) provar que a verificação prévia **recusa** a limpeza quando existe linha `matched = false` (criada artificialmente por superusuário no teste); (f) após o procedimento, verificar triggers, privilégios, restrições e histórico (`db:verify-integrity` verde) e os comportamentos do passo 7; (g) provar que uma migration que adicione `BEFORE TRUNCATE` à tabela ou conceda `TRUNCATE` à aplicação faz o teste falhar.
- **Outras operações a cobrir:** `pg_upgrade`, promoção de réplica, `pg_resetwal`, `VACUUM FREEZE` e restauração pontual (PITR). Documentar o efeito esperado de cada uma sobre `txid_current()` (64 bits, com época) **[A VERIFICAR na documentação do PostgreSQL]**; todas seguem 8.1.
- **Alternativa de menor custo, se a revisão preferir:** substituir `txid` por um identificador por transação independente do contador do cluster (por exemplo um UUID por transação gravado em tabela protegida). Só considerar se a análise mostrar benefício; a recomendação atual é manter `txid` com o procedimento acima.

## 9. Liberação gradual de funcionalidades públicas
Cada fase só começa quando **todos** os critérios da anterior estão cumpridos, revisados de forma independente (PR e revisão do ChatGPT) e aprovados pelo proprietário. Cada fase tem **flag no servidor**, desligada por padrão, e **plano de reversão** (desligar a flag e revogar o privilégio).
| Fase | O que libera | Pré-requisitos (resumo) | Fica fora |
|---|---|---|---|
| 0 (hoje) | Site informativo e SEO base | Concluída | Tudo o mais |
| 1 | **Catálogo público somente leitura** (etapas 3 e 4) | Papel `app_public` com visões, escopo geral apenas, testes de isolamento (P1), sem escrita | Submissões, denúncias, moderação, Adultos |
| 2 | **Área restrita em staging** (etapa 5, interna) | Seções 4, 5, 6 e 7 implementadas e testadas; MFA; staging atrás de autenticação; zero dado real | Qualquer exposição pública |
| 3 | **Moderação real por equipe interna** | Fase 2 estável; moderadores convidados; autoria e cadeia de hash verificadas; procedimento de incidente | Público |
| 4 | **Submissões públicas** | Limite de uso e antiabuso (6 abaixo); validação e escape; retenção e prazos validados juridicamente; página de privacidade e termos; fila de moderação operando | Denúncias |
| 5 | **Denúncias públicas** | Procedimento jurídico aprovado para denúncias graves (preservação de evidências, comunicações obrigatórias, canais oficiais); `trust_safety` operando; `legal_hold` testado | Adultos |
| 6 | **Adultos (+18)** | Parecer jurídico (Lei 15.211/2025, Decreto 12.880/2026, ANPD, regras do Telegram) **[A VERIFICAR]**; verificação de idade; moderação adulta com papel próprio e quatro olhos; `ADULT_SECTION_ENABLED` e `ADULT_INDEXING_ENABLED` só depois, em `/adultos/` | Nada além disso |
**Antiabuso para a fase 4 (a definir):** limite por origem e por conteúdo, desafio antirrobô com avaliação de privacidade e acessibilidade (candidatos a verificar: soluções sem rastreamento), campo-armadilha, fila de baixa confiança, validação de tamanho, bloqueio de links repetidos, métricas de spam. Sem armazenar IP no banco do catálogo; contadores efêmeros em memória/cache com expiração curta, se o proprietário aprovar o serviço **[DECISÃO DO PROPRIETÁRIO]**.

## 10. Privacidade, retenção e incidentes
- **LGPD:** mapa de dados (contatos de submissores e denunciantes; e-mail de moderadores; eventos de autenticação), base legal, finalidade, prazos propostos (já provisórios, sujeitos a análise jurídica), procedimento de atendimento ao titular, e uso das funções de purga existentes (`purge_submission_contacts`, `purge_reporter_contacts`) sob rotina agendada **somente depois** da aprovação jurídica. Evidências e histórico não são apagados por rotina.
- **Registros e métricas:** logs estruturados sem segredos, sem conteúdo de `details` nem contatos; níveis de retenção curtos; alertas para falhas de login em massa, tentativas de privilégio negado, divergências do `db:verify-integrity`.
- **Resposta a incidentes:** documento de passos (conter, revogar sessões e credenciais, preservar evidências, avaliar impacto, comunicar a ANPD e os titulares quando exigido, restaurar, aprender). Contato do encarregado e canal de segurança (`security.txt`) **[DECISÃO DO PROPRIETÁRIO]**.
- **Backups:** cifrados, com cópia fora do servidor, teste de restauração periódico (já previsto em `docs/ARCHITECTURE.md`), e a seção 8 como parte do procedimento.

## 11. Cadeia de suprimentos, segredos e ambientes
- Versões exatas e `pnpm-lock.yaml` revisado em cada atualização; `allowBuilds` explícito; ações do CI fixadas por SHA (já); verificação de vulnerabilidades no CI **[A VERIFICAR a ferramenta e o custo]**; nenhuma dependência nova sem aprovação do proprietário e justificativa em PR.
- Segredos por ambiente (local, staging, produção separados); rotação programada; nenhum segredo em código, logs, mensagens de erro ou artefatos de build; `.env.local` continua ignorado.
- Staging atrás de autenticação e sem indexação (já imposto pelo build para hosts de teste).

## 12. Divisão em PRs da etapa de segurança (cada um com revisão independente)
1. **S1: privilégios do banco (P3).** Papéis `app_public`, `app_admin`, `definer`; concessões; visões públicas; funções do definidor para as escritas; `db:verify-integrity` e manifesto; testes com papéis reais. *Migration aditiva; sem autenticação ainda; sem rotas.*
2. **S2: usuários e sessões.** Tabelas `users`, `role_assignments`, `sessions`, `auth_events`; mecanismo escolhido (decisão D1); MFA; limites; testes de sessão e de CSRF. *Possivelmente nova dependência (aprovação).*
3. **S3: RBAC e ator tipado (P2). Concluída e integrada (PR #19, merge b2f7399; migration 0008, permissões todas reservadas).** `authorize`, tipo `Actor` opaco, lista de permissões de entrada, novo teste de arquitetura, serviços passam a exigir ator, testes de negação. *Sem interface pública.*
4. **S4: autoria e cadeia de hash.** *(Proposta técnica revisão 4 aprovada e integrada (PR #21). Fase 0009 (estrutura, autoria, cadeia, verificadores) integrada (PR #22, `27314f0`); 0010 (submissões, leitura de auditoria, cadeia v2) integrada (PR #23 proposta, PR #24 implementação, `f938a53`); proposta da 0011 integrada (PR #25, `973bc4c`); 0011 (decisões de catálogo, denúncias gerais, verificação, cadeia v3) integrada (PR #26, `25ad560`), nada aplicado a banco persistente; 0012 (duas pessoas, `age.confirm`, `legal_hold.release`, denúncia grave, preservação legal) integrada (PR #27 proposta, PR #28 implementação, `a6d947f`), nada aplicado a banco persistente; S4 tecnicamente encerrada, S5 não iniciada.)* funções de moderação que validam token de sessão, usuário, papel, escopo e reautenticação dentro do banco (seção 7.2), ator derivado e nunca informado, `actor_kind`, segunda aprovação, cadeia de hash, verificação e os testes de falsificação; `legal_hold` automático (6.2.1) entra em S1.
5. **S5: área restrita mínima.** Interface administrativa mínima atrás de autenticação, somente em staging, com dados sintéticos; sem moderação pública.
6. **S6: antiabuso e limites** para as submissões públicas.
7. **S7: procedimentos** (restauração com `txid`, incidentes, retenção) e checklist de liberação por fase.
Ordem obrigatória: S1, S2, S3, S4 antes de S5; S6 antes da fase 4; nenhuma fase pública antes de S1 a S5.

## 13. Critérios de aceite da etapa
- Papéis do banco aplicados; nenhum privilégio de DDL, `TRIGGER` ou `TRUNCATE` para a aplicação; testes com papéis reais passam; `db:verify-integrity` verde.
- Nenhuma escrita de moderação sem ator identificado, permissão e sessão válida; teste de arquitetura com lista de permissões; testes de negação para cada permissão.
- Eventos de moderação com autor, papel e cadeia de hash verificável; ações sensíveis com dois responsáveis.
- MFA obrigatório e sessões revogáveis; testes de fixação, expiração, CSRF e força bruta.
- Procedimento de restauração (8.1) testado em banco descartável: verificação prévia de `matched`, `TRUNCATE` pelo dono com a aplicação desligada, histórico comprovadamente intacto, `db:verify-integrity` verde.
- Testes de falsificação do ator (`set_config`, chamadas diretas, troca de papel) e de `legal_hold` com `app_public` real passam; a regra de autoria vale com `MODERATION_ENABLED` ligada ou desligada.
- Isolamento geral/adulto preservado em cada camada (P1) com testes; Adultos (+18) desativado.
- Documentação de privacidade, retenção, incidentes e liberação por fase revisada.

## 14. Riscos
| Risco | Impacto | Mitigação |
|---|---|---|
| Complexidade da autenticação própria | Falhas de segurança | Reduzir ao mínimo; revisão independente; considerar biblioteca ou provedor (D1) |
| `SECURITY DEFINER` mal escrito | Elevação de privilégio | `search_path` fixo, sem SQL dinâmico, testes com papéis restritos e entradas hostis |
| Funções do definidor dificultam a manutenção | Atraso | Convenções, testes e a verificação de integridade |
| Superusuário continua podendo tudo | Adulteração | Cadeia de hash, âncoras externas, separação de funções, uso restrito e registrado |
| Atraso por decisões do proprietário e do jurídico | Calendário | Listar as decisões cedo (seção 15) |
| Bloqueio por custo de provedor | Dependência | Avaliar custos antes; evitar dependências críticas pagas sem aprovação |

## 15. Decisões que dependem do proprietário
D1. Mecanismo de autenticação (A, B ou C da seção 4.2) e sua dependência, se houver.
D2. Tempos de sessão (ociosidade e duração absoluta) e de reautenticação.
D3. Quais ações exigem dois responsáveis; quem são os primeiros moderadores e administradores.
D4. Papel de reserva e processo de recuperação de administrador.
D5. Âncoras externas da cadeia de hash (onde guardar) e política de backup fora do servidor.
D6. Serviço de limite de uso/antiabuso para submissões públicas e sua avaliação de privacidade.
D7. Análise jurídica: prazos de retenção, denúncias graves, Adultos (+18), termos e privacidade.
D8. Contato de segurança (`security.txt`) e encarregado de dados.

## 16. Escopo preservado
Nenhuma autenticação, RBAC, migration, dependência, rota, formulário ou interface foi criada neste PR. Os serviços de `src/services/` seguem inacessíveis por rotas e recebem `Actor = null`. Nenhuma submissão, denúncia ou moderação pública está habilitada. Nenhum dado real. Adultos (+18) permanece exclusivamente em `megagrupos.com/adultos/`, sem domínio ou subdomínio separado, e **desativado** (`ADULT_SECTION_ENABLED=false`, `ADULT_INDEXING_ENABLED=false`). As pendências **P1**, **P2**, **P3** e **P4** continuam abertas e passam a ter este plano como caminho de resolução.

## Fontes a consultar antes das decisões (não lidas nesta sessão)
OWASP ASVS, OWASP Authentication, Session Management, CSRF e Cheat Sheets de SQL injection; NIST SP 800-63B; W3C WebAuthn; RFC 6265bis (cookies); documentação do PostgreSQL sobre privilégios (`GRANT`, `ALTER DEFAULT PRIVILEGES`), funções `SECURITY DEFINER`, gatilhos de evento, `pg_hba.conf`, `txid_current()` e `pg_current_xact_id()`; textos legais indicados no item D7.
