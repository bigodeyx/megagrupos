# S2 — Usuários, sessões e MFA: proposta técnica (revisão 2)

Status: **aprovada (PR #15) e implementada e integrada (PR #16, merge `3e7bac9`; migration `0007`, ainda não aplicada a banco persistente); ver `docs/DATABASE.md`, "Usuários, sessões e verificador".** Desvios da implementação em relação ao texto abaixo: (1) o token chega ao banco **já em hash** (não em texto), para não aparecer em log; (2) os campos de evidência do banco são verificação de consistência e trilha de auditoria, **não prova criptográfica independente** da assinatura, que só o verificador confere; (3) o contador é decidido pelo banco (a biblioteca recebe 0), com bloqueio e evento na regressão; (4) a reautenticação por TOTP para contas sem privilégio **não** foi implementada (não há contas sem privilégio antes da S3); (5) limites por origem ficam para a S6, e há apenas o bloqueio por conta (5 falhas em 15 min); (6) o canal interno usa HMAC com `nonce` (mTLS ficou como alternativa); (7) **após a auditoria do PR #16, a recuperação administrativa é exclusiva do operador**: o verificador e a aplicação não têm função nem privilégio para aprovar, cancelar ou concluir; as aprovações com passkey `aal2` descritas abaixo ficam reservadas para quando a S3 definir quem pode aprovar. Enquanto isso o banco impõe, por trigger, o atraso de 24 h e os dois aprovadores ativos e distintos, e cada aprovador é validado por uma identidade de operador registrada (token de prova, não texto livre); o procedimento normal exige duas pessoas responsáveis diferentes e o emergencial exige um autorizador específico. Escopo: somente a equipe interna tem conta; nenhum login público.

Verificado em 2026-12-19 (páginas oficiais e registro npm). Itens marcados **[não verificado]** não puderam ser confirmados e devem ser conferidos antes da implementação.

## Decisões do proprietário já registradas
- **D1:** opção A (sessões próprias no PostgreSQL com `@simplewebauthn/server`), aprovada em princípio.
- **D2:** ociosidade de 30 min, duração absoluta de 8 h, reautenticação sensível em 10 min.
- **D4:** recuperação de administrador exige procedimento fora de banda, dois responsáveis distintos e conta de emergência protegida. As identidades serão definidas pelo proprietário antes da ativação.
- **Verificador separado:** obrigatório no desenho desde a S2.

## 1. A restrição que decide a escolha

O plano (seção 7.2 de `STAGE-5-SECURITY-PLAN.md`) exige que a identidade seja provada **dentro do banco**: cada função privilegiada recebe o token de sessão, calcula o hash e confere `sessions`, `users` e o papel antes de escrever. Logo, as tabelas de identidade não podem ser lidas nem escritas diretamente pela aplicação, e **a aplicação principal não pode ser quem cria sessões**: se pudesse, uma aplicação comprometida fabricaria a sessão de qualquer usuário. Este é o motivo do verificador separado (seção 4).

## 2. Comparação das opções

| Critério | A. Sessões próprias + passkeys (SimpleWebAuthn) + TOTP | B. Biblioteca (Better Auth) | C. Provedor gerenciado |
|---|---|---|---|
| Sessão validada dentro do banco (7.2) | **Sim** | **Não** sem reescrever o adaptador: a biblioteca grava suas tabelas com o papel da aplicação | **Não**: o banco só veria um `user_id` informado pela aplicação |
| Emissão de sessão fora do processo principal | **Sim** (verificador, seção 4) | Não previsto | Não aplicável |
| Passkeys | `@simplewebauthn/server` | Plugin que usa o SimpleWebAuthn por baixo | Clerk: só plano pago; WorkOS: incluído; Stytch **[não verificado]** |
| MFA nos fluxos de passkey | Definido por nós (seção 5) | O 2FA é imposto por padrão só em e-mail, usuário e telefone; passkey não passa por ele | Depende do provedor |
| Next.js 16 | Independente de framework | **[não verificado]** | **[não verificado]** |
| Custo | 0 | 0 | Clerk Pro US$ 25/mês para passkey e MFA; WorkOS grátis até 1 milhão de usuários ativos/mês; Stytch grátis até 10 mil |
| Dados com terceiros / LGPD | Nenhum | Nenhum | Região não declarada nas páginas de preço |
| Acesso de emergência independente | Total | Total | Depende da conta do fornecedor |

Lucia foi descontinuado em março de 2025; Auth.js passou a fazer parte do Better Auth. O guia oficial do Next.js manda checar a sessão numa camada de acesso a dados e usar o `proxy.ts` só para verificações otimistas, o que combina com a validação no banco.

**Recomendação: opção A** com o verificador separado.

## 3. Dependências, versões e licenças (conferidas em 2026-12-19, nada instalado)

Resolvi a árvore num diretório temporário com `npm install --package-lock-only --ignore-scripts`, fora do repositório.

- **Dependência direta nova: `@simplewebauthn/server@14.2.1`**, MIT, `engines.node >= 22` (o projeto usa Node 22.14), publicada em 2026-12-15, repositório `MasterKale/SimpleWebAuthn`. O pacote `@simplewebauthn/browser@14.2.0` (MIT, sem dependências) só entra na S5, com a interface.
- **Árvore completa: 25 pacotes** (1 direto e 24 transitivos), todos de licença permissiva: 21 MIT, 2 0BSD, 1 BSD-3-Clause e 1 Apache-2.0 (`reflect-metadata`). Os transitivos principais são `@peculiar/*` (ASN.1 e X.509), `@levischuck/tiny-cbor`, `@hexagon/base64`, `tsyringe`, `tslib`, `asn1js`, `pvtsutils` e `pvutils`. A primeira versão da proposta falava em "uma dependência"; o correto é **uma direta e 24 transitivas**.
- **Sem dependência nova:** TOTP (RFC 6238), geração e comparação em tempo constante de tokens, hash (`node:crypto` e `sha256()` do PostgreSQL) e cifra do segredo TOTP (AES-256-GCM).
- **Antes de instalar, no PR de S2:** repetir `npm view`, `pnpm audit`, conferir o changelog das versões 14.x, fixar a versão exata no `pnpm-lock.yaml` e relatar a árvore. Manter a regra do projeto: nada é instalado sem a aprovação explícita da S2.
- **Custos:** nenhum serviço pago.

## 4. Arquitetura revisada: servidor principal e verificador

### 4.1 Os três atores e onde ficam as credenciais

| Ator | Papel no banco | Onde roda e quais segredos tem |
|---|---|---|
| **Aplicação principal** (Next.js) | `megagrupos_app_admin` (e `app_public` para leitura pública) | Só a credencial de `app_admin` e a chave de assinatura das requisições ao verificador. **Não tem** a credencial do verificador, a chave de cifra do TOTP nem acesso ao banco como `megagrupos_auth_verifier` |
| **Verificador** (processo próprio, sem framework web, `src/auth-verifier/`, ponto de entrada `pnpm auth:verifier`) | `megagrupos_auth_verifier` (papel de **login próprio**) | Credencial do banco do verificador, chave de cifra do TOTP e segredo de validação das requisições. Guardados em armazenamento de segredos **separado** do da aplicação |
| **Operador** (scripts locais, fora do runtime) | `megagrupos_migrator` | Conexão administrativa fora do repositório, usada só em convite do primeiro administrador e procedimentos de emergência |

**Requisito de implantação:** o verificador roda como outro usuário do sistema operacional, contêiner ou serviço, com arquivos de segredo legíveis só por ele. Se aplicação e verificador compartilham o mesmo usuário e o mesmo arquivo de ambiente, a separação deixa de existir; isso deve ser verificado antes de qualquer liberação (checklist na S7). O `pg_hba.conf` do operador deve limitar o login de `megagrupos_auth_verifier` ao endereço do verificador **[configuração do operador, fora do repositório]**.

### 4.2 Papéis do banco
`megagrupos_auth_verifier`: `LOGIN`, `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`, `CONNECTION LIMIT` baixo, **sem associação a nenhum outro papel e nenhum outro papel é membro dele**, sem `CREATE`, sem privilégio em nenhuma tabela. O `megagrupos_definer` continua `NOLOGIN` e dono das funções. O verificador só tem `USAGE` no esquema e `EXECUTE` nas funções `auth_verifier_*`.

### 4.3 Quem pode executar o quê
(`EXECUTE` é revogado de `PUBLIC` em todas; nenhum papel tem privilégio direto em `users`, `sessions`, `webauthn_credentials`, `webauthn_challenges`, `totp_factors`, `recovery_codes`, `invitations`, `login_verifications`, `recovery_requests`, `auth_events`.)

| Função (`SECURITY DEFINER`, dono `megagrupos_definer`) | `app_public` | `app_admin` | `auth_verifier` |
|---|---|---|---|
| `auth_validate_session(token)`: devolve usuário e `aal` ou nada | não | **sim** | não |
| `auth_revoke_session(token)`: encerra a própria sessão | não | **sim** | não |
| `auth_verifier_issue_challenge(purpose, user_hint)` | não | não | **sim** |
| `auth_verifier_consume_challenge(id, purpose)` (atômica) | não | não | **sim** |
| `auth_verifier_get_credential(credential_id)`: chave pública e estado | não | não | **sim** |
| `auth_verifier_complete_login(evidência)`: valida no banco tudo o que o banco pode validar e emite a sessão | não | não | **sim** |
| `auth_verifier_complete_registration(evidência)` | não | não | **sim** |
| `auth_verifier_verify_totp(user, step)` e `auth_verifier_redeem_recovery(código)` | não | não | **sim** |
| `auth_verifier_reauthenticate(sessão, evidência)`: única forma de atualizar `reauthenticated_at` | não | não | **sim** |
| Gestão (convidar, desativar, revogar todas as sessões, aprovar recuperação) | não | **não, na S2** | não |

A gestão de usuários não é exposta à aplicação na S2: existe só como scripts do operador (`migrator`) e, depois, como funções da S4 que validam sessão, papel e reautenticação. Assim `app_admin` **não tem nenhum caminho para criar, elevar ou reativar sessão ou credencial**.

### 4.4 Como o servidor principal conversa com o verificador
- Canal interno (soquete Unix ou interface privada, nunca exposto à internet), HTTP simples, **com autenticação mútua**: requisições assinadas com HMAC-SHA256 sobre método, caminho, corpo, `timestamp` (janela de 30 s) e `nonce` de uso único, ou mTLS; a escolha final fica para a implementação **[a decidir no PR de S2]**.
- Endpoints: `POST /challenge`, `/verify-login`, `/verify-registration`, `/verify-totp`, `/redeem-recovery`, `/reauthenticate`. Entradas aceitas: o identificador do desafio, a resposta WebAuthn bruta, o convite ou código, e uma dica de IP para limites de uso. O verificador **nunca aceita** `user_id`, papel, `aal`, `origin`, `rpID` ou `userVerification` da requisição: tudo isso vem da configuração do verificador e do banco.
- Em caso de sucesso o verificador devolve **o token de sessão** (gerado por ele, 256 bits), e a aplicação o coloca no cookie; o banco guarda só o hash. Limite honesto: uma aplicação comprometida **vê o token de logins legítimos** (equivale a roubo de sessão, limitado por `aal`, expiração, revogação e reautenticação), mas **não consegue criar uma sessão sem uma cerimônia real**, pois não possui a credencial do verificador nem a chave privada do autenticador.

### 4.5 Como impedir que o servidor principal assuma o papel do verificador
1. Credenciais e segredos distintos e armazenados separadamente (4.1); a aplicação não recebe a senha de `auth_verifier` em nenhuma variável.
2. Os dois papéis são `NOINHERIT`, sem associação cruzada e sem `SET`; `SET ROLE`, `SET SESSION AUTHORIZATION` e `RESET ROLE` falham (testado).
3. `app_admin` não tem `EXECUTE` em nenhuma função `auth_verifier_*` e não lê nenhuma tabela de identidade (testado com login real: `42501`).
4. Nenhuma função de `app_admin` emite, renova ou eleva sessão, nem altera `reauthenticated_at`.
5. `pg_hba.conf` restringe o login do verificador à origem dele (configuração do operador).
6. O `db:verify-integrity` e o manifesto registram quais funções cada papel executa; qualquer `EXECUTE` a mais falha a verificação.
7. **Defesa adicional no banco, sem confiar no verificador:** toda linha de `sessions` referencia (chave estrangeira única e `NOT NULL`) uma linha de `login_verifications`, escrita apenas por `auth_verifier_complete_login`. Esta guarda a evidência de que o banco confere: desafio consumido e do tipo certo, usuário e credencial ativos, `user verification` verdadeiro, `origin` e `rpIdHash` iguais aos de `auth_config` (tabela do operador), contador estritamente maior, `aal` coerente com o método. O único dado que o banco não confere é a assinatura criptográfica, a cargo do verificador.

### 4.6 O que o verificador valida antes de emitir sessão
Na ordem: (1) consumir o desafio de forma atômica (4.8); (2) `clientDataJSON.type`, `challenge`, **origin** e **RP ID** contra a configuração fixa do ambiente; (3) **assinatura** sobre `authenticatorData` e o hash do `clientDataJSON` com a chave pública do banco; (4) flags de **presença e verificação de usuário** (`UV` obrigatório); (5) **estado da credencial** (não revogada, não bloqueada) e do **usuário** (`active`); (6) contador de assinatura estritamente crescente quando o autenticador o usa; (7) chamada a `auth_verifier_complete_login` com a evidência, que repete no banco os controles possíveis (4.5, item 7) e só então grava `login_verifications`, atualiza o contador, grava `auth_events` e insere a sessão. Qualquer falha em qualquer passo: nenhuma sessão, evento de rejeição, e o desafio permanece consumido.

## 5. Fatores e níveis exigidos em cada fluxo

**TOTP sozinho nunca cria uma sessão administrativa privilegiada.** Definição dos níveis:
- **`aal2` (privilegiado):** somente passkey com verificação de usuário, verificada pelo verificador. É o único nível aceito pelas funções de moderação (S4) e de gestão.
- **`aal1` (limitado):** sessão curta (15 min, sem renovação) emitida por convite, TOTP ou código de recuperação **somente** para cadastrar uma nova passkey. Não carrega papel, permissão nem escopo; as funções privilegiadas recusam `aal1`.

| Fluxo | Fatores exigidos | Resultado |
|---|---|---|
| Primeiro acesso (convite) | Token de convite de uso único entregue fora de banda + cadastro de passkey com UV | `aal2` após o cadastro; segundo fator (TOTP) e segunda passkey exigidos antes da ativação da conta |
| Login diário | Passkey com UV | `aal2`, 30 min de ociosidade, 8 h absolutas |
| Reautenticação sensível (≤ 10 min) | Nova asserção de passkey com UV, verificada pelo verificador | Atualiza `reauthenticated_at` |
| Perda do dispositivo (conta comum) | TOTP **ou** código de recuperação, mais validação fora de banda | `aal1` limitado para cadastrar nova passkey; nunca privilégio |
| Recuperação de administrador | Seção 7 | Idem, com aprovação independente |
| Nova passkey ou novo TOTP | Sessão `aal2` com reautenticação recente | Evento e aviso aos demais administradores |

TOTP serve para: confirmar posse na ativação, reautenticar contas **sem privilégio**, e compor a recuperação. Nunca para login administrativo.

## 6. Desafios, replay e revogação concorrente

**Consumo atômico do desafio.** `auth_verifier_consume_challenge` faz, em um único comando, `UPDATE webauthn_challenges SET consumed_at = now() WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now() RETURNING ...`. Se não devolver uma linha, falha. O desafio é consumido **antes** da verificação criptográfica, e uma tentativa falha **não** o devolve (nada de reutilização). Desafios: 32 bytes aleatórios gerados pelo verificador, vida de 2 minutos, vinculados a finalidade e, quando houver, ao usuário.

**Replay.** Mesmo desafio, mesma asserção ou mesmo código de recuperação duas vezes: a segunda falha. O contador de assinatura é atualizado por comparação e troca na mesma transação (`UPDATE ... SET counter = $novo WHERE id = $1 AND counter < $novo`); regressão ou igualdade (quando o autenticador usa contador) bloqueia a credencial e gera evento `credential_clone_suspected`. O passo do TOTP aceito é gravado e não pode ser reutilizado; códigos de recuperação e convites têm uso único por `UPDATE ... WHERE used_at IS NULL`.

**Revogação concorrente.** Ordem fixa de bloqueios: `users` → `webauthn_credentials` → `sessions`. A emissão de sessão e a revogação (de sessão, de credencial, de usuário, "todas as sessões") bloqueiam a linha do usuário (`FOR UPDATE`), então a emissão enxerga a revogação já confirmada, ou a revogação espera a emissão e depois revoga a sessão nova. `auth_validate_session` repete a conferência de revogação e do estado do usuário a **cada** chamada, sob bloqueio de linha quando usada por funções de escrita. Uma sessão nunca sobrevive à desativação do usuário nem à revogação da credencial que a originou.

## 7. Recuperação administrativa

- **Conta de emergência (`break-glass`):** conta administrativa dedicada, sem uso diário, com **pelo menos duas chaves de segurança físicas** guardadas por **dois responsáveis distintos**; cada uso gera alerta imediato ao proprietário e aos demais administradores. As identidades são definidas pelo proprietário antes da ativação (D4).
- **Códigos de recuperação:** 10 códigos de 128 bits (base32), mostrados **uma única vez** e guardados fora do sistema; no banco existe apenas o hash SHA-256, comparado em tempo constante; uso único; regenerar invalida todos os anteriores; a visualização exige sessão `aal2` com reautenticação. Os códigos sozinhos nunca dão `aal2`.
- **Pedido de recuperação de administrador (`recovery_requests`):** (1) o pedido é aberto pelo operador após **validação fora de banda** da identidade; (2) exige a **aprovação independente de dois responsáveis distintos**, nenhum deles o administrador recuperado, cada aprovação com passkey `aal2` e reautenticação recente (validada pelo verificador); (3) **atraso de segurança** de 24 horas com notificação ao usuário afetado e a todos os administradores, e cancelamento por qualquer um dos dois responsáveis; (4) um responsável não pode aprovar duas vezes nem o próprio pedido (restrição no banco).
- **Conclusão:** em uma transação, **revoga todas as sessões**, **todas as credenciais WebAuthn**, o TOTP e os códigos restantes do administrador, marca o usuário como `recovering`, emite um convite de uso único e uma sessão `aal1` apenas para cadastrar nova passkey, e grava os eventos. Nenhum privilégio é restaurado até o novo cadastro e a reautenticação.
- **Sessões comprometidas:** "revogar tudo" é uma ação do operador e, depois, da S4; encerra todas as sessões do usuário, invalida o convite e o desafio em aberto e registra `sessions_revoked_all`.
- **Se não houver dois responsáveis disponíveis** (início da operação): o único caminho é o procedimento do operador com `megagrupos_migrator`, por escrito, com dois presentes e registro em `auth_events`; fica documentado como risco aceito pelo proprietário até haver três pessoas com contas privilegiadas.
- **Teste obrigatório** da recuperação (ponta a ponta, em banco descartável e depois em ambiente de ensaio) antes de qualquer liberação.

## 8. Objetos e funções da migration (a criar apenas após a aprovação)
Tabelas do `megagrupos_migrator`, sem nenhum grant para os papéis da aplicação nem do verificador: `users` (nunca apagado), `role_assignments` (esquema só; lógica na S3), `webauthn_credentials`, `webauthn_challenges`, `totp_factors` (segredo cifrado; a chave só no verificador), `recovery_codes`, `invitations`, `login_verifications`, `sessions`, `recovery_requests` (com restrições de dois aprovadores distintos) e `auth_config` (origens e RP ID permitidos por ambiente), mais `auth_events` (só anexação, sem segredos, com triggers contra `UPDATE`, `DELETE` e `TRUNCATE`). Funções `auth_*` conforme 4.3, com `search_path` fixo e `pg_temp` por último. O manifesto e o `db:verify-integrity` passam a incluir tudo, e uma regra nova verifica a existência de uma `login_verifications` para cada sessão.

## 9. Eventos e deteção de uma conclusão de login fraudulenta
- `auth_events` registra (sem segredos): `challenge_issued`, `login_verified`, `login_rejected` (com motivo: desafio, origem, RP ID, assinatura, UV, credencial, usuário, contador), `credential_clone_suspected`, `session_revoked`, `sessions_revoked_all`, `recovery_*`. As rejeições do banco retornam um código em vez de levantar exceção, para que o evento seja confirmado na transação.
- **Tentativa por papel errado** (por exemplo, `app_admin` chamando `auth_verifier_complete_login` ou inserindo em `sessions`): o PostgreSQL recusa com `42501` **antes** da função rodar, então a trilha é o log do servidor (`log_min_messages` em `error`, com `log_line_prefix` incluindo papel e origem). Requisito para S7: alerta sobre qualquer `permission denied` de `app_admin` em objetos `auth_*`.
- **Sessão sem evidência** é impossível pela chave estrangeira (4.5, item 7); o `db:verify-integrity` confere também que cada `login_verifications` tem um desafio consumido e um evento `login_verified` correspondente. Divergência faz o comando falhar.

## 10. Testes (com papéis PostgreSQL reais, em banco descartável)
Mesma base de S1 (logins descartáveis: `app_public`, `app_admin`, `auth_verifier`, papel comum):
1. **Separação:** `app_admin` e `app_public` sem acesso a qualquer tabela de identidade e `42501` em todas as funções `auth_verifier_*`; `auth_verifier` sem acesso a tabelas, a funções de aplicação e a funções de moderação; sem `SET ROLE`/`SET SESSION AUTHORIZATION` em nenhuma direção; `INSERT` direto em `sessions`, `login_verifications` e `auth_events` recusado; adulteração de `auth_config` e dos triggers recusada.
2. **Conclusão de login fraudulenta:** a aplicação tenta criar sessão por `INSERT`, por chamada direta à função do verificador, por `set_config` e por `SET ROLE`; todas recusadas, **nenhuma sessão criada**, e a tentativa aparece no log. Como verificador comprometido (caso pior): evidência com desafio de outra finalidade, expirado, já consumido, origem ou RP ID errados, UV falso, credencial revogada, usuário desativado, contador regressivo, `aal` incoerente com o método: todas retornam rejeição, gravam `login_rejected` e **não criam sessão**.
3. **Desafio e replay:** consumo concorrente do mesmo desafio por duas transações (só uma vence); reuso após falha; reuso de asserção, de passo TOTP, de código de recuperação e de convite; regressão do contador bloqueia a credencial.
4. **Revogação concorrente:** emissão de sessão simultânea à desativação do usuário ou à revogação da credencial (o resultado é sempre "sem sessão válida"); `auth_validate_session` recusa sessão expirada (ociosidade e absoluta), revogada, de usuário desativado, de hash inexistente e token vazio.
5. **Níveis:** TOTP e código de recuperação só produzem `aal1`; as funções privilegiadas de teste recusam `aal1`; reautenticação só por asserção verificada; `reauthenticated_at` não é alterável pela aplicação.
6. **Recuperação:** pedido sem dois aprovadores distintos, com o próprio usuário como aprovador, com o mesmo aprovador duas vezes, antes do atraso e depois de cancelado: todos recusados; a conclusão revoga todas as sessões, credenciais, TOTP e códigos.
7. **Hostilidade:** `search_path` hostil sem efeito; segredos jamais em `auth_events`, mensagens de erro ou logs; manifesto igual ao banco migrado e adulteração detectada.
8. **Unitários puros:** TOTP com os vetores do RFC 6238, assinatura e janela do canal interno, comparação em tempo constante, geração de tokens.
9. **Verificador:** testes com asserções WebAuthn **sintéticas** geradas no teste (chaves efêmeras): origem, RP ID, assinatura inválida, UV, contador, desafio errado. Sem dados reais.

## 11. Divisão e restrições
Um PR de S2 (após a aprovação desta proposta): migration, módulo `src/auth/` e `src/auth-verifier/` (sem rotas do Next.js e sem interface), scripts do operador, testes, manifesto e documentação. Sem login público, sem RBAC (S3), sem autoria (S4), sem Adultos, sem dados reais, sem deploy. As rotas de login e a interface ficam para a S5.

## 12. Pendências do proprietário
1. Identidades dos dois responsáveis da recuperação e da conta de emergência (antes da ativação).
2. Onde roda o verificador (usuário, contêiner ou serviço separado) e o armazenamento dos segredos de cada lado.
3. Escolha final do canal interno: HMAC com nonce ou mTLS.
4. Âncoras externas e backups, já previstos em D5.
