# S4 — Autoria confiável, moderação protegida no banco e cadeia de auditoria: proposta técnica (revisão 2)

Status: **proposta para auditoria final do ChatGPT. Nada foi implementado: sem migration, código, dependência, rota, interface, conta, segredo, dado real ou deploy.** Parte da S3 integrada (PR #19, merge `b2f7399`; migration `0008`, ainda não aplicada a banco persistente). Fora do escopo: interface e login (S5), limites de uso e antiabuso (S6), procedimentos de restauração e incidentes (S7). Adultos (+18) continua desativado e **nenhuma decisão sobre conteúdo adulto pode existir na S4**.

Base: `docs/STAGE-5-SECURITY-PLAN.md` (seções 5 a 7), `docs/STAGE-5-S3-PROPOSAL.md`. Prioridades: **segurança, desempenho e SEO** (esta etapa não altera páginas públicas nem URLs).

Revisão 2: incorpora as decisões D11 a D15 e os sete ajustes obrigatórios da revisão do ChatGPT sobre a revisão 1 (seção 2).

## 1. Ponto de partida (o que já existe)
- `auth_authorize` / `auth_check_permission` (S3) decidem, no banco, com sessão AAL2 válida, atribuição ativa, matriz papel × permissão × escopo e a janela de reautenticação do catálogo (`reauth_seconds`, que o chamador não altera). **Todas as permissões estão `reserved`: hoje ninguém pode executar nada.** Ordem de bloqueio da S3: `users` → `sessions` → `role_assignments` → recursos de negócio; o catálogo nunca é bloqueado.
- `Actor` opaco só nasce de resposta positiva do banco. Serviços ainda aceitam `Actor | null` (D10).
- As quatro funções `moderation_*` da S1 (`moderation_decide_submission`, `moderation_resolve_report`, `moderation_change_community_status`, `moderation_record_verification`) são **esqueletos que sempre recusam** (`assert_human_actor_authenticated`), sem EXECUTE para ninguém e recebendo `session_token text`.
- `moderation_events` e `verification_logs` têm `actor_id` nulo e sem chave estrangeira. O evento de moderação já é amarrado a uma mudança real da comunidade na mesma transação (`community_change_pending` + `moderation_events_consume_change`, por `txid_current()`); esse padrão é reaproveitado (3.3).
- O escopo de uma comunidade deriva de `communities.age_rating` (a S3 só autoriza `general`/`global`; `adult` não existe como escopo autorizável).

## 2. Objetivo e decisões incorporadas
Cada decisão humana de moderação aponta para **uma pessoa identificada, com sessão válida e permissão no momento da ação**, gravada pelo banco, não forjável pela aplicação comum, com histórico append-only e **evidência de adulteração** verificável, inclusive contra reescrita total (âncoras externas). Nenhuma permissão é habilitada sem a operação correspondente e sem testes.

| Decisão | Resolução incorporada |
|---|---|
| D11 | Migrations faseadas; a **0009 não habilita nenhuma permissão** (seção 7). |
| D12 | **Cadeia global** com linha-cabeça (3.4). |
| D13 | Âncoras externas em armazenamento **separado, preferencialmente imutável, com registros assinados**; frequência, exportação, verificação e recuperação especificadas (3.5). |
| D14 | Segunda aprovação válida por **até 24 h**; `age.reclassify` **sempre** exige dois responsáveis independentes (3.6). |
| D15 | **Preservar a autoria** após desativação, com política de retenção, acesso mínimo e tratamento jurídico da anonimização (3.7). |

## 3. Desenho

### 3.1 Funções de moderação e ordem de bloqueios
Uma função por operação (`SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último, EXECUTE somente para `megagrupos_app_admin` e somente quando a permissão estiver `enabled` na mesma migration). Operações candidatas, cada uma ligada a **uma** permissão: `submission.review`, `submission.approve`, `community.suspend`, `community.restore`, `community.archive`, `report.resolve`, `report.resolve.grave`, `age.confirm`, `age.reclassify`, `legal_hold.release`, `verification.record`; `audit.read` é só leitura.

**Assinatura.** `(p_token_hash bytea, <recurso e dados da operação>)`. Recebe o **hash** da sessão (como `auth_authorize`), nunca o token em claro (que poderia aparecer em log de parâmetros). **Nunca** recebe `actor_id`, `actor_role`, `permission` ou escopo como autoridade. As assinaturas `session_token text` da S1 são substituídas (o esqueleto antigo é removido) na migration que habilita a respectiva operação.

**Ordem de execução, sempre a mesma, sem exceção:**

| Passo | Ação | Bloqueios adquiridos |
|---|---|---|
| 0 | **Descoberta do escopo (dica).** Leitura simples, sem `FOR UPDATE/SHARE`, do recurso: existência e `age_rating`. O valor é só uma *dica* e nunca autoridade. | nenhum |
| 1 | `auth_authorize(hash, permissão da função, escopo da dica)`. Falha → recusa (idêntica para token inválido, sem permissão ou recurso inexistente/adulto: a recusa por autorização tem precedência sobre `not_found`). Se a dica for «adulto» ou «inexistente», a função **ainda chama** `auth_authorize` com `general` (mesma latência e mesma recusa) e só depois devolve `not_found`. | `users` (SHARE) → `sessions` (UPDATE) → `role_assignments` (SHARE) |
| 2 | Bloqueio do recurso: `SELECT … FROM communities WHERE id = … FOR UPDATE` (e, se houver, linhas dependentes na ordem já fixada na S1). | recursos de negócio |
| 3 | **Revalidação do escopo sob bloqueio.** Relê `age_rating`/status. Se o escopo atual for diferente da dica (ou se a comunidade virou adulta, mudou de estado incompatível ou sumiu) → **aborta** com `not_found`/erro tipado de «conflito, tente de novo», **sem** reautorizar (reautorizar bloquearia `role_assignments` depois do recurso, invertendo a ordem). O serviço pode repetir a chamada inteira (passo 0 de novo). | nenhum novo |
| 4 | Abre a autorização consumível (3.2) e executa a mudança de negócio. | tabela de autorizações |
| 5 | Insere o evento; o trigger consome a autorização e encadeia o hash (3.3, 3.4). | **cabeça da cadeia, por último** |

Resultado: a ordem global é `users → sessions → role_assignments → recurso → autorização/aprovação → cabeça da cadeia`. A cabeça é sempre o último bloqueio e nenhuma outra tabela é bloqueada depois dela, então não há ciclo. O escopo enviado pelo cliente não existe (não há parâmetro); a dica é lida pelo próprio banco e é descartada se divergir do valor sob bloqueio. Como a autorização mantém seus `FOR SHARE` até o fim da transação (S3), revogação ou desativação concorrente espera a ação em curso e a seguinte já falha.

**Mudanças concorrentes testadas** (seção 6): `age.reclassify` general→adulto durante `community.suspend`; remoção/arquivamento do recurso entre os passos 0 e 2; revogação do papel e desativação do usuário durante os passos 1 a 5; expiração da sessão durante a ação; dois operadores sobre a mesma comunidade; todas com várias conexões reais, sem `40P01`, sem escrita parcial e com cadeia íntegra.

### 3.2 Prova de autoria e vínculo autorização → evento (mesma transação)
**O que é prova.** A identidade do ator é exclusivamente o resultado de `auth_authorize` **dentro da função privilegiada**, a partir do token da sessão: `out_user_id`, `out_role`, `out_scope`, `out_permission` vêm de linhas do banco (sessão, `users`, `role_assignments`, catálogo), nunca de parâmetro, de `set_config`/`current_setting`, de `current_user`, de `session_user` ou de `pg_trigger_depth()`. Nenhum desses é aceito como prova de identidade em nenhum trigger ou função.

**Tabela `moderation_authorizations`** (dono do definidor; sem nenhum privilégio para papéis de aplicação; escrita apenas pela função interna `moderation_open_authorization`, que não tem EXECUTE para ninguém e só é chamada pelas funções de operação):
- `id`, `txid` (`pg_current_xact_id()`), `user_id`, `role`, `permission`, `scope`, `session_id`, `role_assignment_id`, `target_kind`, `target_id`, `action`, `from_value`, `to_value` (o que será mudado), `created_at`, e `consumed_event_id` (nulo até o consumo).
- A autorização só é aberta **depois** do passo 3 (escopo revalidado), na mesma transação em que `auth_authorize` autorizou; se a função recusar ou abortar, a linha não existe (a transação/subtransação desfaz tudo).
- O evento em `moderation_events` **não traz** ator: o trigger `BEFORE INSERT` procura **uma** autorização com `txid = pg_current_xact_id()`, `consumed_event_id IS NULL` e que **combine** com o evento (`permission` da ação, alvo, `action`, `from_value`, `to_value`), a trava `FOR UPDATE` (já depois dos demais bloqueios) e **copia** `actor_id`, `actor_role`, `permission` da autorização para o evento, **sobrescrevendo** qualquer valor vindo do INSERT (ou recusando se vier valor diferente). Em seguida marca `consumed_event_id` (UPDATE permitido só nesta transição nulo → id, por trigger).
- **Impede falsificação:** a aplicação não escreve em `moderation_authorizations`; o INSERT direto em `moderation_events` não acha autorização e falha (`23514`); papéis comprometidos não escolhem ator. **Impede replay:** a autorização é de uma transação (`txid`), é de uso único (`consumed_event_id` com índice único e FK, e o UPDATE nulo → id é a única transição) e expira com a transação; reusar em outra transação não casa o `txid`. **Impede uso por outra operação:** fica ligada a `permission` + alvo + `action` + valores; um `community.suspend` não consome a autorização de `report.resolve` nem de outro alvo, e um evento extra na mesma transação (sem segunda autorização) é recusado.
- `submissions.reviewed_by` e `reports.reviewed_by` ganham FK para `users` e são preenchidas **apenas** pelas funções, com o `user_id` da autorização; um trigger recusa qualquer outro valor.
- `SAVEPOINT`/`ROLLBACK TO` não deixam autorização órfã utilizável: a linha desfaz junto com o savepoint, e o `txid` continua exclusivo da transação.

### 3.3 Distinção humano × estrutural
- Colunas em `moderation_events` e `verification_logs`: `actor_kind` (`human` | `structural`), `actor_role`, `permission`. CHECK: `human` exige `actor_id`, `actor_role` e `permission`; `structural` exige os três nulos. `actor_id` ganha **FK `RESTRICT` para `users`**; eventos de duas pessoas ganham também `second_actor_id` (3.6).
- Eventos existentes (todos sintéticos/de teste) recebem `structural` por migration; o preflight aborta se houver evento sem classificação possível ou dado marcado como real.
- Gravar `structural` em dado real é recusado a qualquer papel de aplicação. **Relatórios e a regra de publicação ignoram eventos `structural` como prova de decisão**: um registro só vira «decidido por pessoa» com evento `human`.

### 3.4 Cadeia global de hash
**Campos e ordem.** Novas colunas em `moderation_events`: `chain_seq` (bigint, único, ≥ 1), `chain_version` (smallint), `prev_hash` (bytea 32) e `row_hash` (bytea 32). `chain_seq` vem da cabeça, não de identidade/sequência: assim não há lacunas por rollback (o `id` pode ter lacunas e não participa da ordem).

**Serialização canônica** (função SQL única `moderation_event_canonical(...)`, `IMMUTABLE`, sem locale, sem fuso, sem `to_char`): `chain_version` (1 byte), depois cada campo na ordem fixa `chain_seq, id, community_id, category_id, action, from_value, to_value, reason_code, actor_kind, actor_id, actor_role, permission, second_actor_id, authorization_id, created_at`; cada campo = 1 byte de tipo + comprimento de 8 bytes big-endian + bytes UTF-8 (inteiros em decimal ASCII; `created_at` como microssegundos UTC inteiros); `NULL` = tipo `0x00` sem conteúdo, distinto de string vazia. **Hash:** `row_hash = sha256(prev_hash || canonical)`. Gênese: `prev_hash = sha256('megagrupos.moderation-chain.v1')`. A mesma serialização é implementada **de forma independente em TypeScript** no verificador, com vetores de teste fixos no repositório: uma função SQL alterada por quem controla o banco não passa pelo verificador externo.

**Cabeça transacional.** Tabela de **uma linha** `moderation_chain_head` (`id = 1` por CHECK, `epoch`, `length`, `last_hash`, `updated_at`; dono do definidor, nenhum privilégio de aplicação). O trigger `BEFORE INSERT` de `moderation_events`: (1) `SELECT … FOR UPDATE` da cabeça (último bloqueio da ordem, `lock_timeout` curto na função de operação, falha fechada), (2) define `chain_seq = length + 1`, `prev_hash = last_hash`, calcula `row_hash`, (3) atualiza a cabeça. A cabeça só pode mudar por uma transição `length → length + 1` cujo `last_hash` seja o `row_hash` do evento recém-inserido (trigger de restrição adiado), e `UPDATE`/`DELETE`/`TRUNCATE` diretos são recusados.
- **Rollback:** cabeça e evento são da mesma transação; rollback desfaz os dois; nada fica pela metade.
- **Concorrência:** o segundo escritor espera a cabeça até o commit/rollback do primeiro e lê a cabeça já confirmada (ordem total, sem ramificação). A espera só ocorre em gravação humana de moderação; **nenhum caminho de leitura pública toca a cadeia** (SEO e latência não mudam).
- `UPDATE`, `DELETE` e `TRUNCATE` do histórico continuam recusados por trigger (S1); testes ampliados.
- **Verificação:** `db:verify-integrity` ganha regra que lê a cadeia por `chain_seq` e confere continuidade (1..n sem lacunas, `prev_hash` encadeado, `row_hash` recalculado pelo verificador em TypeScript, cabeça igual ao último evento). Verificação incremental a partir do último ponto confiável (seq + hash) e completa periodicamente e **após toda restauração/migration**; o custo (linear no número de eventos) é medido nos testes.
- **Teste de adulteração:** alterar uma linha, remover, reordenar, trocar ator, trocar `prev_hash`/`row_hash` consistentemente a partir de um ponto (reescrita parcial), truncar o fim e recalcular tudo — o último caso só é detectado com âncora (3.5), e o teste prova ambos os resultados.

### 3.5 Âncoras externas (D13)
**Objetivo:** tornar detectável a reescrita total da cadeia por quem controla o banco.

- **Registro de âncora**: `{ version, epoch, seq, head_hash, db_cluster_id (hash do identificador do cluster), created_at (UTC), prev_anchor_hash, key_id }` em serialização canônica, **assinado com Ed25519** (módulo `crypto` nativo do Node; **sem dependência nova**). Cada âncora inclui o hash da anterior, formando uma cadeia própria.
- **Armazenamento separado do banco e da aplicação:** conta/provedor/credenciais distintos, preferencialmente **imutável** (retenção/WORM com bloqueio de objeto, sem permissão de apagar ou sobrescrever). A credencial do exportador só **escreve** (cria objetos novos); a do verificador só **lê**. A escolha do provedor e a provisão são **condição de ativação** (não são feitas na S4); a S4 entrega o formato, o exportador e o verificador, mais um *sink* em diretório local apenas para teste com dados sintéticos.
- **Chave de assinatura:** gerada e guardada fora do host do banco e da aplicação (cofre/HSM ou offline), com `key_id`; a chave pública (e as anteriores) fica versionada em repositório revisado e em cópia separada; rotação cria novo `key_id` anunciado por âncora assinada com a chave anterior; comprometimento exige procedimento de incidente (S7) e nova época (abaixo).
- **Frequência:** (a) âncora **horária** quando `seq` mudou; (b) âncora diária **mesmo sem mudança** (prova de que a cadeia não foi truncada nem congelada); (c) âncora imediata após `age.reclassify`, `age.confirm` e `legal_hold.release`; falha ao exportar por mais de 2 h gera alerta (S7). Janela residual declarada: eventos posteriores à última âncora dependem só do banco (≤ 1 h).
- **Exportação:** processo próprio, papel de banco próprio e somente leitura que enxerga apenas `moderation_chain_snapshot()` (função do definidor que devolve `epoch, length, last_hash`); sem acesso às demais tabelas.
- **Verificação:** `db:verify-anchors` (processo e credenciais de leitura separados) valida assinaturas, continuidade (`prev_anchor_hash`), monotonicidade de `seq`, e confere no banco que, para cada âncora, existe o evento `seq` com `row_hash = head_hash` e que `length ≥ seq`. Divergência → falha com código próprio.
- **Recuperação/restauração:** após restaurar um backup, rodar a verificação da cadeia e das âncoras **antes** de reabrir a moderação. Se `length` for menor que a última âncora, é **reversão detectada**: não aceitar; recuperar os eventos faltantes (WAL/PITR) até a âncora; se impossível, abrir incidente e iniciar **nova época** (`epoch + 1`) por procedimento exclusivo do operador, com duas pessoas, registrando uma âncora de época que aponta para a última âncora válida da anterior. Nenhum reinício automático de cadeia e nada disso é automatizado na S4.
- **Limites declarados:** quem controlar o banco **e** o armazenamento de âncoras **e** a chave de assinatura ainda pode forjar tudo; a separação de contas e a custódia da chave reduzem esse risco, não o eliminam.

### 3.6 Duas pessoas independentes (`age.confirm`, `age.reclassify`, `legal_hold.release`)
`age.reclassify` **sempre** exige dois responsáveis independentes; `age.confirm` e `legal_hold.release` seguem a mesma regra.

**Tabela `moderation_approval_requests`** (dono do definidor, sem privilégio de aplicação): `id`, `permission`, `target_kind`, `target_id`, `payload_hash` (sha-256 canônico da mudança pedida: valores de destino e motivo), `opened_by`, `opened_at`, `expires_at`, `status` (`open` | `completed` | `cancelled` | `expired`), `opened_authorization_snapshot` (papel, escopo e `role_assignment_id` do primeiro responsável) e `first_reauth_at`. CHECK `expires_at <= opened_at + interval '24 hours'` e imutáveis (trigger) após criação, exceto a transição de `status`.

**Passo 1 (abertura, pessoa A):** a função percorre toda a ordem de 3.1 com o token de A, grava o pedido e **nenhum evento de decisão** (apenas um evento `structural` de pedido, se houver, que não vale como decisão).

**Passo 2 (conclusão, pessoa B):** a função percorre a ordem de 3.1 **com o token de B**, independentemente, e só conclui se **todas** as condições forem verificadas no banco, na hora, sob bloqueio:
1. **B é autorizado agora**: `auth_authorize` positivo para a permissão (sessão AAL2 válida e não revogada, usuário ativo, atribuição vigente, papel/escopo corretos) com a **reautenticação de B dentro da janela do catálogo (600 s)**, contada no passo 2, não herdada do passo 1.
2. **B ≠ A** (`user_id` diferente) e os dois têm identidades e sessões distintas; além disso o `role_assignment` e a sessão de B não podem ser os de A.
3. **A continua habilitado**: sem token de A, o banco confere, **com `FOR SHARE NOWAIT`** nas linhas de `users` e `role_assignments` de A (depois do bloqueio de B, em ordem estável por id), que A está ativo, que a atribuição vigente de A ainda dá a permissão no mesmo escopo e que não foi revogada; `NOWAIT` evita esperar por A e elimina a possibilidade de ciclo com desativações concorrentes (falha → recusa fechada, a pessoa tenta de novo). Vale também o instante da abertura: `first_reauth_at` precisa estar dentro de 600 s de `opened_at`, verificado na abertura.
4. **Pedido válido**: `status = 'open'`, `now() < expires_at` (≤ 24 h), alvo e `payload_hash` iguais aos do pedido, e o recurso relido sob bloqueio no **mesmo escopo** e ainda no estado de partida (passo 3 de 3.1). Pedido expirado, cancelado, já concluído ou com recurso mudado → recusa, sem escrita.
5. Concluir = uma autorização de uma transação (3.2) com `actor_id = B`, `second_actor_id = A`, um único evento `human` e o `status` do pedido `open → completed`, na mesma transação. Dois «segundos» simultâneos serializam no `FOR UPDATE` do pedido; só um conclui.

A abertura só pode ser cancelada por A (ou expira); o cancelamento é registrado.

### 3.7 Retenção, privacidade e conformidade (D15)
**Princípio:** preservar a autoria. Desativar um usuário **encerra o acesso** (sessões revogadas, credenciais desativadas, atribuições revogadas) e **nunca apaga a linha de `users`**; os eventos continuam apontando para `actor_id` (FK `RESTRICT`).

- **Dados mínimos no histórico:** os eventos guardam apenas `actor_id` numérico, papel, permissão, ação, valores enumerados e `reason_code` de lista fechada; **sem nome, e-mail, texto livre ou IP**. Isso limita o dado pessoal que a cadeia imutável carrega.
- **Sem promessa de anonimização irreversível.** Enquanto existir meio razoável de ligar `actor_id` a uma pessoa (a linha em `users`, registros de operador, logs, âncoras), o `actor_id` é **dado pessoal pseudonimizado** e o tratamento continua regido pela LGPD. A proposta **não** afirma anonimização; qualquer afirmação de anonimização exigiria laudo jurídico/técnico específico de que a reidentificação deixou de ser possível.
- **Base e finalidade (a confirmar com assessoria jurídica; este documento não é parecer):** segurança e prevenção a fraude, defesa e exercício regular de direitos e cumprimento de obrigação legal/regulatória quanto à rastreabilidade das decisões de moderação (incluindo as de legal hold). Finalidade registrada: provar quem decidiu o quê e quando.
- **Retenção (proposta, valores a validar juridicamente):** identidade do usuário e eventos de moderação mantidos enquanto durarem a finalidade e os prazos de prova/obrigação legal (ponto de partida de discussão: 5 anos após a desativação); depois, revisão obrigatória e decisão documentada. Eventos sob `legal_hold` seguem a retenção do hold.
- **Acesso mínimo:** só `auditor` (leitura global, sem moderação) e `admin` leem o histórico (`audit.read`, reautenticação, e cada leitura é registrada em `auth_events`); **resolver `actor_id` → pessoa** (nome, e-mail) exige papel e passo próprios e registro; a aplicação pública nunca lê a identidade do ator.
- **Pedidos de titular (LGPD art. 18) sobre o histórico:** tratados por procedimento do operador, com avaliação jurídica caso a caso: o que pode ser feito sem quebrar a prova (por exemplo, minimizar/mascarar dados de contato em `users` mantendo `user_id` e `deactivated_at`, registrando a ação em um livro `identity_minimizations` com quem, quando e base) e o que deve ser **negado ou adiado com justificativa** por obrigação legal ou exercício de direitos. A S4 **não** apaga nem altera linhas da cadeia; se uma ordem legal exigir remoção de eventos, é incidente (S7) com nova época e âncora de época, nunca `UPDATE`/`DELETE`.
- **Transparência:** a política de privacidade pública deve descrever (na S5/S7) o registro de ações de moderação e a retenção; a S4 não publica nada.

## 4. Habilitação das permissões
- Cada migration habilita (`reserved → enabled`) **apenas** a permissão cuja função ela entrega, e a função, o `GRANT EXECUTE` e o teste de falsificação existem no mesmo PR. O manifesto e `db:verify-integrity` (S3) detectam qualquer habilitação fora da migration.
- `recovery.approve` continua reservada e fora de qualquer papel; `moderator_adult` continua desabilitado; nenhuma função aceita escopo `adult` (D9 mantida: recurso adulto devolve `not_found`).
- Mesmo com `MODERATION_ENABLED=false` a regra do banco vale; a flag só decide o que é exposto (na S4 nada é exposto: não há rota nem Server Action, e a lista de módulos que podem importar `authorize` continua vazia).

## 5. Serviços e `Actor`
Os serviços passam a **exigir** `Actor` nas operações de decisão humana (o tipo `null` deixa de compilar nelas); leituras e a criação pública seguem como estão. Os serviços chamam as funções do banco com o hash de sessão do ator; o `Actor` serve de conveniência e **a barreira é o banco**.

## 6. Testes planejados (banco descartável, papéis reais, sem dado real)
1. **Falsificação:** `set_config('app.actor_id', …)`, `SET`/`RESET ROLE`, `SET SESSION AUTHORIZATION`, `ALTER ROLE … SET`, `INSERT` direto em `moderation_events` com ator forjado ou sem autorização, `UPDATE`/`DELETE`/`TRUNCATE` do histórico e da cabeça, chamada às funções internas e às tabelas de autorização/aprovação/cabeça (`42501`), `search_path` hostil; `pg_trigger_depth()` e `current_setting` **não** são aceitos como prova (teste que os manipula e é recusado).
2. **Autorização × evento:** replay (mesma autorização em outra transação e em segundo evento da mesma), uso por outra operação/alvo/valor, evento sem autorização, autorização sem evento (rollback não deixa linha), `SAVEPOINT`/`ROLLBACK TO`.
3. **Cada função de moderação:** sem token, token expirado/revogado, usuário desativado, papel sem permissão, escopo errado (adulto → `not_found`, com recusa de autorização com precedência), reautenticação antiga, permissão ainda `reserved`, dica de escopo divergente do valor sob bloqueio: tudo recusado **sem escrita e sem evento**.
4. **Duas pessoas:** mesmo usuário nos dois passos, B sem permissão ou sem reautenticação recente, A desativado/revogado/sem permissão entre os passos, pedido expirado (24 h e por relógio adiantado), cancelado, já concluído, payload ou recurso alterado, escopo mudado; dois «segundos» simultâneos; abertura e conclusão simultâneas; `NOWAIT` sem `40P01`.
5. **Corridas com várias conexões reais** (revogação do papel, desativação, expiração durante a ação; `age.reclassify` contra suspensão; escrita concorrente na cadeia) sem `40P01`, com cadeia íntegra e ordem de bloqueio observada.
6. **Cadeia e âncoras:** vetores canônicos fixos (SQL = TypeScript); adulteração de uma linha, remoção, reordenação, troca de ator, reescrita parcial e truncamento detectados por `db:verify-integrity`; reescrita total detectada por `db:verify-anchors`; assinatura inválida, `prev_anchor_hash` quebrado, âncora à frente da cadeia (reversão) detectados; restauração simulada; custo da verificação medido.
7. **Regressões S1/S2/S3** (ver 7.1) e arquitetura (rotas não alcançam serviços/auth; lista de importadores de `authorize` vazia).
8. `MODERATION_ENABLED=false` não abre caminho sem identidade; páginas públicas, `robots`, `sitemap` e metadados inalterados (E2E existente).

## 7. Faseamento, compatibilidade e preservação das garantias anteriores
- **0009** (D11): colunas de autoria, FKs (`NOT VALID` + `VALIDATE` quando houver linhas), `actor_kind`, `moderation_authorizations`, cabeça e cadeia, verificação (TypeScript + manifesto) e exportador/verificador de âncoras; **não habilita nenhuma permissão**. **0010:** `submission.review` e leitura de auditoria. **0011:** decisões de catálogo (`community.*`, `report.resolve`, `verification.record`). **0012:** operações de dois responsáveis. Cada migration em PR próprio com revisão independente; preflight conforme 3.3; aditivas e compatíveis com `0008`; nunca aplicadas a banco persistente por esta etapa; manifesto regenerado.
- **Privilégios:** nenhum papel de aplicação ganha acesso a tabelas novas; `app_admin` ganha `EXECUTE` **somente** nas funções cuja permissão estiver habilitada na mesma migration; o exportador de âncoras usa papel próprio, somente leitura, só sobre `moderation_chain_snapshot()`.

### 7.1 Garantias preservadas (nenhuma é enfraquecida)
- **S1:** papéis `app_public`/`app_admin`/`definer`, visões públicas, nenhum privilégio direto em tabelas, `search_path` fixo, triggers append-only e de transição de estado, `db:verify-integrity` e manifesto (estendidos, não substituídos).
- **S2:** autenticação AAL2, sessões, desafios, recuperação **exclusiva do operador** e fail-closed, separação operador/aplicação/verificador, tabelas e funções do verificador intocadas.
- **S3:** catálogo imutável, todas as permissões `reserved` até migration revisada, `adult` inexistente como escopo, janela de reautenticação definida pelo catálogo (`p_recent_seconds` continua ignorado), `recovery.approve` inalcançável, concessão de papéis só pelo operador, `Actor` opaco, ordem de bloqueio e testes de corrida. Todos os testes existentes continuam obrigatórios e passando.

## 8. Riscos e limites declarados
- O superusuário do banco é a raiz de confiança; cadeia, verificador independente e âncoras assinadas tornam a adulteração **detectável**, não impossível (3.5).
- Roubo de sessão: mitigado por AAL2, reautenticação de 600 s nas ações sensíveis, expiração e revogação imediata; não eliminado.
- A cadeia global serializa gravações do histórico; aceitável pelo volume humano de moderação e medido nos testes; nenhum caminho de leitura é afetado.
- A janela entre âncoras (≤ 1 h) é protegida só pelo banco.
- A retenção e a base legal da seção 3.7 dependem de validação jurídica; esta proposta não é parecer jurídico e **não promete anonimização**.
- Nenhuma operação é ativada em produção antes das condições de ativação da S2 e da S3 (logs sem parâmetros sensíveis, pessoas responsáveis e custódia de tokens definidas, isolamento de processos, `pg_hba` e monitoramento, ensaio de restauração) e das da S4: provedor e conta das âncoras, custódia da chave de assinatura, alerta de falha de exportação e `db:verify-integrity` + `db:verify-anchors` após cada migration e restauração.

## 9. Pontos ainda em aberto para o proprietário (pequenos, sem bloquear a aprovação)
- Provedor e conta do armazenamento imutável das âncoras (condição de ativação, não da implementação).
- Prazo de retenção definitivo, validado juridicamente (3.7).
