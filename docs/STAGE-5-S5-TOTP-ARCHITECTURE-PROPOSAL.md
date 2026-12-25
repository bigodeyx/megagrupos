# Proposta: tentativas de autenticação por segredo com reserva durável

**Estado: proposta para auditoria. Nada foi implementado.** Este arquivo não está no Git, não altera decisão vigente e não autoriza código, migration, deploy, login real ou operadores. Base: head `9fc1fb8c1019039dc033479a6e6217d28caa1af9` (PR #34, sem merge).

**Revisão 2.** A verificação das perguntas da auditoria derrubou pontos da revisão 1, corrigidos no texto:

1. A reserva descrita admitia **25 de 25** tentativas sob `REPEATABLE READ` (3.1).
2. PostgreSQL 17 **não** é obrigatório (3.2 e 11.5).
3. O verificador **não tem** privilégio para revogar sessão pelo hash; o passo foi retirado (3.3).
4. A conta de tempo não fechava com a fila saturada, e a resposta fixa permitiria esgotar as conexões (3.3).
5. "O site não é afetado" era amplo demais (11.8).

## 1. Diagnóstico

Os problemas têm uma origem comum: hoje o código é **avaliado antes** de existir qualquer registro durável, e a contagem depende de uma **segunda escrita**, que pode falhar, expirar ou se perder.

| Sintoma | Causa |
|---|---|
| Falha não contada | a gravação vem depois da avaliação e é independente dela |
| Espera indefinida | para não perder a gravação, retiramos os limites (correção A) |
| Sessão depois do 504 | o aceite não tem prazo no banco; só o envio tem |
| Perda em reinício | a gravação pendente existe apenas na memória do processo |
| Diferença entre código certo e errado | são instruções diferentes, com travas, escritas e erros diferentes |

Ajustar limites de tempo apenas troca um sintoma por outro. É preciso inverter a ordem: **contar primeiro, avaliar depois**.

## 2. O que é possível garantir

| Garantia | Alcance |
|---|---|
| Nenhum código é avaliado sem contagem já confirmada no banco | total, dentro das premissas de durabilidade |
| Nenhuma sessão utilizável sem o token entregue | total (o banco guarda só o hash) |
| Comando que ficou esperando uma trava não cria sessão fora do prazo | total: o prazo é conferido no banco, depois das travas |
| **Nenhuma linha de sessão** após uma resposta negativa | **impossível de garantir.** Se o `COMMIT` estiver em curso quando o prazo vencer, ou a confirmação se perder, o banco pode ter gravado. A linha é inutilizável e expira |

A última linha é um limite de sistemas distribuídos, não desta arquitetura. Qualquer proposta que prometa o contrário apenas desloca a janela.

Premissas: `fsync` ligado, `synchronous_commit` ligado na reserva, um único primário. Restaurar um backup ou promover uma réplica assíncrona pode perder as últimas tentativas.

## 3. Arquitetura recomendada

### 3.1 Duas transações curtas

**1. Reserva** (`auth_verifier_totp_begin`), confirmada antes de avaliar:

- **atualiza** (não apenas lê com trava) a linha do usuário em uma tabela própria, `auth_throttle`, que só as funções do definidor alcançam;
- **recusa rodar** fora de `READ COMMITTED` (ver 11.1);
- conta as tentativas não bem-sucedidas dos últimos 15 minutos; com 5, recusa;
- insere em `auth_attempts` uma linha `pending`, com `deadline_at` calculado pelo relógio do banco;
- devolve o identificador da tentativa e o segredo cifrado.

**2. Decisão** (`auth_verifier_totp_finish`), **a mesma função para código certo e errado**:

- trava a tentativa (uso único) e a linha do usuário;
- confere `clock_timestamp() < deadline_at` **depois** das travas;
- grava o resultado; só o sucesso consome o passo TOTP e cria a sessão.

A verificação do código continua no processo do verificador: o banco nunca recebe a chave que decifra o segredo.

**A regra central:** uma reserva conta como falha até ser convertida em sucesso, na mesma transação que cria a sessão. O código errado não precisa de nenhuma escrita posterior para contar.

`auth_attempts` e `auth_throttle` **não têm chave estrangeira para `users`**: a inserção com chave estrangeira espera quem tiver a linha do usuário com `FOR UPDATE` (confirmado no protótipo).

### 3.2 Limites de tempo restaurados

Como cancelar deixa de perder contagem, a **conexão reservada ilimitada é removida**. Valores iniciais, **não medidos**, sujeitos a aprovação:

| Limite | Valor | Onde |
|---|---|---|
| aquisição de conexão | 1 s | cliente |
| `lock_timeout` | 1 s | banco |
| `statement_timeout` | 2 s | banco |
| `transaction_timeout` (opcional, só PostgreSQL 17) | 2,5 s | banco |
| `query_timeout` | 3 s | cliente |
| `deadline_at` | 3 s após a reserva | banco |
| resposta de `/totp/login` | **fixa em 4 s** | servidor |

### 3.3 Resposta que não revela o código

| Situação | Resposta |
|---|---|
| a reserva não pôde ser gravada (antes de avaliar) | 503, igual para qualquer código |
| sucesso confirmado pelo banco | 200 com o token |
| **qualquer outro caso** depois da reserva: errado, repetido, bloqueado, prazo, erro, resultado desconhecido | 401 |

Em `/totp/login`, toda resposta 200 ou 401 sai no **mesmo instante** (4 s após a chegada). A resposta passa a depender de um único fato: o banco confirmou ou não o sucesso. O erro real vai só para o log, com rota e código.

- E-mail desconhecido responde 401 no mesmo instante. A reserva dele atualiza uma linha sentinela, para falhar do mesmo modo que a de uma conta real (banco somente leitura) sem criar linhas.
- O tempo fixo não ocupa vaga: a vaga é liberada quando o trabalho no banco termina.
- Nenhuma revogação posterior: o verificador não tem esse privilégio, e a segurança não depende dela.
- A reserva só é feita se passou no máximo 1 s desde a chegada; depois disso responde 503 sem gravar. O prazo enviado ao banco é o menor entre 3 s e o que falta até 3,5 s da chegada.
- No máximo 16 respostas de `/totp/login` aguardando o instante fixo; acima disso, 503 antes da reserva.

### 3.4 Falhas, interrupções e reinícios

| Evento | Efeito |
|---|---|
| banco fora, somente leitura ou disco cheio na reserva | 503; **nada é avaliado** |
| falha na decisão | 401; a tentativa **já está contada** |
| processo morto ou reiniciado | a reserva está no banco; nada em memória para perder |
| trava longa na linha do usuário | só aquele usuário falha, em cerca de 1 s; as vagas são liberadas |
| queda do banco após a reserva | a reserva sobrevive (confirmado no protótipo) |
| várias instâncias | a contagem continua correta, pois é serializada no banco |

### 3.5 Escopo das rotas

- `/totp/login` e `/totp/confirm`: reserva e decisão.
- `/recovery-code/login`: entra no mesmo registro, pois compartilha o limite de 5. A comparação do código continua dentro do banco.
- `/invitation/redeem` e passkey: sem mudança. O bloqueio por conta **continua sem atingir o passkey**.
- `auth_is_locked` conta as **duas fontes** (como em 11.6): os eventos antigos `totp_rejected`/`recovery_code_rejected` e as tentativas não bem-sucedidas de `auth_attempts`. As funções novas gravam outros tipos de evento, para não contar em dobro.

## 4. Alternativas avaliadas

| Alternativa | Vantagem | Por que não |
|---|---|---|
| manter a correção A | sem migration | espera indefinida, sessão tardia e falhas perdidas continuam |
| repetir a gravação em fila na memória | sem migration | some no reinício; transfere o problema |
| livro em memória e degradação da classe S (T6 atual) | já desenhado | perde no reinício (D47); uma falha degrada todos os usuários |
| diário local em disco ou armazenamento externo (Redis) | sobrevive a falha do banco | segunda fonte de verdade, nova falha parcial e nova dependência |
| uma única função atômica, **sem reserva** | menor mudança, sem tabela de tentativas | um rollback ainda apaga a contagem; com falha só em um ramo, há tentativas não contadas |
| avaliar o TOTP dentro do banco | uma transação | leva a chave do segredo para o banco; o rollback continua |
| sessão inativa até ser confirmada | controla melhor a sessão tardia | a confirmação tem a mesma ambiguidade; muda a validação de sessão do painel |
| **reserva durável e decisão única (recomendada)** | a segurança depende só da ordem de dois commits | exige migration; custo abaixo |

**Custos da recomendada**

- Uma falha de infraestrutura consome uma das 5 tentativas do usuário legítimo. É deliberado; o passkey continua disponível.
- Quem conhece um e-mail pode bloquear o TOTP e a recuperação daquela conta (já é assim hoje). Limite de taxa (T5) continua necessário.
- O login por TOTP passa a levar 4 s.
- `auth_attempts` cresce e precisa de expurgo (D50).
- O verificador continua sendo ponto único de falha; com o banco fora, não há autenticação.

## 5. Impacto em decisões anteriores

Cada item exige decisão do proprietário. Nada muda no `DECISIONS.md` agora.

| Decisão | Impacto |
|---|---|
| correção A e a extensão pendente ao `accept_totp` | substituídas; a pendência deixa de existir |
| P7 (limites na conexão reservada) | a conexão reservada deixa de existir |
| P8 (500 e 504 para resultado desconhecido) | **muda em `/totp/login`**: 401 uniforme. As demais rotas não mudam |
| D46 (valores) | novos valores da seção 3.2 |
| D47 | adota a opção (b), reserva no banco; o livro em memória e a degradação deixam de ser necessários para segredos |
| D44 e T3 | a instância única deixa de ser requisito da **contagem**; continua para o cache de nonces |
| T6 | esta proposta antecipa e substitui o mutex e o livro de falhas |
| migration | nova (`0013`), aditiva; nenhuma em banco persistente sem autorização |

Modelo de confiança inalterado: um verificador comprometido ainda pode afirmar que um código confere, como hoje.

**Sequência sugerida:** branch nova a partir de `9fc1fb8`, com PR próprio empilhado sobre o #34. O head auditado não muda, e o merge do #34 continua sendo decisão separada.

## 6. Arquivos potencialmente afetados

| Arquivo | Mudança |
|---|---|
| `drizzle/0013_*.sql` e `drizzle/meta/` | tabelas, funções, gatilho de estado (`pending` para um estado final, sem `DELETE`), privilégios; as funções antigas continuam concedidas (a retirada é uma migration posterior, ver 11.6) |
| `src/auth-verifier/service.ts` | reserva, decisão, fim de `logRejection` para segredos |
| `src/auth-verifier/gate.ts`, `databases.ts` | um pool com limites; remove a conexão reservada |
| `src/auth-verifier/server.ts` | resposta uniforme e em tempo fixo |
| `src/auth-verifier/shutdown.ts`, `scripts/auth-verifier.ts` | simplificação |
| `tests/unit/`, `tests/integration/` | ver seção 8; testes de privilégios e de migrations |
| `docs/` | plano, banco e decisões, depois de aprovado |

**Site público: nenhum arquivo.** Não há rota, consulta, dependência ou privilégio novo para o papel do site. O efeito indireto pelo banco compartilhado está em 11.8. Nenhuma dependência nova.

## 7. Critérios de aceitação

1. Nenhuma avaliação sem reserva confirmada: com a reserva falhando, o código nunca é comparado.
2. Em qualquer combinação de paralelismo e falha, no máximo 5 tentativas **pendentes ou fracassadas** por usuário na janela de 15 minutos. Sucessos não contam (comportamento atual do produto); o total de avaliações é, portanto, no máximo 5 mais os sucessos.
3. Morte do processo ou queda do banco em qualquer ponto não reduz a contagem.
4. Nenhuma requisição ou transação dura mais que os limites; nenhuma vaga fica presa.
5. Nenhuma sessão criada por comando que acordou depois de `deadline_at`; nenhuma sessão utilizável sem 200.
6. Para qualquer falha injetada, código certo e errado têm o mesmo status, corpo e instante, salvo sucesso confirmado.
7. O papel do site e o do painel não leem, gravam nem travam as tabelas novas.
8. Passkey atendido durante bloqueio e falha, nas condições medidas.
9. `validate` e `integration` verdes, sem enfraquecer testes existentes. Testes que afirmam o comportamento substituído (conexão reservada, 500/504 em `/totp/login`) são reescritos e **listados um a um** no PR.

## 8. Plano de testes com PostgreSQL real

Banco descartável, cliente HTTP real, limites de produção. Cada teste confere respostas, `auth_attempts`, eventos, sessões e o passo TOTP.

| Grupo | Casos |
|---|---|
| concorrência | 25 tentativas paralelas com 1 e com 2 processos verificadores: exatamente 5 avaliadas |
| travas | linha do usuário por 50 s; `auth_throttle`; `auth_attempts`; `sessions`; `auth_events` (falha só num ramo) |
| prazo | trava solta antes e depois de `deadline_at`, nas duas ordens |
| gravação | somente leitura; permissão revogada em cada tabela; erro forçado por gatilho em cada escrita; disco cheio em volume descartável, se o ambiente permitir |
| interrupção | `pg_terminate_backend` antes e durante a decisão; `pg_ctl stop -m immediate`; `SIGKILL` do verificador; desligamento |
| rede | proxy de teste que atrasa, corta e descarta a resposta do `COMMIT` |
| revelação | matriz falha × código, comparando status, corpo e instante; medição de dispersão com amostras |
| privilégios | papéis do site, do painel e do verificador |
| migration | de `0012` para `0013`, em banco vazio e com dados sintéticos |

## 9. Verificado agora e não verificado

Protótipo com **tabelas de brinquedo** em cluster descartável (depois apagado), sem as migrations do projeto. Ele prova os mecanismos do PostgreSQL, **não** a implementação.

| Mecanismo | Resultado |
|---|---|
| reserva com a linha do usuário travada | gravada |
| inserção com chave estrangeira sob a mesma trava | falha (`55P03`) |
| 25 reservas paralelas | exatamente 5 |
| papel sem privilégio tentando travar `auth_throttle` | recusado (`42501`) |
| usuário travado, código certo e errado | mesmo erro, em cerca de 2 s; 2 tentativas contadas, 0 sessões |
| trava solta depois do prazo, código certo | recusado, 0 sessões |
| falha só no ramo de sucesso | **respostas internas diferentes** (erro em 2 s e recusa em 4 ms), ambas contadas. Por isso a seção 3.3 |
| banco somente leitura | reserva recusada |
| conexão encerrada durante a decisão | tentativa continua contada |
| `transaction_timeout` | cancela em cerca de 1 s |
| queda abrupta do banco | 5 reservas sobrevivem; a sexta é recusada |

**Não verificado:** resposta fixa no servidor, `COMMIT` em curso no prazo, disco cheio, partição de rede, réplicas, carga, dispersão de tempo e as correções da revisão 2 aplicadas em conjunto. Uma operação de disco travada no sistema operacional não é cancelável por nenhum limite.

## 10. Decisões pedidas

1. Aprovar a arquitetura (reserva durável e decisão única) e a migration `0013`, apenas em bancos descartáveis.
2. Aprovar a resposta uniforme em tempo fixo em `/totp/login`, no lugar de 500 e 504.
3. Aceitar que falhas de infraestrutura consumam tentativas do usuário.
4. Aprovar o código de recuperação no mesmo registro.
5. Aprovar os valores iniciais da seção 3.2 para medição.
6. Aprovar a sequência de branch e PR da seção 5.

Mesmo implementada, a proposta **não** habilita autenticação real: faltam ao menos limite de taxa, emissão de convites, ambiente de produção e as condições já registradas para ativação.

## 11. Esclarecimentos da auditoria

Nada nesta seção aprova a D47, altera a D46 ou antecipa o T6.

### 11.1 Atomicidade da reserva

A reserva é **uma instrução em autocommit** que chama uma função. Dentro dela, numa só transação:

1. cria a linha de `auth_throttle` do usuário, se faltar;
2. **atualiza** essa linha, o que serializa todas as reservas do mesmo usuário até o `COMMIT`;
3. conta as tentativas não bem-sucedidas dos últimos 15 minutos;
4. com menos de 5, insere a nova.

Em `READ COMMITTED`, cada comando da função lê um retrato novo; quem esperou a trava já enxerga a reserva confirmada pelo anterior. O código só é comparado depois da resposta do `COMMIT`. Se o `COMMIT` tiver resultado desconhecido, nada é avaliado (503); a tentativa pode ter sido contada.

| Teste com 25 chamadas paralelas (tabelas de brinquedo) | Admitidas |
|---|---|
| trava `FOR UPDATE`, `READ COMMITTED` | 5 |
| trava `FOR UPDATE`, `REPEATABLE READ` | **25** (falha do desenho da revisão 1) |
| atualização da linha, `REPEATABLE READ` | 1, com 24 erros (falha fechada) |

Por isso há duas barreiras: a atualização da linha e a recusa explícita de outro nível de isolamento. A versão com as duas ainda não foi testada.

Limites: a contagem depende do relógio do banco (um salto para a frente expira tentativas antes da hora); e chamar a reserva dentro de uma transação que depois é desfeita apagaria a contagem. Só o verificador a executa, e um teste deve proibir esse uso.

### 11.2 Sessão criada por um COMMIT tardio

É um argumento por construção, **não uma prova formal**:

1. O token são 32 bytes aleatórios gerados no verificador.
2. O banco recebe e guarda apenas o SHA-256.
3. O token só sai do processo numa resposta 200.
4. Há um único envio por requisição: depois de enviado o 401, nada mais sai.
5. Usar a sessão exige apresentar o token ao painel, que calcula o hash.

Logo, sem 200 ninguém possui o token. A linha expira 15 minutos após o início do comando, mesmo que o `COMMIT` termine depois.

Premissas: o token não é registrado em log nem exposto em despejo de memória; e um papel do banco com acesso ao hash **e** permissão de executar as funções de sessão está fora do modelo (hoje o papel do painel não lê tabelas). A linha **continua existindo**, aparece na auditoria como emitida e consome o código daquele período. Falta verificar se alguma regra decide algo pela mera existência de sessão; isso vira critério de aceitação.

Testes exigidos: proxy que retém a confirmação do `COMMIT`; conferência de que o token não aparece em resposta, log ou erro.

### 11.3 Resposta em tempo fixo sob falhas

| Cenário | Resposta | Tentativa |
|---|---|---|
| fila cheia, mais de 1 s de espera ou 16 respostas pendentes | 503 imediato | não reservada |
| banco indisponível ou somente leitura | 503 ao falhar a reserva (até cerca de 2 s) | não avaliada |
| resposta da reserva perdida na rede | 503 | pode ter sido contada |
| falha na decisão ou resposta do `COMMIT` perdida | 401 aos 4 s | contada; pode haver sessão inutilizável |
| usuário bloqueado ou e-mail desconhecido | 401 aos 4 s | nenhuma nova |
| conexão entre painel e verificador cai | o painel trata como resultado desconhecido e não repete | contada se reservada |

- O 503 sai antes de qualquer avaliação, então não revela o código.
- "Mesmo instante" vale enquanto o processo não estiver saturado: o temporizador do Node pode atrasar. A dispersão precisa ser medida.
- Trava aplicada só à linha de um usuário faz a reserva dele responder 503, e um e-mail desconhecido, 401. Só quem administra o banco consegue provocar isso.
- A capacidade fica em cerca de 4 logins por TOTP por segundo (16 em 4 s). Uma inundação ainda disputa as 64 conexões com o passkey; **não há isolamento completo**.

### 11.4 Bloqueio intencional de operadores

**Não é possível impedir totalmente com bloqueio por conta.** Quem conhece o e-mail e alcança o login pode gastar as 5 tentativas a cada 15 minutos. Isso já vale hoje.

| Medida | Efeito | Situação |
|---|---|---|
| passkey como via principal (duas por operador), fora do bloqueio | o operador continua entrando | já existe |
| painel atrás de proteção do provedor | reduz quem alcança o login | exigida para o staging (D36); não implantada |
| alerta quando uma conta é bloqueada | resposta humana | não projetada |
| limite por origem na borda ou no provedor | encarece o ataque | T5 e D48; a 13.4 ainda exige limite por origem |
| balde separado para dispositivo já reconhecido (*cookie* assinado) | terceiro não esgota o balde do operador | **não faz parte desta proposta**; exigiria decisão |

Quem perde a passkey e está sob ataque fica sem o TOTP e sem o código de recuperação; resta a recuperação administrativa por duas pessoas.

### 11.5 PostgreSQL 17

**Não é obrigatório**, ao contrário do que a revisão 1 afirmava. Cada operação é uma única instrução, e `statement_timeout` limita a função inteira (cancelou aos 1,0 s uma função de 1,4 s). O que ele não cobre é trabalho feito no `COMMIT`: um gatilho adiado de 2 s foi confirmado com `statement_timeout` de 1 s, enquanto `transaction_timeout` (novo no 17) o cancelou. A decisão proposta não usa gatilho adiado. Não testei esperas de disco ou de réplica no `COMMIT`, e nenhum dos dois limites é promessa para elas.

Recomendação: `lock_timeout`, `statement_timeout` e `query_timeout` como requisito; `transaction_timeout` como defesa adicional onde houver 17. O CI já usa 17.

### 11.6 Segurança e reversibilidade da migration

**Aplicação**

- `0013` só acrescenta tabelas e funções e substitui `auth_is_locked`; migrations antigas não mudam.
- Durante a transição, `auth_is_locked` conta as duas fontes: eventos antigos e tentativas novas. A decisão nova usa tipos de evento distintos, para não contar em dobro.
- A retirada de privilégios antigos vai numa migration posterior, depois de o verificador novo estar em uso.
- Só por `db:migrate` explícito, nunca no *build* nem na partida, com conferência prévia e *backup*. Nenhum banco persistente sem autorização.
- O Drizzle aplica as pendentes **em uma única transação** (conferido no código da biblioteca): falha no meio desfaz tudo.

**Reversão**

- **Não há reversão automática.** Será uma migration nova que restaura funções e privilégios anteriores, escrita e testada junto.
- Ordem: desligar o TOTP, voltar o código, aguardar 15 minutos, aplicar a reversão. Assim nenhuma contagem ativa é ignorada.
- As tabelas novas ficam; apagá-las é destrutivo e exige autorização própria.
- Aceitação: `0012` → `0013` → reversão, comparando definições, donos e privilégios com o estado original.

### 11.7 Decisões que precisam de alteração formal

| Decisão | Alteração necessária |
|---|---|
| D46, parte aprovada (T2) | pool, conexão reservada, espera na fila e tempo de resposta do TOTP |
| desenho T2: P7 e P8 | fim da conexão reservada; 401 no lugar de 500 e 504 em `/totp/login` |
| exceção da correção A e pendência do `accept_totp` | encerrar as duas |
| D47 | escolher a opção (b) |
| D44 | a instância única deixa de justificar a contagem; o restante continua |
| D50 | retenção e expurgo de `auth_attempts` |
| D51 e seção 13.4 | contagem durável como critério; o limite por origem segue em vigor |
| escopo do T6 | retirar mutex e livro de falhas |
| migration `0013` e a de retirada de privilégios | autorizações próprias |

D36, D42, D43 e D48 não mudam.

### 11.8 Site público

| Aspecto | Impacto |
|---|---|
| código, rotas, HTML e SEO | nenhum: o site não importa banco nem autenticação |
| privilégios | o papel do site não alcança as tabelas novas |
| desempenho hoje | nenhum esperado, pois o site não consulta o banco |
| desempenho com o catálogo no mesmo banco | **há disputa** de CPU, disco e conexões; uma inundação de login pode afetá-lo |
| disponibilidade | a queda do verificador não derruba o site; a queda ou o disco cheio de um banco compartilhado afetaria o catálogo futuro |
| isolamento | lógico, por papéis, e **não de recursos** |

Para a frente de catálogo: limite de conexões por papel, expurgo de `auth_attempts`, limite de taxa antes do login e, se as medições pedirem, banco separado para a autenticação. Nada disso foi medido.

## 12. Resultados do experimento (branch `feat/s5-durable-attempts-experiment`)

Somente local e em bancos descartáveis. Nada aqui aprova D46 ou D47.

**Diferenças em relação ao texto acima**

- Reversão: `drizzle/reversions/0013_revert.sql`, fora do diário do Drizzle (`db:migrate` nunca a aplica), e não uma migration nova. A linha do diário fica; reaplicar exige uma migration nova. Testada como superusuário, não como o papel migrador.
- `transaction_timeout` (PostgreSQL 17) não foi usado.
- Status fixo em 4 s só em `/totp/login`. `/recovery-code/login` e `/totp/confirm` usam o registro, mas mantêm os status do T2: se uma falha atingir só o ramo de sucesso, código certo recebe 500 e errado 401.

**Medições** (uma máquina de desenvolvimento, Windows, PostgreSQL 17 local; duas rodadas por árvore, ordem alternada; base = `9fc1fb8`)

| Medida | Base | Experimento |
|---|---|---|
| passkey ociosa, p50 | 10 a 21 ms | 10 a 21 ms (ruído) |
| passkey sob 40 clientes em TOTP, p95 | 96 a 132 ms | 46 a 103 ms |
| TOTP recusado, resposta p50 | 4 a 25 ms | cerca de 4.020 ms |
| reserva mais decisão, sem a espera, p95 | 2 a 3 ms | 4 a 5 ms |
| TOTP recusados por segundo, no máximo | cerca de 390 | **3,9** |

**Risco novo que pede decisão:** com 16 respostas pendentes de 4 s, cerca de **4 requisições por segundo, sem conhecer nenhum e-mail, ocupam todas as vagas e o TOTP de todos responde 503**. A passkey continua atendida. Antes eram necessárias centenas por segundo. Limite por origem (T5) ou outro valor para o teto não foram implementados.

**Efeitos de uma resposta perdida depois do COMMIT**

A operação é gravada, mas quem chamou recebe falha. São **riscos residuais sujeitos a auditoria e bloqueantes para qualquer ativação real**, até avaliação específica. Não foram corrigidos neste experimento.

| Efeito | Antes (`9fc1fb8`) | Nesta arquitetura |
|---|---|---|
| **Código de recuperação consumido** sem sessão entregue | **Preexistente** (por leitura do código: o resgate já era um único comando com COMMIT próprio) | Continua igual. Testado |
| **Fator TOTP confirmado** depois de resposta de falha | **Preexistente** (pelo mesmo motivo) | Continua igual. Testado |
| Sessão TOTP órfã e passo gasto | **Preexistente** | Continua igual; a resposta agora é 401 em 4 s. Testado |
| Tentativa contada como falha sem que o código tenha sido julgado (queda, prazo, erro) | Não existia | **Novo**, aceito experimentalmente: cinco falhas de infraestrutura bloqueiam TOTP e recuperação por 15 minutos |
| Todos os TOTP em 503 com cerca de 4 requisições por segundo | Não existia nessa escala | **Novo** (teto de 16 respostas pendentes) |

**Código de recuperação.** O consumo é **permanente**: nada devolve o código. Cada ocorrência gasta um dos 10. Gerar um lote novo exige sessão de nível 2 com reautenticação recente (passkey); quem está sem passkey não consegue repor. A sessão órfã é de nível 1, dura 15 minutos e o token nunca saiu do verificador.

**Confirmação tardia do fator.** O fator fica ativo e, se a conta já tiver duas passkeys, ela é **ativada**, embora a resposta seja 500. Os eventos `totp_enrolled` e `user_activated` são gravados normalmente. Pelo SQL (não testado), repetir a confirmação é recusado, e uma sessão de nível 1 não consegue reiniciar o cadastro porque já há fator confirmado. O segredo ativo é o que o próprio usuário já cadastrou no aplicativo.

**Não verificado:** volume realmente cheio (simulado por gatilho com `53100`); perda de rede entre máquinas (só proxy local); carga em hardware de produção; carga prolongada; a parada `pg_ctl -m immediate` foi um roteiro local, fora do CI.
