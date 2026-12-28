# Plano de integração dos PRs 34, 35, 42 e 43

Data: 26/12/2026. Plano apenas: **nenhum merge está autorizado** e nenhum dos quatro PRs foi alterado
para escrevê-lo. Cada passo exige autorização própria.

## Conflitos observados (merge de teste, sem gravar)

| Par | Conflito |
| --- | --- |
| 43 com 34, 43 com 35 | `scripts/auth-verifier.ts` |
| 42 com 43 | nenhum |
| 42 com 34 | nenhum |
| 42 com 35 | `drizzle/meta/_journal.json`, `drizzle/meta/0013_snapshot.json` |
| 34 com 35 | nenhum (o 35 está empilhado sobre o 34, head `9fc1fb8`) |

## Ordem proposta

1. **PR 43** (início do verificador). Pequeno e independente; recebe a auditoria primeiro.
2. **PR 42** (formulário), que continua desligado. Fica com `0013`.
3. **PR 34** (endurecimento HTTP), como etapa intermediária, sem autenticação real nem operadores.
4. **PR 35** (tentativas duráveis), somente depois de auditoria própria.

A integração do 34 e do 35 é feita num **ramo de integração** criado a partir da `main`, que recebe o
head de cada PR por merge. Os ramos originais ficam intactos, sem rebase nem force-push.

## Resolução dos conflitos

**`scripts/auth-verifier.ts`.** Manter do PR 43 a ordem: conferir ambiente e segredos **antes** de
carregar `pg`, serviço, servidor e WebAuthn. Os módulos novos do 34 e do 35 (`gate`, `databases`,
`shutdown`) entram no mesmo bloco de `await import`. Aceite: `verifier-environment` recusa sem
carregar módulos pesados e a suíte passa repetidas vezes.

**Migrations.** Se o 42 entrar primeiro, a migration do 35 vira `0014_s5_durable_attempts`:

- renomear o SQL e a reversão (`drizzle/reversions/0014_revert.sql`);
- manter `when` maior que o da `0013` do formulário (1798400000000 já é);
- gerar de novo o snapshot, encadeado no da `0013`;
- regenerar `db/schema-manifest.json` com `pnpm db:manifest`, sem editar à mão;
- somar os objetos das duas no inventário de `migrations.test.ts`, sem remover nenhum.

Os números planejados para a S5 avançam: leitura `0015`, edição do catálogo `0016`.

Se o 35 entrar primeiro, a regra é a mesma ao contrário: o formulário vira `0014`
(`MIGRATION-NUMBERING.md`).

## Garantias que não podem se perder

| Origem | Garantia | Como conferir |
| --- | --- | --- |
| 34 | `Content-Length` obrigatório, `Transfer-Encoding` recusado, uma requisição por conexão, limites de conexão e tempo | `verifier-server` |
| 34 | falha de gravação nunca vira 401 nem 200; recusa tardia responde 504 igual para código certo e errado | unitários e integração |
| 35 | tentativa reservada e confirmada antes da comparação; no máximo cinco avaliações; todas as esperas limitadas | `verifier-attempts` |
| 35 | reversão da migration | `attempts-migration` |
| 42 | papel público sem leitura de contato nem escrita direta; limites de envio; retenção | `public-submission`, `submission-retention` |
| 43 | recusa de ambiente antes das importações | `verifier-environment` |

O 35 substitui testes do 34 (entre eles remove `verifier-lock.test.ts`), com a tabela de
equivalência na descrição do PR. A auditoria deve conferir essa tabela linha a linha; sem isso, a
integração do 35 não avança.

## Verificação em cada passo

Lint, tipos, formatação, unitários, integração em PostgreSQL 17 descartável, E2E, build (incluindo o
da Hostinger) e `db:check`, com o CI verde no ramo de integração. Depois do 42 mais o 35, testar as
migrations tanto em banco vazio quanto em banco que já tenha só a `0013`.

## O que continua aberto mesmo depois de integrar

- 34: sessão criada depois do 504, espera indefinida, falhas não contabilizadas e a retirada dos
  limites do `accept_totp` (**não aprovada**; é preciso decidir antes do passo 3, ou integrar o 34 já
  junto do 35, que limita todas as esperas).
- 35: cerca de 4 requisições por segundo levam todo TOTP a 503; falhas de infraestrutura consomem
  tentativas; resposta perdida consome código de recuperação. É experimental.
- Nada disso habilita painel, autenticação ou operadores.
