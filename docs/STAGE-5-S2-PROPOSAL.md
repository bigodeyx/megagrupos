# S2 — Usuários, sessões e MFA: proposta técnica

Status: **proposta para aprovação. Nada foi instalado nem implementado.** Escopo: apenas a equipe interna tem conta; nenhum login público, nenhuma rota, nenhuma interface (a interface mínima é S5). S3 (RBAC) e S4 (autoria) não fazem parte.

Verificado em páginas oficiais em 2026-12-19. Itens marcados **[não verificado]** não apareceram nas páginas lidas e devem ser conferidos (`npm view`, changelog) antes da instalação.

## 1. A restrição que decide a escolha

O plano (seção 7.2) exige que a identidade seja provada **dentro do banco**: cada função `SECURITY DEFINER` recebe o token de sessão, calcula o hash e confere `sessions`, `users` e o papel antes de escrever. Consequências:

- As tabelas de identidade (`users`, `sessions`, credenciais) **não** podem ser lidas nem escritas diretamente por `app_public`/`app_admin`. Se a aplicação gravasse `sessions` com `INSERT` próprio, um `app_admin` comprometido fabricaria uma sessão de qualquer usuário e a prova de identidade perderia o sentido.
- Qualquer solução em que o banco não conheça a sessão (JWT assinado fora do banco, provedor externo) obriga o banco a **confiar no `user_id` enviado pela aplicação**, o que o plano proíbe.

## 2. Comparação das opções

| Critério | A. Sessões próprias no PostgreSQL + passkeys (SimpleWebAuthn) + TOTP | B. Biblioteca (Better Auth) | C. Provedor gerenciado (Clerk, WorkOS, Stytch) |
|---|---|---|---|
| Sessão validada dentro do banco (7.2) | **Sim**, por desenho | **Não** sem adaptar: a biblioteca lê e grava suas próprias tabelas com o papel da aplicação. Dar `INSERT/SELECT` em `sessions` à aplicação anula 7.2 | **Não**: o banco só vê um `user_id` informado pela aplicação |
| Passkeys | `@simplewebauthn/server` (MIT; Node 22+; docs v14.2.x) | Plugin `@better-auth/passkey`, que usa o SimpleWebAuthn por baixo | Clerk: só planos pagos (Pro US$ 25/mês). WorkOS: incluído. Stytch: **[não verificado]** |
| TOTP e códigos de recuperação | Código próprio pequeno (RFC 6238 com `node:crypto`) | Plugin `twoFactor` (TOTP, OTP, códigos de uso único, bloqueio por tentativas) | Clerk: só Pro. WorkOS: incluído |
| MFA nos fluxos de passkey | Decidido por nós: passkey com verificação de usuário conta como fator forte | **Atenção:** a doc diz que o 2FA é imposto por padrão só em e-mail, usuário e telefone; passkey não passa pelo 2FA | Depende do provedor |
| Next.js 16 | Independente de framework | **[não verificado]** nas páginas lidas | SDKs próprios **[não verificado]** |
| Dependências novas | 1 (`@simplewebauthn/server`; `/browser` só na S5) | Pacote principal, plugin de passkey e, por baixo, SimpleWebAuthn e Kysely | SDK do fornecedor |
| Licença | MIT | MIT | Serviço comercial |
| Custo | 0 | 0 | Clerk Hobby grátis (sem passkey/MFA); Pro US$ 25/mês. WorkOS grátis até 1 milhão de usuários ativos/mês. Stytch grátis até 10 mil |
| Dados com terceiros / LGPD | Nenhum | Nenhum | Região dos dados **não declarada** nas páginas de preço; exige análise (D7) |
| Acesso de emergência independente | Total | Total | Depende da conta do fornecedor |
| Esforço e risco | Maior (mais código e testes nossos) | Médio, mas com adaptação que quebra 7.2 | Menor, com dependência e perda de 7.2 |

Observações do ecossistema (verificadas): o Lucia foi descontinuado em março de 2025 e recomenda escrever o código de sessão no próprio projeto; o Auth.js agora faz parte do Better Auth; o `@oslojs/otp` e `@oslojs/webauthn` (MIT, sem dependências de terceiros) existem, mas o `node:crypto` dispensa o primeiro e o SimpleWebAuthn é mais usado para o segundo. O guia oficial do Next.js recomenda checar a sessão numa camada de acesso a dados e usar o `proxy.ts` só para verificações otimistas, o que combina com a validação no banco.

## 3. Recomendação

**Opção A**, com **uma única dependência nova: `@simplewebauthn/server`** (MIT, Node 22+, mantida; a versão e a data da última publicação devem ser conferidas com `npm view` antes de instalar). TOTP, tokens e recuperação usam `node:crypto` e `sha256()` nativo do PostgreSQL, sem `pgcrypto` e sem outras bibliotecas. O pacote de navegador só entra na S5, com a interface.

Por que não B: a integração correta com 7.2 exigiria reescrever o adaptador, perdendo o benefício da biblioteca. Por que não C: é incompatível com 7.2, tem custo para passkey/MFA em alguns provedores e a residência dos dados não está clara.

## 4. Desenho

### 4.1 Objetos (migration `0007`, aditiva)
Todas as tabelas pertencem ao `megagrupos_migrator`, sem nenhum grant para `app_public` e `app_admin`.
- `users` (id, e-mail normalizado único, nome, estado `invited|active|disabled`, datas; nunca apagado).
- `role_assignments` (esquema apenas; a lógica de `authorize` é S3).
- `webauthn_credentials` (usuário, id da credencial, chave pública, contador, transportes, rótulo, datas, revogação).
- `webauthn_challenges` (desafio de uso único, finalidade, usuário, expiração curta, consumido em).
- `totp_factors` (segredo **cifrado** com chave de ambiente fora do banco, confirmado em, último passo aceito para impedir reuso).
- `recovery_codes` (hash SHA-256 de códigos com pelo menos 100 bits de entropia, uso único).
- `invitations` (hash do token, usuário, expiração, uso).
- `sessions` (hash SHA-256 do token, usuário, `aal`, criação, último uso, expiração absoluta, `reauthenticated_at`, revogação, motivo).
- `auth_events` (apenas anexação, sem segredos, com triggers `no_update/no_delete/no_truncate` como as demais tabelas de histórico).

### 4.2 Funções (`SECURITY DEFINER`, dono `megagrupos_definer`, `search_path` fixo com `pg_temp` por último)
Prefixo `auth_`, `EXECUTE` apenas para `megagrupos_app_admin`, entradas validadas e saídas mínimas (nunca segredos): iniciar e concluir registro de passkey (a partir de convite), iniciar e concluir login, confirmar TOTP, validar sessão (`auth_validate_session(token)` devolve usuário e `aal`, ou nada), reautenticar, revogar sessão, revogar todas as sessões do usuário, desativar usuário, consumir código de recuperação. Quem não está listado continua sem `EXECUTE`; o manifesto de integridade passa a registrá-las e os testes provam isso.

### 4.3 Passkeys
Registro e login com `generateRegistrationOptions`/`verifyRegistrationResponse` e `generateAuthenticationOptions`/`verifyAuthenticationResponse`. `userVerification: "required"`, `rpID` e `origin` fixos por ambiente (nunca vindos da requisição), desafio de uso único com expiração de poucos minutos guardado no banco, contador de assinatura monotônico (regressão gera evento e bloqueio da credencial), no mínimo duas credenciais por conta ativa. Passkey com verificação do usuário conta como autenticação forte (`aal2`); TOTP é a alternativa e o fator de reautenticação em dispositivo sem passkey.

### 4.4 Sessões e revogação
Token aleatório de 256 bits gerado no servidor, **só o hash** vai ao banco. Cookie `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`. Valores iniciais de D2: ociosidade de 30 min, duração absoluta de 8 h, reautenticação recente de 10 min (a OWASP cita 15 a 30 min de ociosidade para risco baixo e menos para alto valor; o NIST AAL2 limita a 24 h e 1 h de ociosidade, então os valores propostos ficam abaixo dos limites). Rotação do token no login e na mudança de privilégio. Revogação imediata: desativar usuário, trocar papel, suspeita ou pedido; a validação confere revogação e estado do usuário a cada chamada, com bloqueio de linha. Limites de tentativas e respostas uniformes (sem revelar se a conta existe). Nesta etapa só há a biblioteca de servidor e as funções; cookies e CSRF de formulário são ligados na S5.

### 4.5 Recuperação de conta
Dois fatores por conta; 10 códigos de recuperação de uso único mostrados uma vez; papel administrativo de reserva sob controle do proprietário (D4); recuperação de administrador só com validação fora de banda; revogação de todas as sessões e credenciais na recuperação; procedimento escrito e testado antes de qualquer liberação. Primeiro administrador: script local `pnpm auth:bootstrap-admin` (conexão administrativa, fora do repositório) que gera um convite de uso único exibido uma única vez.

### 4.6 Limite honesto e endurecimento opcional
A aplicação verifica a assinatura WebAuthn; o banco não consegue (sem extensão). Logo, uma aplicação **comprometida** poderia chamar a função de conclusão de login sem uma cerimônia real. Mitigações já previstas: desafio de uso único consumido no banco, contador, eventos em `auth_events`, e, na S4, segunda aprovação e cadeia de hash. Endurecimento opcional (decisão do proprietário, a fazer antes da fase de moderação real): um papel verificador separado (`megagrupos_auth_verifier`, processo e credencial distintos) como único com `EXECUTE` nas funções de conclusão de login, de modo que a aplicação principal não consiga criar sessões.

## 5. Testes
Com papéis reais em banco descartável: nenhum grant direto nas tabelas de identidade; funções `auth_*` só para `app_admin`; `app_public` sem acesso; sessão expirada, revogada, de usuário desativado, hash errado e token vazio recusados; desafio reutilizado ou expirado recusado; contador regressivo bloqueia; código de recuperação e TOTP não reutilizáveis; convite de uso único; revogação concorrente; `search_path` hostil sem efeito; segredos jamais em `auth_events` nem em logs; manifesto e `db:verify-integrity` atualizados. Testes unitários puros de TOTP (vetores do RFC 6238) e geração e comparação de tokens em tempo constante.

## 6. Dependências, licenças e custos
- **Instalar (após aprovação):** `@simplewebauthn/server` (MIT). Custo: zero. Versão e dependências transitivas a conferir com `npm view` e relatar no PR.
- **Sem nova dependência:** TOTP, tokens e hash (`node:crypto`, `sha256()` do PostgreSQL), cifra do segredo TOTP (AES-256-GCM, chave de ambiente).
- **Segredos novos de ambiente:** chave de cifra do TOTP e `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN` por ambiente; nada no repositório.
- **Custos:** nenhum serviço pago na recomendação. A opção C custaria de US$ 0 a US$ 25 por mês, sem passkey/MFA na faixa grátis do Clerk.

## 7. Divisão e restrições
PR único de S2 (migration `0007`, módulo `src/auth/` sem rotas, scripts, testes, manifesto, documentação). Não inclui RBAC (S3), autoria (S4), login público, interface, Adultos, dados reais nem deploy.

## 8. Decisões pedidas ao proprietário
1. **D1:** aprovar a opção A e a dependência `@simplewebauthn/server`.
2. **D2:** tempos propostos (30 min / 8 h / 10 min).
3. **D4:** quem é o administrador de reserva e como é a validação fora de banda.
4. Adotar já o papel verificador separado (4.6) ou deixar para antes da moderação real.
