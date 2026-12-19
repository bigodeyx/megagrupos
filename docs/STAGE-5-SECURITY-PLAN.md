# Etapa de segurança: plano de autenticação, autorização, privilégios do banco, autoria de eventos e liberação gradual

Status: **plano proposto, exclusivamente documental. Nada aqui foi implementado.** Não há autenticação, RBAC, migration, dependência, rota, formulário, interface, dado real nem deploy neste PR. Adultos (+18) continua **desativado** e exclusivamente em `megagrupos.com/adultos/`.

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
| `megagrupos_definer` | **não** (`NOLOGIN`) | Dono das funções `SECURITY DEFINER` | Apenas o que cada função precisa |
| `megagrupos_readonly` | opcional | Relatórios e verificação de integridade | `SELECT` nos catálogos do sistema e nas tabelas de auditoria |
Todos: `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, `CONNECTION LIMIT` definido, `statement_timeout` e `idle_in_transaction_session_timeout` por papel, `search_path` fixo por papel, senha forte no cofre/ambiente, autenticação `scram-sha-256` e acesso restrito por `pg_hba.conf` (local; remoto só com decisão explícita e TLS).

### 6.2 Concessões por tabela (rascunho)
| Tabela | `app_public` | `app_admin` | Observação |
|---|---|---|---|
| `communities`, `categories`, `community_categories` | `SELECT` por **visões** que já filtram (publicado e escopo geral) | `SELECT` por visões de fila; **sem** `UPDATE` direto | Mudanças de estado só pelas funções da 6.3 |
| `submissions`, `submission_categories` | `INSERT` (colunas explícitas, sem `status`, `reviewed_*`, `community_id`) | `SELECT`; mudanças só por função | O trigger `born_received` e os `CHECK` continuam |
| `reports` | `INSERT` (colunas explícitas, sem `status`, `legal_hold`, `reviewed_by`) | `SELECT`; mudanças por função | Grave nasce sob `legal_hold` (função ou trigger, não confiar no cliente) |
| `verification_logs`, `moderation_events`, `slug_redirects` | **nada** | `SELECT`; escrita só por função | Append-only já imposto por trigger |
| `community_change_pending` | nada | nada | Só os triggers escrevem |
| `users`, `sessions`, `role_assignments`, auditoria | nada | conforme módulo de autenticação | Futuras tabelas, com o mesmo critério |
Regras gerais: **nunca** conceder `TRUNCATE`, `TRIGGER`, `REFERENCES`, `CREATE` em esquema, nem a posse de objetos; `REVOKE ALL ON SCHEMA public FROM PUBLIC`; `ALTER DEFAULT PRIVILEGES` para que novos objetos não herdem concessões; nenhuma associação a papéis `pg_*` (como `pg_write_all_data`); nenhum `SET ROLE`; `session_replication_role` e `GRANT SET ON PARAMETER` negados.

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
Os testes de integração passam a rodar também **como `app_public` e `app_admin` reais** (em banco descartável): tentativas de `UPDATE communities`, `DELETE`, `TRUNCATE`, `CREATE TRIGGER`, `ALTER TABLE ... DISABLE TRIGGER`, `DROP FUNCTION`, `SET session_replication_role`, leitura de tabelas negadas e de colunas negadas, `INSERT` com colunas proibidas (`status`, `legal_hold`). Todas devem falhar com o SQLSTATE esperado (`42501`), e o caminho feliz de cada papel deve funcionar.

## 7. Autoria verificável dos eventos de moderação

### 7.1 Meta
Cada decisão aponta para **uma pessoa identificada, com sessão válida e permissão no momento da ação**, e essa ligação não pode ser fabricada nem alterada pela aplicação comum.

### 7.2 Desenho proposto
1. **Tabelas futuras (migrations):** `users` (identificador interno, e-mail, estado, criado/desativado), `role_assignments` (usuário, papel, escopo, quem concedeu, validade), `sessions`, `auth_events`. As colunas `actor_id`/`reviewed_by` ganham **chave estrangeira** para `users` (RESTRICT; usuário nunca é apagado, só desativado).
2. **Contexto transacional de ator:** a função `set_actor(session_token_hash)` (definidor) valida sessão ativa, usuário ativo e reautenticação recente quando exigida, e grava, com `set_config(..., true)` (escopo da transação), o ator e o papel efetivo. Só `app_admin` pode executá-la.
3. **Os triggers de eventos leem o ator do contexto** e **recusam** evento de moderação sem ator (quando a flag `MODERATION_ENABLED` estiver ligada). O serviço nunca passa o ator como dado livre: o campo `actor_id` do evento é preenchido pelo banco.
4. **Papel e permissão no momento da ação:** o evento guarda também `actor_role` e `permission`, para que a trilha continue legível depois de mudanças de papel.
5. **Dois responsáveis** nas ações sensíveis: tabela de aprovações com os dois atores; a função só conclui se ambos forem distintos e válidos.
6. **Evidência de adulteração:** cadeia de hash no `moderation_events` (cada linha guarda o hash da anterior e o hash dos campos canônicos). `db:verify-integrity` recalcula. Âncoras periódicas da cabeça da cadeia fora do banco (por exemplo, no armazenamento de backup, ou em registro assinado) **[DECISÃO DO PROPRIETÁRIO]**. Prova que **houve** alteração; não impede um superusuário, mas torna a mudança detectável.
7. **Migração dos dados:** eventos criados antes da autenticação ficam marcados como `actor_kind = 'structural'` (sem ator, dados sintéticos) e **nunca** valem como decisão real; nenhum dado real existe antes desta etapa.

### 7.3 `age_rating_reviewed_at`
Deixa de ser um simples carimbo: a regra de publicação passa a exigir um evento `confirm_age_rating` com ator identificado e papel adequado (e segunda aprovação para o escopo adulto). Sem isso a publicação segue estruturalmente impossível (como hoje, por falta de rota e de papel).

## 8. Revisão do mecanismo de `txid` após restauração e troca de cluster (P4)
`community_change_pending` guarda `txid_current()` para distinguir a transação corrente de linhas antigas. Análise e plano:
- **Comportamento seguro por construção:** uma linha antiga e já correspondida é inerte; nunca justifica um evento novo. Se, depois de uma restauração em outro cluster (contador de transações reiniciado), uma transação nova tiver o **mesmo** `txid` de uma linha antiga, o efeito é uma **recusa indevida e transitória** (a nova mudança encontra a linha "da própria transação" e viola a unicidade); a transação seguinte tem outro `txid` e substitui a linha. Nunca há aceitação indevida.
- **Procedimento de restauração (a escrever e testar):** (1) restaurar em ambiente isolado; (2) executar `db:verify-integrity`; (3) **esvaziar `community_change_pending`** (a tabela é inerte por desenho; a limpeza é feita por `megagrupos_migrator`) antes de reabrir a aplicação; (4) conferir que não há linhas com `matched = false`; (5) conferir contagens de `moderation_events` e a cadeia de hash; (6) só então liberar.
- **Outras operações a cobrir:** `pg_upgrade`, promoção de réplica, `pg_resetwal`, `VACUUM FREEZE` e restauração pontual (PITR). Documentar o efeito esperado de cada uma sobre `txid_current()` (64 bits, com época) **[A VERIFICAR na documentação do PostgreSQL]**.
- **Teste:** simular, em banco descartável, linha antiga com `txid` igual ao da transação corrente e provar a recusa segura e a recuperação na transação seguinte. Teste do procedimento de limpeza.
- **Alternativa de menor custo, se a revisão preferir:** substituir `txid` por um identificador de transação derivado de `pg_current_xact_id()`/`now()` combinado com o PID do backend e um UUID por transação gravado por `set_config`. Só considerar se a análise mostrar benefício; a recomendação atual é manter `txid` com o procedimento acima.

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
3. **S3: RBAC e ator tipado (P2).** `authorize`, tipo `Actor` opaco, lista de permissões de entrada, novo teste de arquitetura, serviços passam a exigir ator, testes de negação. *Sem interface pública.*
4. **S4: autoria e cadeia de hash.** `set_actor`, triggers lendo o ator, `actor_role`, segunda aprovação, cadeia de hash e verificação.
5. **S5: área restrita mínima.** Interface administrativa mínima atrás de autenticação, somente em staging, com dados sintéticos; sem moderação pública.
6. **S6: antiabuso e limites** para as submissões públicas.
7. **S7: procedimentos** (restauração com `txid`, incidentes, retenção) e checklist de liberação por fase.
Ordem obrigatória: S1, S2, S3, S4 antes de S5; S6 antes da fase 4; nenhuma fase pública antes de S1 a S5.

## 13. Critérios de aceite da etapa
- Papéis do banco aplicados; nenhum privilégio de DDL, `TRIGGER` ou `TRUNCATE` para a aplicação; testes com papéis reais passam; `db:verify-integrity` verde.
- Nenhuma escrita de moderação sem ator identificado, permissão e sessão válida; teste de arquitetura com lista de permissões; testes de negação para cada permissão.
- Eventos de moderação com autor, papel e cadeia de hash verificável; ações sensíveis com dois responsáveis.
- MFA obrigatório e sessões revogáveis; testes de fixação, expiração, CSRF e força bruta.
- Procedimento de restauração testado, incluindo a limpeza do `community_change_pending`.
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
