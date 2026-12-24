# S5: plano de endurecimento do verificador de autenticação

**Estado: T1 integrado; T2 implementado e em auditoria; o restante é proposta.** Este documento não altera nenhum critério vigente e não autoriza, por si, código, migration, dependência, credencial, deploy ou a S5.1. A D46 está **aprovada apenas nos valores do T2**; o restante dela e D44, D45 e D47 a D51 estão **pendentes** (seção 9). Os critérios da seção 13.4 de `docs/STAGE-5-S5-PROPOSAL.md` continuam em vigor; as emendas propostas estão na seção 13.5 daquele documento.

Base analisada: `main` em `0ed6e6723a17610939213a31b79f1b6a021d9cc2`.

Legenda: **[C]** confirmado no código desse commit; **[V]** a validar no PR indicado, não verificado; **[N]** depende do host ou do provedor.

## 1. Ponto de partida

- Não há limite de uso em nenhuma das 12 rotas do verificador (`src/auth-verifier/server.ts`, `service.ts`). O único freio é `auth_is_locked` (migration `0007`): 5 eventos `totp_rejected` ou `recovery_code_rejected` por usuário em uma janela **deslizante** de 15 minutos. **[C]**
- No caminho TOTP, a checagem do bloqueio e a gravação da falha **não são atômicas**: requisições concorrentes passam pela checagem antes de qualquer falha ser gravada. O caminho de código de recuperação é atômico no banco (lock da linha do usuário). **[C]**
- `NonceCache` fica só em memória, sem teto, com varredura O(n) a cada requisição. **[C]**
- O canal aceita um único `AUTH_CHANNEL_SECRET`, sem identificador de chave. **[C]**
- O verificador não lê endereço IP algum. **[C]**
- O corpo acima de 64 KiB é drenado em vez de recusado de imediato; a leitura só termina em `end` ou `error`. **[C]**
- O socket recebe `chmod 0600` depois do `listen`; com `0600`, outro usuário do sistema operacional não consegue conectar. **[C]**
- O `Pool` do verificador não define `connectionTimeoutMillis` nem `statement_timeout`. **[C]**
- A recusa de partida do verificador não lista `DATABASE_URL_APP_ADMIN` nem `ADMIN_CSRF_SECRET`. **[C]**

## 2. Premissas e migrations

Uma única instância, sem Redis e sem dependência nova; rotação do segredo do canal por janela de manutenção; limites por identidade, sessão e classe global; falha fechada; nenhuma confiança em IP; eventos de auditoria preservados integralmente (nada é apagado ou alterado).

**A ausência de migrations é uma preferência de escopo, não uma exigência superior à segurança.** Se um PR técnico não conseguir demonstrar, em teste, uma garantia sem migration, ele para e a decisão volta ao proprietário. As numerações `0013` (leitura, S5.2) e `0014` (edição, S5.7) continuam reservadas; uma migration de endurecimento exigiria decidir antes como evitar o conflito. Nenhuma migration existente será modificada.

| Garantia | Mecanismo proposto sem migration | Limite do mecanismo |
|---|---|---|
| Contagem durável de falhas | `auth_events` existente e `auth_is_locked` | Falha de gravação seguida de reinício pode perder contagem (3.9) |
| Atomicidade TOTP e recuperação | serialização em processo por `users.id`, com instância única (3.3, 3.8) | Várias instâncias exigiriam reserva atômica no banco (migration) |
| Teto de desafios **abertos** | rastreador em memória e quarentena (3.6, 3.7) | **Não** é teto de armazenamento (3.7) |
| Replay após reinício | quarentena com nonces registrados (3.5) | Depende de o relógio do host não voltar no tempo |

## 3. Projeto

### 3.1 Requisições, corpo e conexões

- **Política única: `Content-Length` obrigatório e `Transfer-Encoding` recusado.** Ordem: `Transfer-Encoding` presente ⇒ 400; `Content-Length` ausente ⇒ 411; inválido ⇒ 400; acima de 65.536 ⇒ 413, sem ler o corpo. Os dois cabeçalhos juntos, ou dois `Content-Length`, são recusados com 400 pelo próprio Node. Em TCP, um corpo muito grande pode ver o fechamento da conexão em vez do 413.
- Corpo incompleto, aborto, `close` ou `error` encerram a requisição sem trabalho no banco.
- Conexões: `maxConnections` 64; **uma requisição por conexão** (`Connection: close`); cabeçalhos 3 s, requisição 5 s, verificados a cada 1 s (sem isso o Node só os aplica a cada 30 s). Acima de 64 o Node destrói o socket **sem resposta HTTP**.
- Concorrência: 8 execuções e fila de 32, espera máxima de 2 s, somente depois de validada a assinatura. `/totp/login`, `/recovery-code/login`, `/invitation/redeem` e `/totp/confirm` dividem **2 execuções e 4 posições da fila**. A vaga só é liberada quando o trabalho termina, mesmo que a resposta já tenha sido enviada.
- Prazo, por relógio monotônico, contado da chegada dos cabeçalhos: nenhum comando é enviado a partir de **8 s** (conferido depois de obtida a conexão); resposta até **9 s**. O cliente desiste em cerca de 10 s.
- Pool normal: 5 conexões; aquisição 3 s, `statement_timeout` 5 s, transação ociosa 5 s, `query_timeout` 7 s.
- Conexão reservada (1), para as duas instruções que encerram um login por TOTP: gravar `totp_rejected` e `accept_totp`. **Sem limite de aquisição, de comando ou de leitura** (`statement_timeout` e `lock_timeout` forçados a 0), com *keepalive* TCP. A exceção autorizada para o T2 cobre **somente o registro da falha**. A retirada dos limites de aquisição (3 s), execução (5 s) e resposta (7 s) do `accept_totp`, consequência de usar a mesma conexão, está **pendente de aprovação específica** do proprietário. O prazo de 8 s para envio continua obrigatório, inclusive depois de obtida a conexão. Não é solução definitiva nem aprovação da D47. A gravação da falha é a única escrita permitida depois do prazo; o aceite não é enviado a partir de 8 s. As duas esperam do mesmo modo, para a resposta não revelar se o código estava certo.
- Desligamento: o primeiro sinal para de aceitar conexões, **espera** as requisições pendentes (avisando que o resultado ainda não é conhecido) e só então fecha os pools; o segundo sinal força a saída com código 1.
- Nenhum tempo limite é cancelamento garantido: `query_timeout` só abandona a espera, e o comando pode ser gravado depois da resposta.

#### 3.1.1 Respostas e resultado desconhecido (T2)

| Resposta | Significado | Quem chama |
|---|---|---|
| 503 | **nenhum** comando foi enviado ao banco | pode repetir |
| 500 ou 504 | ao menos um comando foi enviado: **resultado desconhecido** (504: prazo) | **não repete automaticamente** |

Perda de resposta do transporte também é resultado desconhecido. O cliente do repositório não repete nada.

| Rota | O que pode ter sido gravado | Recuperação |
|---|---|---|
| `login/begin`, `register/begin`, `reauth/begin` | desafio | expira em 2 min; pode recomeçar |
| `login/finish` | desafio gasto, contador, sessão; ou rejeição, ou passkey bloqueada | recomeçar o login; a sessão sem dono expira |
| `register/finish` | passkey criada e talvez conta ativada | antes de repetir, verificar; a repetição pode falhar como duplicada (não há consulta antes da S5.2) |
| `reauth/finish` | sessão marcada como reautenticada | janela de 10 min aberta; encerrar a sessão se houver dúvida |
| `invitation/redeem` | convite gasto e sessão perdida | **sem função de reemissão** para usuário `invited`; resolver antes de convidar pessoas reais |
| `totp/begin` | fator anterior revogado, inclusive confirmado, e novo criado | refazer o cadastro com sessão válida e reautenticada |
| `totp/confirm` | fator confirmado, ou falha contada | a repetição é recusada se já confirmado |
| `totp/login` | código gasto e sessão, ou falha contada; sob bloqueio, **depois** do 504 | esperar o próximo código; repetir o mesmo conta como falha; a sessão sem dono expira em 15 min |
| `recovery-code/login` | código gasto e sessão, ou falha contada | usar outro código; repetir o mesmo conta como falha |
| `recovery-codes/replace` | antigos revogados e 10 novos criados | refazer a troca com sessão reautenticada e guardar os novos |

#### 3.1.2 Limites do que o T2 garante

- **Recusa tardia no login TOTP:** depois de 8 s, uma recusa responde 504 e não 401. Sem isso, um bloqueio solto entre 8 e 9 s fazia o código errado responder 401 e o certo (não enviado) 504, o que revelava o código certo. O 200 continua para um aceite enviado a tempo.
- **Hora do evento:** a falha gravada depois de um bloqueio leva a hora do **envio** (`now()` da transação). Se o bloqueio passar de 15 minutos, ela já nasce fora da janela e não conta para o bloqueio de login.
- **Indisponibilidade de gravação** (disco cheio, somente leitura, conexão perdida, conexões esgotadas): a resposta é 500, o erro é registrado só com tipo e código e **a tentativa não é contada**; a seguinte é avaliada. **Risco aberto**, a fechar no T6/D47. Se só o registro falhar e a criação de sessão funcionar, um palpite certo entra.
- **Espera indefinida:** uma linha de usuário bloqueada sem fim mantém a conexão reservada e as 2 vagas presas. Todas as rotas restritas, para qualquer usuário, respondem 503 até o bloqueio acabar ou o processo parar. Uma conexão de rede morta depende do *keepalive* do sistema operacional (**[N]**, não testado).
- **Reinício com operação pendente:** a instrução já enviada ao banco pode ser gravada mesmo com o processo morto; a que ainda esperava a conexão é **perdida**.
- **Resultado ambíguo:** o código certo enviado antes dos 8 s pode gerar uma sessão depois do 504. O *token* é descartado e ninguém consegue usá-la.
- **Resposta uniforme, em que condições:** testada com bloqueio `FOR UPDATE` da linha do usuário. Falhas ou bloqueios que afetem só uma das duas instruções ainda podem produzir respostas diferentes.
- **Isolamento não é completo:** com as 2 vagas presas, o passkey de **outro** usuário é atendido; o do próprio usuário bloqueado falha, porque espera a mesma linha.
- **Não há limite de taxa** (T5) nem instância única imposta (T3). Com gravações funcionando e uma instância, as 2 vagas limitam a 6 os códigos TOTP avaliados antes do bloqueio; isso não é mutex.
- **Nenhum operador real e nenhum login devem ser ativados antes do T6.**

### 3.2 Socket e variáveis de ambiente

- Criar o socket com `umask` restritivo, validar dono e permissão do diretório, só remover um caminho que seja socket do mesmo dono (sem seguir link simbólico) e conferir o modo depois de criar.
- Acesso por outro usuário do sistema operacional exige `0660`, grupo dedicado só com os dois usuários e diretório `0750` (D49). O ACL do pipe no Windows é **[N]**.
- **Integrado (T1, PR #33, merge `8dda39b`).** O verificador recusa `DATABASE_URL`, `DATABASE_URL_APP`, `DATABASE_ADMIN_URL`, `DATABASE_URL_APP_ADMIN`, `DATABASE_URL_ANCHOR`, os três tokens do operador, `SITE_INDEXING_ENABLED`, `ADULT_SECTION_ENABLED`, `ADULT_INDEXING_ENABLED` e todo nome iniciado por `ADMIN_`, `ANCHOR_` ou `NEXT_PUBLIC_` (valor vazio conta como ausente), e recusa `AUTH_CHANNEL_SECRET` igual a `AUTH_TOTP_KEY`. Mensagens só com nomes de variáveis. A parte de socket desta seção é do T3 e não foi iniciada.

### 3.3 Instância única

- Conexão dedicada, fora do pool, com lock consultivo do PostgreSQL (`pg_try_advisory_lock`). Sem o lock, o processo não inicia.
- **A perda da conexão do lock interrompe o atendimento.** Os eventos `error` e `end` e um batimento a cada 2 s (tempo limite de 2 s, conferindo o lock em `pg_locks`) marcam "lock perdido" na primeira falha: toda requisição recebe 503, nenhum novo comando é enviado ao banco (inclusive por requisições em andamento), o servidor fecha as conexões e o processo sai com código diferente de zero.
- A detecção leva alguns segundos; a quarentena da instância seguinte (3.5) precisa ser maior que isso.
- **[V]** (T3): se o papel do verificador pode usar o lock consultivo e ler `pg_locks`, e se o limite de conexões do papel comporta a conexão extra. Caso contrário o PR para e volta ao proprietário.

### 3.4 Limites de memória

| Estrutura | Teto | No estouro |
|---|---|---|
| Cache de nonces | 4.096 entradas, expiração de 60 s | recusa a requisição nova; **nunca** remove nonce ainda válido |
| Baldes por classe | 3 fixos | não se aplica |
| Limite por sessão (chave: SHA-256 truncado do token) | 1.024 chaves, expiram em 15 min | recusa chave nova |
| Rastreador de desafios de login | 64 expirações | recusa novo desafio |
| Mutex por usuário | só entradas ativas (no máximo 40: 8 execuções e 32 na fila); até 3 em espera por usuário | rejeição uniforme |
| Livro de falhas não persistidas | 256 usuários | modo degradado (3.9) |
| Corpos em memória | 64 KiB por conexão, 64 conexões | 413 e fechamento |

Nenhuma estrutura é indexada por e-mail desconhecido.

### 3.5 Quarentena de inicialização

Um piso de `timestamp` **não** é suficiente: o canal aceita `|agora − ts| ≤ 30 s`, então um pedido com relógio adiantado, aceito antes do reinício, continua válido por até 60 s depois.

A quarentena cobre três coisas:

1. **Replay no canal:** 60 s (duas vezes a janela), igual à validade do nonce.
2. **Desafios WebAuthn abertos pela instância anterior:** a validade máxima **efetiva** de todos os desafios. Hoje as três emissões (login, registro e reautenticação) usam 2 minutos (`auth_verifier_issue_challenge`); a restrição da tabela permite até 5 minutos. Um teste deve falhar se alguma emissão passar da constante usada no cálculo.
3. **Operações pendentes da instância anterior:** o prazo absoluto por requisição (3.1). A contagem só começa depois de obtido o lock e, se o papel permitir consultar (**[V]**, T3), depois de não restar outra sessão do papel do verificador em `pg_stat_activity`.

Duração proposta: `max(120 s, 60 s) + 15 s = 135 s`. Alternativa conservadora, baseada no máximo permitido pela tabela: 315 s (D46).

Durante a quarentena, a requisição autêntica tem a assinatura validada e **o nonce registrado**, recebe 503 e não chega ao banco.

Resíduo: se o relógio do host voltar no tempo entre duas execuções, um pedido capturado continua válido por esse tempo a mais. **[N]** O host precisa de NTP com ajuste gradual.

### 3.6 Orçamentos

Valores iniciais, sem base em medição. Contam só requisições com assinatura válida.

| Classe | Rotas | Balde | Outros limites |
|---|---|---|---|
| A: passkey anônimo | `login/begin`, `login/finish` | 30/min, rajada 20 | |
| S: segredos | `totp/login`, `recovery-code/login`, `invitation/redeem` | 20/min, rajada 10 | 2 execuções, 4 na fila |
| K: sessão | `register/*`, `reauth/*`, `totp/begin`, `totp/confirm`, `recovery-codes/replace` | 60/min, rajada 20 | 10 por sessão a cada 10 min |

- Falhas de passkey nunca entram em bloqueio por conta: **nenhum bloqueio por conta impede um login legítimo por passkey**.
- E-mail desconhecido consome o balde S e não cria contador próprio. O caminho deve fazer o mesmo trabalho que o de uma conta existente (mesma sequência de consultas e um TOTP fictício).
- Qualquer campo ou cabeçalho de IP é ignorado.

**A separação dos orçamentos não garante isolamento completo.** Conexões, fila, vagas de execução, pool do banco, o próprio banco, o laço de eventos e o canal com o painel continuam compartilhados. Uma inundação em uma classe ainda pode atrasar ou recusar o passkey. Os tetos da classe S reduzem esse efeito, sem eliminá-lo. A própria classe A pode ser esgotada por inundação; a defesa contra isso depende da borda ou do provedor (**[N]**).

### 3.7 Desafios WebAuthn

- **Abertos:** o rastreador conta os desafios de login emitidos nos últimos 120 s, sem descontar os consumidos, com teto de 64. Registro e reautenticação: no máximo 3 abertos por sessão. Excedido ⇒ 503, sem gravar. Depois de um reinício, a quarentena cobre os desafios deixados pelo processo anterior.
- **O teto de desafios abertos não é um teto de armazenamento.** As linhas de `webauthn_challenges` não são apagadas e o verificador não lê a tabela. O crescimento é limitado apenas pela taxa: no máximo cerca de 43.200 desafios de login e 86.400 de registro ou reautenticação por dia sob pressão contínua, mais as rajadas após cada reinício. `auth_events` cresce do mesmo modo. Um teto real exige purga ou função nova, não autorizada aqui (D50).

### 3.8 Serialização de TOTP e recuperação

- A identidade canônica é o **`users.id`**. O e-mail normalizado em JavaScript não serve de chave: `lower(btrim())` no SQL e `toLowerCase()` no JavaScript podem divergir.
- Fluxo: `find_user` (fora do mutex) obtém o `users.id` → entra no mutex do usuário → relê o bloqueio → verifica → grava a falha ou aceita → libera.
- **TOTP e código de recuperação usam o mesmo mutex.**

### 3.9 Falha de gravação dos contadores e reinício

Enquanto o processo vive:

1. A tentativa cuja falha não pôde ser gravada é rejeitada e nunca vira sessão.
2. A falha entra no livro em memória, conta para o limite de 5, e os logins por segredo daquele usuário são recusados por 15 minutos.
3. Com 3 falhas de gravação em 15 minutos, ou com o livro cheio, a classe S inteira é recusada até 15 minutos depois da última falha.
4. Erro em qualquer contador, mutex ou portão rejeita com resposta uniforme.

**Risco aberto, não aceito:** o livro em memória se perde no reinício. As falhas não persistidas deixam de contar, e reinícios repetidos durante uma indisponibilidade de gravação repetem a perda. A quarentena de 3.5 **não** resolve isso. Este risco só pode ser considerado aceitável com aprovação do proprietário (D47). Opções:

- **(a)** recusar a classe S por 15 minutos depois de **toda** inicialização. Sem migration: qualquer falha perdida já saiu da janela quando a classe reabre. Custo: TOTP e recuperação ficam indisponíveis 15 minutos após cada reinício, e quem conseguir provocar reinícios mantém esse caminho fechado; o passkey não é afetado. É a opção recomendada, ainda não aprovada.
- **(b)** reserva atômica da tentativa no banco antes de avaliar o código (migration; ver seção 2).
- **(c)** aceitar o risco, com aprovação expressa.

## 4. Rotação do `AUTH_CHANNEL_SECRET` por janela de manutenção (rascunho, D45)

1. Desligar o painel (`ADMIN_AREA_ENABLED` diferente de `true`).
2. Trocar o segredo nos dois ambientes, por canal fora do repositório.
3. Reiniciar o verificador e depois o painel.
4. Aguardar a quarentena (e, se D47 opção (a), saber que a classe S abre depois).
5. Validar e descartar o segredo anterior.

As sessões não dependem do segredo do canal (ficam no banco). Nenhum segredo é registrado em log, erro ou saída.

## 5. PRs técnicos futuros

Cada um depende de autorização própria e auditoria. **T1 integrado; T2 em auditoria; T3 a T7 não iniciados.** T2 a T6 alteram `server.ts` ou `service.ts` e entram em sequência.

| PR | Conteúdo | Arquivos previstos | Depende de |
|---|---|---|---|
| T1 | variáveis proibidas e segredos distintos | `scripts/auth-verifier.ts`, `.env.example`, testes | este PR |
| T2 | corpo, conexões, concorrência, prazos, pool e conexão reservada | `src/auth-verifier/server.ts`, `service.ts`, novo `gate.ts`, `scripts/auth-verifier.ts` | T1 |
| T3 | socket e instância única | `server.ts`, novo `single-instance.ts`, `scripts/auth-verifier.ts` | T2 |
| T4 | cache de nonces e quarentena | `src/auth/channel.ts`, `server.ts` | T3 |
| T5 | orçamentos, limite por sessão, desafios, tetos de memória | novo `limits.ts`, `server.ts` | T4 |
| T6 | mutex por usuário, livro de falhas, degradação, custo igual para e-mail desconhecido | `service.ts`, `limits.ts` | T5 |
| T7 | teste de rotação por janela de manutenção | teste de integração | T4 |

Nenhum toca `drizzle/`, `admin/` ou o site público, salvo decisão nova.

## 6. Testes bloqueantes

Todos contra banco descartável `megagrupos_test_[a-f0-9]{16}`; `pnpm validate` e o job `integration` verdes.

### 6.1 Contagem nos testes de concorrência

Os testes devem contar separadamente, por instrumentação injetada:

| Contagem | Significado |
|---|---|
| **Recebidas** | requisições HTTP que chegaram com assinatura válida |
| **Rejeitadas pelos limitadores** | recusadas por balde, fila, vaga, espera do mutex, bloqueio, quarentena ou degradação, **por motivo** |
| **Admitidas** | passaram por todos os limitadores |
| **Avaliadas** | o código ou a credencial foi de fato comparado |

Cada teste afirma `recebidas = admitidas + rejeitadas pelos limitadores` e `avaliadas ≤ admitidas`, e confere o número de eventos gravados. Um teste não pode passar só porque o balde recusou quase tudo:

- **Serialização (limitadores de taxa e espera ampliados no teste):** 25 TOTP errados e 25 códigos de recuperação errados em paralelo para o mesmo usuário ⇒ exatamente 5 avaliadas e 5 eventos somados; o código correto seguinte é recusado. Repetir com variações de caixa e espaço no e-mail.
- **Limitadores (valores de produção):** mesma rajada ⇒ admitidas dentro do balde e das esperas, rejeições por motivo, avaliadas no máximo 5.

### 6.2 Por PR

- **T1:** cada variável proibida impede a partida; segredos iguais impedem a partida; nenhum valor na saída.
- **T2:** 411, 400 e 413 conforme 3.1, inclusive `Content-Length` com `Transfer-Encoding`; corpo menor ou maior; aborto sem evento `error` não deixa requisição pendurada; conexões acima do teto são fechadas; fila cheia ⇒ 503; pool saturado expira; prazo absoluto impede novos comandos; a classe S não passa de 2 execuções e 4 na fila.
- **T3:** modo do socket (POSIX; pulado no Windows); não remove o que não é socket próprio; segunda instância não inicia; queda da conexão do lock e batimento falho interrompem o atendimento, inclusive com requisição em andamento, e o processo sai.
- **T4:** cache cheio de nonces vivos recusa sem despejar; quarentena recusa e registra o nonce, e o mesmo pedido não é aceito depois; relógio do painel 30 s adiantado; a duração cobre a validade máxima das três emissões e o prazo das operações.
- **T5:** baldes se esgotam e se recuperam; com a classe S esgotada, o passkey continua entrando **nas condições testadas** (não é prova de isolamento); limite por sessão não afeta outra sessão; tetos de memória; 65º desafio de login aberto recusado; IP forjado ignorado.
- **T6:** testes de 6.1; passkey durante o bloqueio total; falha de gravação (evento e função de recuperação) rejeita, marca o usuário e, na terceira, degrada a classe S; contagem persistida sobrevive a reinício; comportamento da opção escolhida em D47 para falhas não persistidas; tempo comparável entre conta existente e inexistente.
- **T7:** depois da troca, o segredo anterior recebe 403 e o novo é aceito após a quarentena; nenhum segredo em logs, erros ou saída.

## 7. Adiado

Rotação em duas chaves; respostas autenticadas do verificador; limite por origem (só com garantia verificável do provedor); várias instâncias; purga de desafios; D41 (cliente WebAuthn). `@simplewebauthn/browser` **não** está autorizado.

## 8. Riscos e limitações abertos

- Perda de contadores não persistidos após reinício (3.9): **aberto, não aceito**.
- Armazenamento de desafios e eventos sem teto, só limitado por taxa.
- Orçamentos sem isolamento completo entre classes.
- Relógio do host, pipe do Windows e cabeçalhos do provedor: **[N]**.
- Itens **[V]** podem mudar o desenho; nesse caso o PR para e volta ao proprietário.
- Nada deste documento foi executado ou medido.

## 9. Decisões pendentes

| Decisão | Proposta | Estado |
|---|---|---|
| D44 | Instância única e atomicidade em processo, sem migration enquanto as garantias forem demonstradas | **Pendente** |
| D45 | Rotação do `AUTH_CHANNEL_SECRET` por janela de manutenção como mecanismo inicial | **Pendente** |
| D46 | Valores dos orçamentos, vagas, tetos, prazo por requisição e quarentena (135 s ou 315 s) | **Aprovada em parte:** só os valores do T2 (seção 3.1); orçamentos, limite por sessão, desafios, tetos de memória e quarentena **pendentes** |
| D47 | Falha fechada, modo degradado e tratamento dos contadores não persistidos (opções a, b ou c) | **Pendente** |
| D48 | Nenhuma confiança em IP; limite por origem adiado até garantia do provedor | **Pendente** |
| D49 | Acesso ao socket (mesmo usuário ou grupo dedicado) e sistema operacional alvo | **Pendente** |
| D50 | Nenhum expurgo de eventos; política para desafios expirados e crescimento das tabelas | **Pendente** |
| D51 | Emendas à seção 13.4 (seção 13.5 da proposta S5) | **Pendente** |
