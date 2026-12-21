# S4 — Autoria confiável, moderação protegida no banco e cadeia de auditoria: proposta técnica (revisão 1)

Status: **proposta para revisão do ChatGPT. Nada foi implementado: sem migration, código, dependência, rota, interface, conta, segredo, dado real ou deploy.** Parte da S3 integrada (PR #19, merge `b2f7399`; migration `0008`, ainda não aplicada a banco persistente). Fora do escopo: interface e login (S5), limites de uso e antiabuso (S6), procedimentos de restauração e incidentes (S7). Adultos (+18) continua desativado e **nenhuma decisão sobre conteúdo adulto pode existir na S4**.

Base: `docs/STAGE-5-SECURITY-PLAN.md` (seções 5 a 7), `docs/STAGE-5-S3-PROPOSAL.md`. Prioridades: **segurança, desempenho e SEO** (esta etapa não altera páginas públicas nem URLs).

## 1. Ponto de partida (o que a S3 já garante)
- `auth_authorize` / `auth_check_permission` decidem, no banco, com sessão AAL2 válida, atribuição ativa, matriz papel × permissão × escopo e janela de reautenticação do catálogo. Todas as permissões estão `reserved`: **hoje ninguém pode executar nada**.
- `Actor` opaco só nasce de resposta positiva do banco. Serviços ainda aceitam `Actor | null` (D10).
- `moderation_events`, `verification_logs`, `submissions.reviewed_by` e `reports.reviewed_by` têm `actor_id` / `reviewed_by` **nulos e sem chave estrangeira**; a regra de publicação ainda não distingue decisão humana de evento estrutural.

## 2. Objetivo
Cada decisão humana de moderação aponta para **uma pessoa identificada, com sessão válida e permissão no momento da ação**, gravada pelo banco, não forjável pela aplicação comum, com histórico append-only e **evidência de adulteração** verificável. Nenhuma permissão é habilitada sem a operação correspondente e sem testes.

## 3. Desenho

### 3.1 Funções de moderação (uma por operação, `SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo)
- Operações candidatas, cada uma ligada a **uma** permissão: `submission.review`, `submission.approve`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `report.resolve.grave`, `age.confirm`, `age.reclassify`, `legal_hold.release`, `verification.record`. `audit.read` fica como leitura (função de consulta do histórico), sem escrita.
- Assinatura: `(p_token_hash bytea, <recurso e dados da operação>)`. **Nunca** recebe `actor_id`, `actor_role`, `permission` ou escopo como autoridade.
- Primeira instrução: `auth_authorize(hash, '<permissão da função>', <escopo do recurso>, …)`. O escopo vem do **recurso lido sob bloqueio** (geral/adulto), não do parâmetro; recurso adulto devolve `not_found` a todos (D9 mantida). O ator (`user_id`, `role`) vem **só** da resposta do banco.
- Ordem de bloqueio (herdada da S3): `users` → `sessions` → `role_assignments` → recursos de negócio. A autorização mantém seus `FOR SHARE` até o fim da transação, então revogação ou desativação concorrente espera a ação em curso e a seguinte já falha (testado na S3).
- Ações com dois responsáveis (`age.confirm`, `age.reclassify`, `legal_hold.release`): tabela protegida de aprovações pendentes; a função só conclui com **dois usuários distintos**, ambos autorizados na hora, o segundo diferente do primeiro, dentro de validade curta (proposta: 24 h) e com reautenticação de ambos dentro de 600 s na hora do seu próprio passo.
- Mesmo com `MODERATION_ENABLED=false` a regra do banco vale; a flag só decide se algo é exposto (e na S4 nada é exposto).

### 3.2 Ator gravado, distinção humano × estrutural
- Colunas novas em `moderation_events` e `verification_logs`: `actor_kind` (`human` | `structural`), `actor_role`, `permission`. CHECK: `human` exige `actor_id`, `actor_role` e `permission`; `structural` exige os três nulos. `actor_id` ganha **FK `RESTRICT` para `users`**.
- Eventos existentes (todos sintéticos/de teste) recebem `structural` por migration; preflight aborta se houver linha de evento sem classificação possível ou dado marcado como real.
- Gravar `structural` em dado real é recusado a qualquer papel de aplicação (só `migrator` e fixtures sintéticas). **Relatórios e a regra de publicação ignoram eventos `structural` como prova de decisão**: um registro só vira "decidido por pessoa" com evento `human`.
- O trigger de evento **não aceita** `set_config`/`current_setting` como prova. O ator chega por tabela protegida de "autorização consumida na transação" escrita só por função interna do definidor (sem EXECUTE para a aplicação) e conferida com `pg_trigger_depth()`; `app_admin` comprometido não escolhe ator nem papel.
- `submissions.reviewed_by` e `reports.reviewed_by` ganham FK e passam a ser preenchidos **apenas** pelas funções.

### 3.3 Cadeia de hash do histórico
- `moderation_events` ganha `prev_hash` e `row_hash` (SHA-256 sobre campos canônicos: `id`, alvo, `action`, valores, `reason_code`, `actor_kind`, `actor_id`, `actor_role`, `permission`, `created_at`, `prev_hash`). Serialização canônica definida em função SQL única (sem depender de formatação de locale).
- **Concorrência e desempenho:** a cadeia exige ordem total. Proposta: tabela de uma linha `moderation_chain_head` (posse do definidor), atualizada pelo trigger com `FOR UPDATE` **depois** de todos os outros bloqueios (último na ordem, evitando deadlock). A moderação humana é de baixo volume; **nenhum caminho público de leitura toca a cadeia** (SEO e latência das páginas não mudam). Alternativa avaliada: cadeia por alvo (sem gargalo, mas não prova ordem global); fica como **D12**.
- `db:verify-integrity` ganha regra que recalcula a cadeia e falha em qualquer divergência; o manifesto registra a versão do algoritmo.
- **Âncoras externas** da cabeça da cadeia (arquivo assinado no armazenamento de backup, por exemplo): **decisão do proprietário (D13)**; sem âncora, o superusuário que reescrever a cadeia inteira não é detectado. Limite declarado.
- `UPDATE`, `DELETE` e `TRUNCATE` do histórico continuam recusados por trigger (já existem); testes ampliados.

### 3.4 Habilitação das permissões
- Cada migration da S4 habilita (`reserved → enabled`) **apenas** a permissão cuja função ela entrega, com a regra de que a função e o seu teste de falsificação existam no mesmo PR. O manifesto e `db:verify-integrity` (S3) detectam qualquer habilitação fora da migration.
- `recovery.approve` continua reservada e fora de qualquer papel; `moderator_adult` continua desabilitado; nenhuma função aceita escopo `adult`.
- Sugestão de faseamento (**D11**): 0009 = colunas de autoria, FKs, `actor_kind`, cadeia e verificação, **sem habilitar nada**; 0010 = funções de leitura/revisão e `submission.review`; 0011 = decisões de catálogo; 0012 = as de dois responsáveis. Cada PR com revisão independente.

### 3.5 Serviços e `Actor`
- Serviços passam a **exigir** `Actor` nas operações de decisão humana (o tipo `null` deixa de compilar nelas); leituras e a criação pública seguem como estão. Os serviços chamam as funções do banco passando o hash de sessão do ator; o `Actor` serve de conveniência e a barreira é o banco.
- A lista de módulos de entrada que podem importar `authorize` continua vazia: não há rota nem Server Action na S4.

### 3.6 Migrations e compatibilidade
- Aditivas e compatíveis com `0008`; FKs adicionadas com `NOT VALID` seguido de `VALIDATE` quando houver linhas; preflight conforme 3.2; sem aplicar a banco persistente; manifesto regenerado.
- Privilégios: nenhum papel de aplicação ganha acesso a tabelas novas; `app_admin` ganha `EXECUTE` **somente** nas funções de moderação cuja permissão estiver habilitada na mesma migration.

## 4. Testes planejados (banco descartável, papéis reais, sem dado real)
1. Falsificação: `set_config('app.actor_id', …)`, `SET`/`RESET ROLE`, `SET SESSION AUTHORIZATION`, `ALTER ROLE … SET`, `INSERT` direto em `moderation_events` com ator forjado, `UPDATE`/`DELETE`/`TRUNCATE` do histórico, chamada às funções internas e às tabelas protegidas (`42501`), `search_path` hostil.
2. Cada função de moderação com: sem token, token expirado/revogado, usuário desativado, papel sem a permissão, escopo errado (adulto devolve `not_found`), reautenticação antiga, assinatura de **o mesmo usuário** como segundo responsável, permissão ainda `reserved`: tudo recusado **sem escrita e sem evento**.
3. Corridas com várias conexões reais (revogação do papel, desativação, expiração durante a ação; dois "segundos responsáveis" simultâneos; escrita concorrente na cadeia) sem `40P01` e com cadeia íntegra.
4. Cadeia: adulteração de uma linha, remoção, reordenação e troca de ator detectadas por `db:verify-integrity`; verificação passa após operação normal; custo da verificação medido.
5. Regressões: S1 (isolamento), S2 (recuperação só do operador), S3 (permissões `reserved`, adulto impossível, janela de reautenticação) e arquitetura (rotas não alcançam serviços/auth).
6. `MODERATION_ENABLED=false` não abre caminho sem identidade.

## 5. Decisões para o proprietário
- **D11:** faseamento das migrations (0009 sem habilitar nada, depois uma operação por vez) — recomendado — ou entrega única.
- **D12:** cadeia global com linha-cabeça (recomendado, ordem total, baixo volume) ou por alvo.
- **D13:** onde guardar as âncoras da cabeça da cadeia e a periodicidade; sem âncora, adulteração total por superusuário não é detectável.
- **D14:** validade do pedido de segunda aprovação (proposta: 24 h) e se `age.reclassify` exige sempre dois responsáveis (proposta: sim).
- **D15:** retenção e anonimização do histórico quando um usuário for desativado (a identidade nunca é apagada; apenas o acesso).

## 6. Riscos e limites declarados
- O dono do banco (superusuário) continua a raiz de confiança; a cadeia e as âncoras tornam a adulteração **detectável**, não impossível.
- Roubo de sessão: mitigado por AAL2, reautenticação curta para ações sensíveis, expiração e revogação imediata; não eliminado.
- A cadeia global serializa gravações do histórico; aceitável pelo volume esperado e medido nos testes.
- Nenhuma operação é ativada em produção antes das condições de ativação da S2 (logs sem parâmetros sensíveis, pessoas responsáveis e custódia de tokens definidas, isolamento de processos, `pg_hba` e monitoramento, ensaio de restauração).
