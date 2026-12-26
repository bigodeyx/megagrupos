# Auditoria direcionada do PR 42 (formulário público)

Data: 26/12/2026. Os achados abertos foram retomados em `READINESS-PR42.md`. Feita pelo mesmo autor da implementação: **não substitui auditoria independente**.
Formulário desligado; nada foi integrado, publicado ou aplicado a banco persistente; nenhuma
credencial real usada.

## Achados

| # | Gravidade | Achado | Situação |
| --- | --- | --- | --- |
| 1 | Alta | O IP vinha da última entrada de `x-forwarded-for` sem confirmar como o host a monta, sem validar o formato e sem teto geral | Corrigido no código; **falta confirmar na Hostinger** |
| 2 | Alta | Nada impedia usar o login do migrador ou de administrador em `SUBMISSIONS_DATABASE_URL` | Corrigido |
| 3 | Alta | Turnstile sem conferir hostname nem ação | Corrigido |
| 4 | Média | Sem limite de tempo de consulta nem de bloqueio; sem exigir TLS verificado | Corrigido |
| 5 | Média | Limites podiam ser furados sob isolamento mais estrito que `read committed`; corrida de unicidade com outro caminho de inserção | Corrigido |
| 6 | Média | E-mail de contato sem prazo de guarda nem rotina de expurgo | **Aberto: bloqueia ligar** |
| 7 | Média | Migration 0013 conflita com o PR 35 | **Aberto** (ver 5) |
| 8 | Baixa | Corpo da requisição aceitava até 1 MB | Corrigido (32 KB) |
| 9 | Baixa | O relatório anterior citava o PR 34 como dono da outra 0013; é o PR 35 | Corrigido |

## 1. IP do visitante

A [Hostinger documenta](https://www.hostinger.com/support/hostinger-cdn-visitor-ip-addresses-in-logs-and-analytics/)
que a CDN acrescenta o IP de quem conectou como última entrada de `x-forwarded-for`; as anteriores
são do cliente. O site em produção responde com `Server: hcdn`.

Agora: `SUBMISSIONS_TRUSTED_PROXY_HOPS` (1 a 3) é obrigatória; a entrada usada é contada da direita
e precisa ser um IP válido, senão o envio é recusado; IPv6 é limitado por /64; há teto geral de 30
por hora no banco, que vale mesmo com o IP errado.

**Não verificado:** o que chega de fato à aplicação Node, e se ela pode ser alcançada sem passar
pela CDN. Antes de ligar: enviar de um IP conhecido com `x-forwarded-for` forjado, em ambiente de
teste, e conferir qual entrada é contada.

## 2 e 3. Privilégios, `SECURITY DEFINER` e papel da conexão

- Função pertence a `megagrupos_definer` (NOLOGIN), com `search_path = pg_catalog, public,
  pg_temp`; `PUBLIC` sem EXECUTE e sem CREATE no schema.
- `megagrupos_app_public` só executa essa função; não lê nem grava `submissions` ou
  `submission_rate`.
- O definer grava `contact` e a URL digitada, mas continua sem poder lê-los.
- Antes da primeira gravação, o app recusa o login que tenha atributo elevado, outro papel,
  qualquer direito em tabela, outra função `SECURITY DEFINER` ou CREATE no schema.

Residual: quem obtiver a senha desse papel chama a função sem Turnstile e com hash qualquer (limitado
a 30 por hora e 500 pendentes) e pode segurar o bloqueio consultivo, deixando o envio indisponível.

## 4. Conexões, tempo, transações e concorrência

Pool de 3; conexão 5 s; comando 5 s; bloqueio 3 s; transação ociosa 5 s. Cada envio é uma única
instrução, serializada por bloqueio consultivo. Testado: 12 envios simultâneos do mesmo endereço
resultam em 5 aceitos; 6 do mesmo link resultam em 1 pendência.

Recomendado no banco: `CONNECTION LIMIT` baixo no login. Não testado: carga prolongada, várias
instâncias, rede real.

Negação de serviço que permanece: quem resolver 30 desafios por hora esgota o teto para todos, e a
fila de 500 enche em cerca de 17 horas sem moderação.

## 5. Migration 0013 e outros PRs

- PR 34: sem conflito no teste de merge.
- PR 35: conflito em `drizzle/meta/_journal.json` e `0013_snapshot.json`; também mexe no manifesto e
  em `migrations.test.ts`.
- O Drizzle aplica por `when`. A nossa é `1798290000000`; a do PR 35, `1798400000000`. **Quem for
  integrado depois precisa ser renumerado para 0014 com `when` maior que o da anterior**, ou pode ser
  pulada sem aviso em um banco já migrado.
- A S5 previa 0013 (leitura do painel) e 0014 (edição): renumerar também.

## 6. Turnstile e replay

O servidor exige `success`, o hostname de `NEXT_PUBLIC_SITE_URL` e a ação `submit_community`; envia o
IP; falha fechada. O uso único do token é garantido pelo Cloudflare.

Chamadas reais ao `siteverify` com as chaves públicas de teste:

| Chave | Resposta do Cloudflare | Aceito pelo app |
| --- | --- | --- |
| sempre passa | sucesso, hostname `example.com`, sem ação | **não** (hostname e ação) |
| sempre falha | `invalid-input-response` | não |
| token já usado | `timeout-or-duplicate` | não |

**Não verificado:** caminho aceito e replay de um token real, que exigem o widget do proprietário.
Por isso, as chaves de teste agora não deixam concluir um envio.

## 7. Privacidade, retenção e exclusão

- IP: só o HMAC, apagado após um dia **na próxima chamada** (sem envios, permanece).
- Dados: nome, link, link como digitado, categoria, descrição e e-mail opcional.
- A política ganhou um parágrafo, exibido só com o formulário ligado, sem prometer prazo.
- **Falta:** prazo para e-mail e pendências, rotina de expurgo e de exclusão a pedido. O banco já
  permite apagar o `contact` de envios decididos; não há comando nem interface.
- Logs: o app não registra o que o visitante digitou; conferir no provedor se o PostgreSQL grava
  parâmetros de instruções com erro.

## 8. Pendência obrigatória

A função não recebe estado nem classificação etária; o gatilho `submissions_born_received` exige
`received`. Testado: depois dos envios, tudo `received`, `general`, sem comunidade criada.

## Evidências

- Unitários: 667 de 668 na execução completa; a falha foi em `verifier-environment` (tempo esgotado
  sob carga), que isolado passa 38 de 38.
- Integração em PostgreSQL 17 descartável: 712 de 712.
- Lint, tipos, formatação e build: passam.

## Antes de ligar

1. Auditoria independente e renumeração combinada com o PR 35.
2. Prazo de retenção e rotina de expurgo.
3. Banco hospedado com TLS, backup e restauração testada.
4. Conferência do cabeçalho de IP na Hostinger e teste com o widget real.
5. Alguma forma de moderar a fila (abaixo).

## Caminho para o painel de aprovação, edição e recusa

**Agora, sem superfície nova:** sugestões por e-mail e catálogo revisado por pull request. O
proprietário aprova, edita ou recusa no GitHub (com 2FA). O formulário continua desligado.

**Painel (S5), nesta ordem, cada fase com auditoria:**

| Passo | Depende de |
| --- | --- |
| Decidir os riscos do TOTP (PR 34: sessão tardia, espera indefinida, falhas não contadas; PR 35: novos riscos de indisponibilidade e de código de recuperação consumido) | D46 e D47 |
| S5.1 autenticação, só em banco descartável e staging sintético | decisão acima |
| S5.2 leitura e S5.3 aprovar e recusar | S5.1; migrations renumeradas |
| S5.7 editar comunidades e categorias | proposta própria |
| Moderação real | custodiante legal, procedimentos, duas pessoas em `trust_safety`, expurgo, staging protegido pelo provedor |

Nada disso é dispensado por ligar o formulário. Um atalho (senha simples, planilha com escrita no
banco, aprovação por link) **não é recomendado**.
