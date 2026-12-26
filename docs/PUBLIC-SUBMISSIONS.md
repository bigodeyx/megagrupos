# Formulário público de cadastro

Estado: **implementado e desligado**. Sem as variáveis abaixo, `/adicionar` mostra o envio por
e-mail e nada é gravado. O painel de aprovação ainda **não existe**.

## Como funciona

- O visitante envia; o servidor valida, confere o Cloudflare Turnstile e chama uma única função do
  banco, `public_submit_community` (migration `0013`).
- O papel público só executa essa função: não lê nem escreve tabelas. O envio nasce `received`;
  nada vai ao ar sem revisão.
- Limites: 5 envios por hora por endereço (guardado só como HMAC) e 30 no total, fila de 500, campo
  isca. Repetidos e já listados recebem a mesma resposta, sem revelar o que existe.

Exceção de arquitetura: o site público pode importar apenas `src/domain/telegram-url.ts` (puro).

## Para ligar (depende do proprietário)

1. Contratar um PostgreSQL 17 com TLS e backup, e testar a restauração.
2. Aplicar as migrations por comando explícito e criar um login membro apenas de
   `megagrupos_app_public`.
3. Criar o widget no Cloudflare Turnstile.
4. Definir na Hostinger as variáveis de `.env.example` e gerar novo build.
5. Aprovar os prazos de `DATA-RETENTION.md`, agendar `db:retention` e revisar a política.
6. Fazer os testes de `REAL-ENVIRONMENT-TESTS.md` e definir como as pendências serão revisadas.

## Pendências

- **Aprovação:** os serviços de moderação exigem operador autenticado; o login do painel
  (`STAGE-5-S5-PROPOSAL.md`) não foi feito. Até lá as pendências só ficam na fila.
- A migration usa o número `0013`, o mesmo do experimento do PR 35; quem for integrado depois
  precisa ser renumerado. Riscos e condições para ligar: `AUDIT-PR42.md`.
