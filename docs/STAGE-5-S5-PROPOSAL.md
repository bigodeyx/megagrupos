# S5 — Área administrativa restrita: proposta técnica (revisão 1)

Status: **proposta para auditoria independente. Nada foi implementado: sem código, migration, dependência, rota, interface, conta, segredo, dado real ou deploy.** Baseada na `main` em `c4dd1fd` (S1 a S4 integradas, migrations `0000` a `0012`, nenhuma aplicada a banco persistente). Adultos (+18) permanece desativado (`ADULT_SECTION_ENABLED=false`, `ADULT_INDEXING_ENABLED=false`) e fora de todo o escopo.

Esta proposta **não autoriza** implementação, merge, deploy, aplicação de migration em banco persistente, criação de operadores, usuários ou credenciais reais, nem novas dependências. Cada fase da seção 12 exige PR próprio, auditoria independente e aprovação do proprietário. Itens marcados **[A VERIFICAR]** não foram confirmados nesta sessão; **[DECISÃO DO PROPRIETÁRIO]** pede decisão (seção 14).

## 1. Ponto de partida verificado no repositório

| Camada | O que existe na `main` | Fonte |
|---|---|---|
| Banco | Papéis `megagrupos_migrator` (dono), `megagrupos_definer` (dono das funções), `megagrupos_app_public` (só visões públicas), `megagrupos_app_admin` (**só `EXECUTE`** de funções; nenhuma tabela), `megagrupos_auth_verifier`, `megagrupos_chain_exporter` | `0006`, `0007`, `0009` |
| Identidade | `users`, `sessions` (só hash do token), passkeys WebAuthn com UV, TOTP, códigos de recuperação, convites, `auth_events` (anexação); verificador **separado** (`src/auth-verifier/`, canal assinado HMAC, `src/auth/verifier-client.ts`) com os endpoints `/login/*`, `/register/*`, `/reauth/*`, `/invitation/redeem`, `/totp/*`, `/recovery-code/*`; sessões `aal2` (passkey) e `aal1` (só para cadastrar passkey); ociosidade 30 min, 8 h absolutas, reautenticação 10 min | `0007`, `src/auth/*`, `docs/STAGE-5-S2-PROPOSAL.md` |
| RBAC | Papéis `moderator_general`, `trust_safety`, `admin`, `auditor` (e `moderator_adult` desabilitado), escopos `general`/`global`, concessão só por operador, `Actor` opaco, `authorize` | `0008`, `src/auth/authorize.ts` |
| Moderação | 13 permissões **habilitadas**: `submission.review/approve`, `community.publish/suspend/restore/archive`, `verification.record`, `report.resolve`, `report.resolve.grave`, `report.dismiss.grave`, `age.confirm`, `legal_hold.release`, `audit.read`; todas validam sessão, papel, escopo, reautenticação e identidade **dentro do banco**; cadeia de auditoria v3 | `0009`–`0012`, `src/services/*` |
| Duas pessoas | Pedido de aprovação (24 h, um aberto por alvo), `age.confirm`, `legal_hold.release` (com revisão jurídica externa e preservação), `report.dismiss.grave` | `0012`, `src/services/two-person-decisions.ts` |
| Interface | **Nenhuma.** `src/app` tem só `layout`, `page` (home informativa), `robots` e `sitemap`. Nenhuma rota, formulário, Server Action ou cookie de sessão | `src/app/*` |

Regras já vigentes que a S5 **herda e não pode enfraquecer**: a identidade é provada no banco (a aplicação só repassa o hash do token); a aplicação principal nunca cria sessão (só o verificador); `app_admin` não lê nenhuma tabela; o texto livre de terceiros é dado, nunca instrução; contatos de denunciantes nunca saem do banco; ações sensíveis exigem reautenticação de 10 min; cadeia v3 e D26–D34 são imutáveis.

## 2. Conflitos e pontos que pedem decisão antes de qualquer código

1. **Escopo × plano de segurança.** `docs/STAGE-5-SECURITY-PLAN.md` (seção 12, item 5) define a S5 como "interface administrativa **mínima**, somente em staging, com dados sintéticos". Este pedido é mais amplo (dashboard, gestão de grupos, canais e categorias). A proposta cobre ambos em **fases** (seção 12): as fases S5.0 a S5.3 equivalem ao mínimo do plano; as demais só começam depois, cada uma com aprovação. **[DECISÃO D35]**
2. **Teste de arquitetura vigente.** Hoje nenhuma rota, Server Action, `proxy`, instrumentação ou `next.config` pode alcançar `src/services`, `src/domain` ou `src/db` (grafo de importações + ESLint). A S5 precisa de uma **exceção estreita e verificável**: somente a superfície administrativa (seção 3) alcança uma lista fixa de módulos de `src/services` e `src/auth`; a superfície pública continua proibida. A mudança do teste faz parte da fase S5.0 e é auditada isoladamente.
3. **Gestão de catálogo sem backend.** Não existe função de banco para listar comunidades para o administrador, editar comunidade, nem criar ou editar categoria (as tabelas são do `migrator`, e `app_admin` não escreve nelas). Isso exige migrations novas e novas permissões (seção 6). Esta proposta **não** as cria; propõe o desenho mínimo e pede aprovação para uma proposta específica, no formato usado nas `0010`–`0012`.
4. **Passkey no navegador.** O verificador valida no servidor, mas a cerimônia WebAuthn roda no navegador (`navigator.credentials`). O repositório não tem dependência de cliente. O plano é um módulo próprio e pequeno, sem dependência nova, usando a API nativa; se a compatibilidade exigida não for atingida, a alternativa é aprovar `@simplewebauthn/browser` (mesmo autor da dependência já aprovada). **[A VERIFICAR] compatibilidade; [DECISÃO D41]**
5. **Sem e-mail.** O repositório não tem envio de e-mail. Convites e tokens continuam entregues fora de banda pelo operador; alertas ficam em `auth_events` e no verificador de integridade. A S5 não adiciona e-mail.

## 3. Arquitetura e isolamento entre painel e site público

### 3.1 Opções avaliadas

| Opção | Descrição | Prós | Contras | Veredito |
|---|---|---|---|---|
| A | Mesmo app Next.js, prefixo `/admin` | Simples; um deploy | Código administrativo no mesmo bundle/processo do site público; um erro de configuração expõe o painel; cookies e cabeçalhos compartilhados; risco de regressão de SEO e desempenho | **Recusada** |
| B | *Multi-zones* do Next.js sob o mesmo domínio (caminho `/admin` roteado para outro app) | Mesmo domínio | O mesmo host compartilha cookies e política de origem; o roteador do CDN passa a decidir o isolamento; complexidade de proxy | Recusada |
| **C** | **Segundo aplicativo Next.js no mesmo repositório, outro processo, outro host** (`admin.<domínio>` em produção; host de teste em staging), sem nenhum caminho público para ele | Binário, bundle, processo, cookie, cabeçalhos e credencial de banco separados; o site público não contém uma linha administrativa; indexação e desempenho públicos intocados; reaproveita `src/auth`, `src/services`, `src/db` | Dois deploys; CI com dois builds | **Recomendada** |
| D | Repositório separado | Isolamento máximo | Duplica ou publica pacotes de `src/auth`/`src/services`; risco de divergência dos contratos de banco | Recusada |

O subdomínio administrativo é do mesmo domínio registrável, mas **cookies são `__Host-` (sem `Domain`)**, portanto nunca chegam ao site público nem a outros subdomínios. Adultos continua apenas em `megagrupos.com/adultos/`; o painel não cria domínio adulto.

### 3.2 Estrutura de código (a criar somente na fase S5.0)

```
admin/                      # segundo app Next.js: app router, next.config próprio, distDir próprio
  app/                      # rotas do painel (seção 7)
  components/               # componentes de interface (seção 8)
  lib/                      # sessão, CSRF, CSP, formulários, tradução de erros
src/                        # inalterado: auth, services, db, domain (compartilhados por import)
```

- `tsconfig`, ESLint e Vitest passam a cobrir `admin/`; o alias de importação reaproveita `@/` para `src/` (sem dependência nova nem pacote de workspace novo; o `pnpm-workspace.yaml` atual não muda).
- Scripts novos, `admin:dev`, `admin:build`, `admin:start`, porta e `distDir` próprios; o E2E sobe os dois apps lado a lado (o `next.config.ts` atual já menciona `distDir`; a adaptação do `scripts/e2e-server.mjs` para dois apps é **[A VERIFICAR]**).
- O build público **não importa** `admin/` e o build do painel **não importa** `src/app/`. Teste de grafo nos dois sentidos.

### 3.3 Camadas e o que cada uma pode importar (teste de arquitetura revisado)

| Camada | Pode importar | Não pode importar |
|---|---|---|
| `src/app` (público) | `src/lib`, UI própria | `src/services`, `src/db`, `src/auth`, `admin/` (como hoje) |
| `admin/app` e Server Actions | **somente** `admin/lib/*` e componentes | `src/db`, `pg`, `src/services` e `src/auth` diretamente |
| `admin/lib/data` (única ponte, arquivos `server-only`) | lista fixa de `src/services/*` e `src/auth/{session,authorize,verifier-client,channel,tokens,permissions}.ts` | `src/auth/{operator,role-operator,legal-operator}.ts` (**operador**), `scripts/`, `drizzle/`, qualquer conexão como `migrator` |
| `src/services` | só o que já pode (domínio puro, tipos de `pg`) | `admin/` |

O teste valida por **grafo de importações** (direto e transitivo, com projetos sintéticos que provam o detector, como hoje) e por **ESLint** (`no-restricted-imports`). A lista de importadores de `authorize` e dos serviços passa a ser **apenas** `admin/lib/data`. As rotas nunca recebem um `pg.Pool`; recebem funções tipadas.

### 3.4 Processos, rede e credenciais

- **Aplicação administrativa:** conecta como `megagrupos_app_admin` (credencial própria, variável própria, `max` pequeno, `statement_timeout`), fala com o verificador pelo canal assinado existente (soquete Unix, pipe ou loopback) e **não** tem: credencial do verificador, `AUTH_TOTP_KEY`, credencial do `migrator`, nem `megagrupos_app_public`.
- **Aplicação pública:** continua com `megagrupos_app_public`; não recebe nenhuma variável do painel.
- **Verificador:** inalterado (processo e usuário de sistema separados; requisito de implantação da S2, seção 4.1).
- **Rede:** o painel só aceita conexões da rede de administração (lista de origens permitidas, VPN ou proxy autenticante do provedor) **[DECISÃO D36]**; defesa em profundidade, **não** substitui a autenticação. Em staging, atrás de autenticação do provedor e sem indexação.
- **Interruptor:** `ADMIN_AREA_ENABLED` (padrão `false`; só o valor exato `true` liga). Desligado, **todas** as rotas respondem 404 sem consultar o banco. Nunca é derivado de `NODE_ENV`. Ligar em produção exige o registro formal de liberação (fase 3 da seção 9 do plano de segurança).

### 3.5 Indexação e site público

Ver seção 10. Em resumo: o painel **sempre** envia `X-Robots-Tag: noindex, nofollow, noarchive`, `robots.txt` com `Disallow: /`, nenhuma `sitemap`, nenhuma meta de abertura social, e **ignora** `SITE_INDEXING_ENABLED`; um teste prova que ligar a indexação do site público não muda o painel.

## 4. Autenticação, sessões, MFA e RBAC

### 4.1 Princípio

O painel é um **cliente fino** da S2/S3/S4: nenhuma lógica de identidade nova. A aplicação nunca fabrica sessão, nunca guarda papel em cookie e nunca decide autorização: toda decisão é do banco (as 13 permissões já a validam). A interface apenas **mostra ou esconde** o que o banco permitiria, e o banco recusa o resto.

### 4.2 Fluxos e telas

| Fluxo | Telas | Backend existente | Observações |
|---|---|---|---|
| Convite e primeiro acesso | `/convite`, `/cadastrar-passkey`, `/ativar-totp` | `/invitation/redeem`, `/register/begin|finish`, `/totp/begin|confirm` | Sessão `aal1` só nessas telas; conta ativa só depois de passkey, segunda passkey e TOTP (S2, seção 5) |
| Login diário | `/entrar` | `/login/begin|finish` | Só passkey com UV (`aal2`); mensagem de erro genérica; sem enumeração de contas |
| Reautenticação sensível | modal/página `/reautenticar?voltar=` | `/reauth/begin|finish` | Exigida por ações sensíveis (10 min); o destino de retorno é validado contra uma lista de rotas internas (sem *open redirect*) |
| Perda do dispositivo | `/recuperar` | `/totp/login`, `/recovery-code/login` | Resulta em `aal1` (só cadastrar passkey); nunca privilégio |
| Encerrar sessão | botão "Sair" | `auth_revoke_session` | Apaga o cookie e revoga no banco |
| Minha conta | `/conta` | **lacuna** (seção 6, `admin_my_security`) | Lista passkeys, TOTP e quantidade de códigos de recuperação restantes; sem segredos |

Recuperação de administrador e emissão de convites **continuam sendo procedimentos do operador** (S2, seção 7); o painel não os expõe nesta etapa.

### 4.3 Cookie e sessão

- Um único cookie `__Host-mg_admin`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`, sem `Domain`, sem `Expires` longo (a duração absoluta de 8 h vale no banco; o cookie é de sessão do navegador). O valor é o token de 256 bits emitido pelo verificador; o banco só tem o hash.
- Em desenvolvimento local sem HTTPS o prefixo `__Host-` não vale; o ambiente local usa um nome sem prefixo **somente** quando o host é `localhost` (teste cobre; produção e staging com HTTPS recusam o modo local).
- Ociosidade 30 min e duração 8 h seguem o banco (`auth_validate_session`); a interface mostra o tempo restante e avisa 2 min antes. Nada é renovado no cliente.
- **Validação a cada requisição, no servidor, perto do dado.** Modelo *Data Access Layer* (recomendado pela documentação do Next.js 16 incluída em `node_modules/next/dist/docs/app/guides/authentication.md`): toda página, layout de dados, Server Action e rota passa por `requireSession()`/`requirePermission()` em `admin/lib/data`. O `proxy` do Next.js faz apenas uma verificação **otimista** (cookie presente e formato válido) para redirecionar cedo e nunca é a única defesa; um teste enumera todas as rotas do sistema de arquivos e falha se alguma não chamar o DAL.
- `aal1` é aceito somente nas rotas de cadastro; qualquer outra rota recusa.

### 4.4 CSRF e origem

- Mutações **só** por Server Action (POST). Nenhum GET altera estado. O Next.js compara `Origin` com `Host`/`X-Forwarded-Host`; a configuração `experimental.serverActions.allowedOrigins` fica com **o único host do painel** **[A VERIFICAR a configuração do proxy reverso]**.
- Reforço explícito, sem dependência: cada Server Action verifica `Origin` e `Sec-Fetch-Site` (same-origin) e um **token anti-CSRF por sessão** derivado de HMAC do hash da sessão com um segredo do painel (`ADMIN_CSRF_SECRET`, variável nova, só do painel), enviado em campo oculto e conferido em tempo constante. `SameSite=Strict` é a terceira camada.
- Nenhuma rota de API pública; handlers de rota só existem para saúde (`/saude`, sem dados) e o verificador de passkey (proxy para o canal, ver 4.5).

### 4.5 Ponte com o verificador

Um conjunto pequeno de Server Actions repassa ao verificador **apenas** o que o contrato S2 aceita (resposta WebAuthn bruta, identificador de desafio, convite, código). O painel **nunca** envia `user_id`, papel, `aal`, `origin` ou `rpID`. O token devolvido vai direto para o cookie e não é registrado em log. Erros do verificador são traduzidos para mensagens fixas em pt-BR.

### 4.6 Limites de uso

Limites por origem e por conta nos endpoints de login, convite e recuperação ficam **no verificador** (que já recebe a dica de IP); o painel só repassa a dica a partir de `X-Forwarded-For` **confiável** (lista de proxies configurada) e nunca a grava. Detalhe dos limites e do bloqueio progressivo: **[A VERIFICAR a implementação atual do verificador]**; se faltar, é critério da fase S5.1.

### 4.7 RBAC na interface

| Papel | Escopo | O que a interface mostra |
|---|---|---|
| `moderator_general` | general | fila e decisão de submissões, denúncias gerais, verificação, publicar/suspender/restaurar/arquivar, abrir/completar `age.confirm` |
| `trust_safety` | general | tudo acima mais denúncias graves, `report.dismiss.grave`, `legal_hold.release` (somente pedido; o registro de revisão jurídica segue do operador) |
| `admin` | global | painel de saúde e `audit.read`; **nenhuma** ação de moderação (herda a matriz da S3) |
| `auditor` | global | somente `audit.read` |

- O menu é montado a partir de uma função de leitura de **minhas permissões** (lacuna, seção 6) e **nunca** de um papel em cookie. A interface esconde o que não se aplica; o banco continua recusando (`42501`), e o painel exibe "não encontrado" (mesmo texto de recurso inexistente) para não vazar existência.
- Adulto: nenhuma tela, filtro, rota ou ação aceita escopo `adult`; comunidades adultas aparecem como "não encontrada", como no banco (D9).

## 5. O que já é suportado pelo backend e o que não é

| Funcionalidade do painel | Suporte hoje | Onde | Lacuna / aprovação adicional |
|---|---|---|---|
| Login, passkey, TOTP, reautenticação, logout, convite | **Sim** | verificador S2 + `src/auth/session.ts` | Apenas interface e ponte (S5.1) |
| Fila de submissões, detalhe, aprovar, rejeitar | **Sim** | `listSubmissionsForReview`, `getSubmissionForReview`, `approveSubmissionAs`, `rejectSubmissionAs` | Nenhuma |
| Fila de denúncias gerais, detalhe, resolver | **Sim** | `listReportsForReview`, `getReportForReview`, `resolveReportAs` | Nenhuma |
| Denúncias graves: fila, detalhe, resolver (uma pessoa) | **Sim** | `listGraveReportsForReview`, `getGraveReportForReview`, `resolveGraveReportAs` | Nenhuma |
| Dispensa de `minors`/`non_consensual_intimate` por duas pessoas | **Sim** | `openApprovalAs` + `dismissGraveReportAs` | Nenhuma |
| `legal_hold.release` (pedido e conclusão) | **Sim** | `openApprovalAs`, `releaseLegalHoldAs` | O registro de revisão jurídica e de ordem de preservação **permanece operador** (D34); a tela só recebe a referência `LR-…` |
| `age.confirm` (duas pessoas) | **Sim** | `openApprovalAs`, `confirmAgeRatingAs` | Nenhuma |
| Lista e detalhe dos pedidos de aprovação, cancelar | **Sim** | `listApprovalsAs`, `getApprovalAs`, `cancelApprovalAs` | Nenhuma |
| Publicar, suspender, restaurar, arquivar comunidade | **Sim** | `publishCommunityAs`, `suspendCommunityAs`, `restoreCommunityAs`, `archiveCommunityAs` | Falta **achar** a comunidade: ver próximo item |
| Registrar verificação manual | **Sim** | `recordVerificationAs` | Idem |
| Histórico de moderação e auditoria | **Sim** | `readAuditEvents` (`audit.read`, inclui segundo ator) | `readAuditEvents` aceita hoje só `afterId` e `limit` (paginação por cursor); **filtros por alvo, ação, pessoa e período não existem** e entram na migration `0013` de leitura |
| **Quem sou eu / minhas permissões** | **Não** | — | Migration de leitura (0013), sem nova permissão |
| **Dashboard (contagens por fila e por estado)** | **Não** | — | Migration de leitura (0013): só contagens, sem texto livre |
| **Listar/buscar/ver comunidades (visão administrativa)** | **Não** | só a visão pública existe | Migration de leitura (0013) e **permissão nova de leitura** (`catalog.read`, **[D37]**) |
| **Minha conta (passkeys, TOTP, códigos restantes)** | **Não** | — | Migration de leitura (0013) |
| **Editar comunidade** (título, descrição, idioma, categorias, `slug`, política de indexação) | **Não** | — | **Proposta própria** (0014): permissão `community.edit`; `slug` e `index_policy` com duas pessoas; redirecionamentos; sem escopo adulto |
| **Criar/editar categoria** | **Não** | tabelas do `migrator` | **Proposta própria** (0014): permissão `category.manage`; só escopo `general`; `index_policy` com duas pessoas |
| **Gestão de usuários, convites e papéis pelo painel** | **Não** | só operador | **Fora da S5.** Exigiria permissões novas (`role.grant`, `user.invite`) e duas pessoas; D35 |
| Verificação de cadeia e âncoras | Só operador | `db:verify-*` | Painel mostra só o **estado** (leitura, 0013) se aprovado; verificar continua no operador |

### 5.1 Migration `0013` proposta (somente leitura, aditiva)

Funções `SECURITY DEFINER` (dono `megagrupos_definer`, `EXECUTE` só para `megagrupos_app_admin`, primeiro parâmetro o hash do token, mesma disciplina das `0010`–`0012`), **sem alterar nenhuma função existente** (D32 estendida) e **sem nova escrita**:

- `admin_whoami(token)`: nome de exibição, papéis e escopos vigentes, **lista de permissões habilitadas que o usuário possui**, `aal`, idade da reautenticação, vencimento da sessão. Não devolve e-mail.
- `admin_dashboard_counts(token)`: contagens e idade do item mais antigo, **apenas** das filas que o usuário pode ler (submissões pendentes, denúncias gerais abertas, graves abertas, pedidos de aprovação que ele pode completar, comunidades por estado). Nunca devolve texto.
- `admin_list_communities(token, filtros, cursor)` e `admin_get_community(token, id)`: estado, tipo, título, `slug`, categorias, verificação, marca de classificação etária, pedido de aprovação aberto. Sem contatos, sem `reporter_contact`, sem escopo adulto.
- `admin_my_security(token)`: contagem e rótulos de passkeys, TOTP ativo, códigos de recuperação restantes, datas de último uso. Sem segredos.
- (opcional **[D38]**) `admin_integrity_status(token)`: cabeça da cadeia, última âncora, resultado do último `db:verify-integrity` registrado; somente `admin` e `auditor`.

Cada função repete as defesas da S4 (ordem de locks, `statement_timeout`, `search_path` fixo, recusa de escopo adulto, resposta idêntica para inexistente e não autorizado). Testes com papéis reais e **sem GRANT de fixture**, incluindo `has_function_privilege` por papel, falsificação de ator e entradas hostis. A migration segue o fluxo das anteriores: proposta curta, PR, auditoria, nunca aplicada a banco persistente.

Leituras sensíveis (denúncias graves, detalhe com texto de terceiros) **geram registro de acesso** em `auth_events` (apenas ids e tipo) **[D39]**, para a trilha de quem viu o quê; a proposta pede decisão porque aumenta o volume de eventos.

## 6. Telas e navegação

Idioma pt-BR, nomes de código em inglês. Navegação lateral (recolhida em telas estreitas) com o que o usuário pode usar:

1. **Início** (dashboard): contagens e idade da fila mais antiga por permissão; lista curta "precisa da sua atenção" (pedidos de aprovação que **outra** pessoa abriu e que ele pode completar; itens vencendo); estado da sessão (tempo restante e janela de reautenticação).
2. **Submissões**: tabela paginada por cursor (tipo, título, idioma, classificação proposta, idade); detalhe com campos de texto simples; ações **Aprovar** (escolha das categorias, `slug` candidato) e **Rejeitar** (desfecho e motivo controlado); nenhuma ação sem confirmação.
3. **Denúncias gerais**: fila sem texto livre; detalhe com `details` truncado em 300 caracteres e exibido como texto simples; **Resolver**.
4. **Denúncias graves** (`trust_safety`): fila e detalhe com o aviso permanente "dado sensível: não copie nem repasse"; **Resolver** (uma pessoa) ou **Pedir dispensa** (duas pessoas) conforme o motivo (a interface explica por que, mas quem decide é o banco); **Pedir liberação de retenção** com campo de referência `LR-…`.
5. **Aprovações** (duas pessoas): lista de pedidos abertos, o que cada um decidirá, quem abriu, prazo (24 h) e estado efetivo (aberto, expirado, invalidado); **Completar** só aparece para quem **não** abriu; **Cancelar** só para quem abriu; confirmação explícita com o texto "esta decisão será gravada com o seu nome e o de [pessoa]".
6. **Comunidades**: busca e filtros (estado, tipo, idioma, verificação, categoria), detalhe e ações de estado (**Publicar**, **Suspender**, **Restaurar**, **Arquivar**, **Registrar verificação**), pedido de `age.confirm`. A edição de campos só chega na fase S5.7 (seção 12).
7. **Histórico e auditoria**: linha do tempo de eventos com filtros (alvo, ação, pessoa por pseudônimo, período), segundo ator quando houver, estado da cadeia (se aprovada a função opcional); somente `audit.read`. Sem exportação de dados pessoais.
8. **Conta**: passkeys, TOTP, códigos restantes, sessão atual, **Sair**.

Cada tela é Server Component por padrão; JavaScript no cliente só para a cerimônia WebAuthn, o contador de sessão e foco/atalhos de acessibilidade.

## 7. Design: moderno, minimalista, responsivo e escalável

- **Sem dependência nova.** Tailwind 4 já presente; componentes próprios em `admin/components` (botão, campo, tabela, cartão, aviso, diálogo, paginação por cursor, selo de estado). Sem biblioteca de componentes, de gráficos ou de ícones (ícones em SVG embutido, gráficos só como barras CSS).
- **Tokens** (cores semânticas, espaçamento, raio, tipografia) definidos como variáveis CSS; tema claro/escuro por `prefers-color-scheme`, sem alternância persistida no cliente. Fonte do sistema (sem carregamento externo).
- **Layout:** coluna de conteúdo legível, tabelas com cabeçalho fixo e rolagem horizontal contida; em telas estreitas a navegação vira um painel recolhível e as tabelas viram cartões empilhados. Alvos de toque ≥ 44 px.
- **Acessibilidade (WCAG 2.2 AA):** contraste mínimo 4,5:1 (testado), foco visível, ordem de tabulação, rótulos e `aria-live` para resultados, mensagens de erro associadas aos campos, `lang="pt-BR"`, sem armadilha de foco, navegação completa por teclado, `prefers-reduced-motion`. Testes automatizados de acessibilidade no E2E (sem dependência nova: verificações próprias de rótulos, papéis e contraste calculado) mais roteiro manual no PR.
- **Texto de terceiros:** sempre texto simples, `white-space: pre-wrap`, sem HTML, sem autolink, sem pré-visualização, sem imagem remota; caracteres de controle e bidirecionais já removidos pelo banco e conferidos de novo na saída.
- **Estados:** carregamento (esqueleto simples), vazio, erro tipado, "ocupado, tente novamente" para `55P03`, "sessão expirada" e "reautenticação necessária" com retorno ao ponto de origem.
- **Escalabilidade:** paginação por cursor em toda lista; nenhuma consulta sem limite; tabelas sem contagem total exata (apenas "há mais"); componentes sem estado global; módulos por área (`admin/app/<área>`), um conjunto de componentes e uma única ponte de dados.

## 8. Segurança das rotas e das operações

### 8.1 Cabeçalhos e política de conteúdo (todas as respostas do painel)

`Content-Security-Policy` estrita com **nonce por requisição** gerado no `proxy` (padrão da documentação do Next.js em `content-security-policy.md`): `default-src 'none'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'nonce-…'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`. Mais `Strict-Transport-Security` (preload só por decisão), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` fechada (menos `publickey-credentials-get`/`create` para a própria origem), `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` em tudo (nada privado em cache nem em CDN). **[A VERIFICAR]** as chaves exatas aceitas pelo Next.js 16.5 para cabeçalhos por requisição e o impacto do nonce em páginas dinâmicas.

### 8.2 Regras de rota e de operação

1. Toda rota do painel é dinâmica e passa pelo DAL; nenhuma é estática com dado privado.
2. Mutação somente por Server Action; entrada validada no servidor (tamanho, formato, listas fechadas) **antes** de chamar o serviço; os serviços e o banco validam de novo.
3. Respostas de erro com texto fixo, sem pilha, sem SQL, sem identificadores internos; códigos `MG0xx` traduzidos; `404` para recurso inexistente **ou** não autorizado.
4. Parâmetros de URL só para filtro, cursor e identificador numérico; nada sensível em URL ou *query string*; destino de retorno em lista fechada.
5. Ação sensível: reautenticação ≤ 10 min conferida **no banco**; a interface apenas conduz o usuário à tela de reautenticação e repete a ação.
6. Duplo clique e reenvio: botões desabilitam durante o envio e as operações já são idempotentes por estado no banco (um pedido concluído não conclui de novo).
7. **Sem upload, sem busca de URL, sem renderização de HTML de terceiros, sem *webhooks* e sem chamada de saída** (não há risco de SSRF por construção; nenhuma verificação de link é disparada pelo painel).
8. **Logs** estruturados sem segredos, tokens, contatos nem texto de terceiros; só identificadores e códigos.
9. **Segredos:** variáveis do painel separadas das do verificador e da aplicação pública; nenhum valor no bundle do cliente (teste procura nomes de variáveis e valores sintéticos no build); arquivos `.env*` continuam ignorados.
10. Reaproveitamento de mecanismos: **nenhuma** regra de autorização, autoria, duas pessoas, retenção ou auditoria é reimplementada na aplicação; o painel só chama os serviços da S4.

### 8.3 Ameaças específicas do painel e mitigação

| Ameaça | Mitigação |
|---|---|
| Roubo de cookie | `HttpOnly`, `Secure`, `__Host-`, `SameSite=Strict`, sessão curta, revogação, reautenticação em ação sensível, `aal2` só por passkey |
| CSRF / Server Action forjada | Seção 4.4 (POST, Origin, token por sessão, SameSite) |
| XSS por texto de terceiros | Texto simples, CSP com nonce, sem HTML; teste com *canários* e carga hostil |
| Clickjacking | `frame-ancestors 'none'`, `X-Frame-Options: DENY` |
| Escalada por interface | O banco decide; UI não é fonte de verdade; testes de ação direta sem a tela |
| Enumeração de contas ou recursos | Mensagens e `404` idênticos; tempo de resposta comparável nos fluxos de login |
| Painel exposto por engano | `ADMIN_AREA_ENABLED=false` padrão, host e rede de administração, teste de 404 geral, noindex incondicional |
| Aplicação administrativa comprometida | Só `EXECUTE` das funções; nenhuma credencial do verificador nem do operador; não cria sessão; limite honesto: vê tokens de logins legítimos (S2, 4.4) |
| Vazamento de dado sensível de denúncia grave | Funções já limitam colunas; painel não exibe contato; aviso permanente; registro de acesso (D39) |
| Regressão do site público | Seção 9 |

## 9. Impacto zero na indexação e no desempenho do site público

1. **Processo, bundle e host separados** (3.1): o JavaScript, o CSS e as rotas do painel não existem no build público.
2. `next.config.ts`, cabeçalhos, `robots.ts`, `sitemap.ts` e `src/lib/site.ts` do site público **não mudam** na S5 (exceto, se necessário, o teste de arquitetura). Teste: *snapshot* dos cabeçalhos, de `robots.txt` e de `sitemap.xml` antes e depois.
3. **Orçamento de build:** comparação do manifesto de *chunks* públicos (nomes e tamanhos) antes e depois de cada PR da S5; mudança nos arquivos do site público falha o CI.
4. O banco do site público não é tocado: o painel usa papel, pool e limites próprios (`max` baixo, `statement_timeout`, `lock_timeout` das funções); nenhuma função nova toma lock em tabelas lidas pelas visões públicas além do que a S4 já faz.
5. Nenhum *script* de terceiros, *tag* ou análise no painel; nenhum compartilhamento de cache com o site.
6. Os 10 testes E2E existentes do site público seguem na validação completa; o E2E do painel roda em suíte separada (cookie e porta próprios).
7. O painel nunca entra em `sitemap`, nunca emite `canonical` e responde `noindex` mesmo com `SITE_INDEXING_ENABLED=true` (teste).

## 10. Fluxos de aprovação por duas pessoas na interface

Reutiliza integralmente o mecanismo da `0012`; a interface é só a apresentação:

- **Abrir:** a pessoa A escolhe a decisão (por exemplo "Confirmar classificação etária" de uma comunidade); o painel chama `openApprovalAs`; o pedido fica `open` por 24 h e **nada é decidido**.
- **Completar:** a pessoa B (outra, com a permissão e reautenticada) vê o pedido em **Aprovações**, revisa o alvo e o texto da decisão, e confirma; o painel chama `confirmAgeRatingAs`, `releaseLegalHoldAs` ou `dismissGraveReportAs`. A recusa por mesma pessoa (`MG021`), expiração, invalidação ou mudança de estado (`MG023`) aparece com mensagem própria e nada é gravado.
- **Cancelar:** só quem abriu.
- A tela **nunca** deduz "duas pessoas" por conta própria: o texto vem da definição de cada permissão e a decisão é do banco. O painel não oferece "aprovar em nome de".
- Teste de ponta a ponta com **dois contextos de navegador** (duas pessoas sintéticas) cobrindo os três tipos, a recusa da mesma pessoa e a expiração.

## 11. Histórico de moderação e auditoria

- **Leitura:** `readAuditEvents` (já filtra por permissão `audit.read`), mostrando ação, alvo, ator por pseudônimo, segundo ator, papel, permissão, motivo controlado e instante; nunca texto livre nem contato. Paginação por cursor (existente); filtros por alvo, ação, pessoa e período dependem da `0013`.
- **Histórico por item:** a ficha de uma comunidade, submissão ou denúncia mostra a sua linha do tempo (via a mesma função, filtrada por alvo, para quem tem `audit.read`; para os demais, só o estado atual).
- **Integridade:** a verificação da cadeia e as âncoras continuam sendo do operador (`db:verify-integrity`, `db:verify-anchors`); o painel exibe apenas o estado se a função opcional for aprovada (D38). Nenhuma ação do painel altera o histórico (a cadeia é anexação; D26 a D34 e a cadeia v3 inalteradas).
- **Auditoria do próprio painel:** login, reautenticação, falhas e revogações já ficam em `auth_events`; leituras sensíveis, se aprovado D39.

## 12. Plano de implementação em fases (cada fase = PR próprio + auditoria independente)

| Fase | Entrega | Backend | Migration | Equivale ao plano de segurança |
|---|---|---|---|---|
| **S5.0** Fundação e isolamento | Segundo app Next.js (vazio), `ADMIN_AREA_ENABLED`, cabeçalhos/CSP/noindex, `proxy` otimista, DAL com `requireSession` (sem rotas ativas), teste de arquitetura revisado (3.3), CI com dois builds, *snapshots* do site público | nenhum | nenhuma | parte do item 5 |
| **S5.1** Autenticação | `/entrar`, convite, cadastro de passkey, TOTP, reautenticação, logout, `/conta` mínima, cookie, CSRF, limites | verificador S2 existente | nenhuma | item 5 (mínimo) |
| **S5.2** Casca e leitura | Navegação por permissão, dashboard, listas somente leitura, histórico (`audit.read`) | funções novas de leitura | **0013** (leitura) | item 5 |
| **S5.3** Decisões já suportadas | Submissões, denúncias gerais, verificação manual, publicar/suspender/restaurar/arquivar | `0010`, `0011` | nenhuma | item 5 |
| **S5.4** Duas pessoas | Aprovações, `age.confirm` | `0012` | nenhuma | — |
| **S5.5** Denúncias graves e retenção | Fila e detalhe graves, resolver, dispensa em duas pessoas, pedido de liberação | `0012` | nenhuma | — |
| **S5.6** Endurecimento | Testes de segurança completos (seção 13), acessibilidade, carga sintética, roteiro de ativação | — | nenhuma | critérios de aceite |
| **S5.7** Gestão de catálogo | Editar comunidades e categorias | **novo** | **0014** (proposta própria, após aprovação) | fora do mínimo |

Ordem obrigatória: S5.0 → S5.1 → S5.2 → S5.3 → S5.4 → S5.5 → S5.6; S5.7 só depois da proposta específica aprovada. Nenhuma fase liga `ADMIN_AREA_ENABLED` em produção. As fases S5.1 a S5.6 rodam **somente em banco descartável e em staging com dados sintéticos**; a moderação real (fase 3 da seção 9 do plano) continua dependendo das condições de ativação já registradas (custodiante legal, procedimentos, duas pessoas reais em `trust_safety`, política de expurgo, âncora imediata depois de `age.confirm` e `legal_hold.release`).

Cada PR traz: arquivos alterados, comandos de validação, resultados reais, riscos e o checklist de impacto zero no público. Cada fase tem plano de reversão (desligar `ADMIN_AREA_ENABLED`, retirar `EXECUTE` das funções novas, nada é destrutivo).

## 13. Critérios de aceitação e testes de segurança

### 13.1 Critérios globais

- `pnpm validate` completo verde (lint, tipos, formato, unitários, build dos dois apps, E2E público e do painel, integração).
- Nenhum arquivo do site público alterado em comportamento (seção 9); `robots`, `sitemap` e cabeçalhos públicos idênticos.
- Nenhuma dependência nova (exceção só por D41, com aprovação).
- Nenhuma credencial, operador ou usuário real; dados 100% sintéticos; Adultos (+18) desativado; nenhum caminho com escopo `adult`.
- Cada função nova do banco com testes de privilégio por papel real, sem GRANT de fixture, e entrada no manifesto de integridade.

### 13.2 Testes de segurança (S5.1 a S5.6)

| Área | Casos |
|---|---|
| Acesso sem sessão | Para **cada** rota do sistema de arquivos (enumeradas por teste): sem cookie, cookie malformado, token desconhecido, sessão expirada, ociosa, revogada, usuário desativado ⇒ redireciona ao login ou 404, nunca dado |
| `aal1` | Sessão limitada acessa só o cadastro; todas as demais rotas e ações recusam |
| RBAC | Para cada papel × cada tela e **cada Server Action chamada diretamente (sem a tela)**: permitido só o que a matriz da S3 permite; `admin` e `auditor` sem nenhuma ação de moderação; troca de papel durante a sessão tem efeito imediato |
| Reautenticação | Ação sensível aos 599 s passa e aos 601 s é recusada; a janela que fecha durante o envio recusa; o retorno pós-reautenticação não permite *open redirect* |
| CSRF | POST de outra origem, sem `Origin`, com `Origin` errado, sem token, token de outra sessão, GET que tenta mutar: tudo recusado e nada gravado |
| Sessão e cookie | Flags do cookie, prefixo `__Host-`, ausência em respostas públicas, fixação (token antigo após login), logout revoga no banco, cookie não aparece em log |
| Duas pessoas | Dois contextos de navegador: abrir, completar por outra pessoa, mesma pessoa recusada (`MG021`), expiração, cancelamento, concorrência de duas conclusões, `legal_hold.release` com ordem de preservação (`MG029`) |
| XSS e conteúdo | Canários (`<script>`, `javascript:`, caracteres bidirecionais, 10 mil caracteres) em submissão, denúncia e comunidade; nada é interpretado; CSP sem violações; sem autolink |
| Cabeçalhos | CSP com nonce distinto por requisição, `frame-ancestors`, `no-store`, `noindex` incondicional, todos presentes em **toda** resposta (inclusive 404, 500, redirecionamentos e `/saude`) |
| Enumeração e tempo | Login e recuperação com conta existente e inexistente: mesma resposta e tempos comparáveis; recurso inexistente × não autorizado: mesmo `404` |
| Limites | Excesso de tentativas de login, convite e recuperação ⇒ bloqueio progressivo no verificador; mensagem genérica |
| Erros | Falha de banco, `55P03`, `MG0xx` ⇒ mensagem fixa em pt-BR sem vazamento; teste de que nenhum erro traz SQL, pilha ou identificador interno |
| Segredos e bundle | Procura de nomes de variáveis e de valores sintéticos no *build* do cliente; nenhum módulo `server-only` em *chunk* de cliente |
| Isolamento | `ADMIN_AREA_ENABLED` ausente ou diferente de `true` ⇒ 404 em tudo e **zero** consultas ao banco; painel sem credencial do verificador ou do operador; papéis do banco do painel (`has_function_privilege`) |
| Site público | *Snapshots* de cabeçalhos, `robots`, `sitemap` e *chunks*; `SITE_INDEXING_ENABLED=true` não altera o painel; 10 E2E existentes verdes |
| Auditoria | Cada decisão gera exatamente um evento verificável (`verifyChain` limpo após a bateria); leitura sensível registra acesso (se D39) |
| Acessibilidade | Rótulos, foco, contraste, navegação por teclado e leitor de tela (roteiro manual) nas telas principais |
| Concorrência de interface | Duplo envio e reenvio após `back` não duplicam decisões (idempotência do banco) |

### 13.3 Critérios de aceitação por fase

Cada fase só é aprovada com: PR documentado, testes da seção 13.2 aplicáveis à fase **verdes e listados**, resultados de CI, ausência de alteração no site público (seção 9), revisão de acessibilidade das telas novas e lista de limites conhecidos.

## 14. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Cerimônia WebAuthn no navegador sem dependência | Incompatibilidade ou bug | Módulo mínimo, testes em navegadores do Playwright, plano B com `@simplewebauthn/browser` (D41) |
| Exceção ao teste de arquitetura | Painel alcançando mais do que deve | Lista fixa, grafo + ESLint, mudança auditada isoladamente (S5.0) |
| Dois builds no CI | Tempo de pipeline | Jobs paralelos e cache; *snapshots* leves |
| Nonce de CSP em páginas dinâmicas | Páginas lentas ou quebradas | Todas as rotas já são dinâmicas; medir; **[A VERIFICAR]** |
| Ampliação de escopo (catálogo, usuários) | Atraso e superfície maior | Fases; S5.7 só com proposta própria; gestão de usuários fora |
| Funções de leitura expondo mais do que devem | Vazamento | Contagens e colunas mínimas, testes de privilégio e de canário, auditoria como nas `0010`–`0012` |
| Falta de e-mail e de limites no verificador | Operação manual, abuso | Operador entrega tokens; limites como critério de S5.1 |
| Superusuário do PostgreSQL continua isento dos gatilhos | Adulteração fora da aplicação | Limite conhecido (S4); cadeia, âncoras e verificador de integridade |
| Painel mal publicado | Exposição | Interruptor, host e rede, noindex incondicional, teste de 404, checklist de ativação |

## 15. Decisões que dependem do proprietário

- **D35.** Escopo e ordem das fases (mínimo S5.0–S5.3 do plano de segurança, ou S5.0–S5.6 completas) e se gestão de usuários, convites e papéis pelo painel fica fora (recomendado).
- **D36.** Hospedagem do painel (host administrativo separado, rede de administração/VPN ou proxy autenticante) e ambiente de *staging*.
- **D37.** Nova permissão de leitura do catálogo administrativo (`catalog.read`) e quais papéis a recebem (recomendado: `moderator_general`, `trust_safety`, `admin`, `auditor`, escopo `general`/`global`).
- **D38.** Função opcional de estado da integridade (cadeia e âncoras) exibida a `admin` e `auditor`.
- **D39.** Registro de acesso em `auth_events` para leituras sensíveis (denúncias graves e detalhes de texto de terceiros).
- **D40.** Proposta específica da `0014` (edição de comunidades e categorias, `slug` e política de indexação com duas pessoas, redirecionamentos) e seu momento.
- **D41.** Cerimônia WebAuthn: módulo próprio sem dependência (recomendado) ou aprovação de `@simplewebauthn/browser`.
- **D42.** Política de CSP e cabeçalhos (a lista da seção 8.1), inclusive HSTS com ou sem *preload*.
- **D43.** Convenção de nomes dos hosts (`admin.<domínio>` em produção) e de variáveis (`ADMIN_AREA_ENABLED`, `ADMIN_CSRF_SECRET`, credencial do papel `app_admin`).

## 16. Escopo preservado

Esta proposta é **somente documental**. Nenhum código, migration, dependência, rota, formulário, interface, conta, segredo, dado real ou deploy foi criado ou alterado; nenhuma migration foi aplicada a banco persistente; nenhum operador ou credencial real foi criado; D26–D34 e a cadeia v3 permanecem; o site público, `robots`, `sitemap` e a indexação não foram tocados; Adultos (+18) permanece desativado e exclusivamente em `megagrupos.com/adultos/`. A S5 só começa a ser implementada após a aprovação desta proposta, fase a fase.
