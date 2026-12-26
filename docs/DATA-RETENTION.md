# Retenção e exclusão dos dados do formulário

Estado em 26/12/2026: o proprietário **adotou provisoriamente** os prazos de 90 dias (sugestão pendente), 30
dias (e-mail de sugestão decidida) e 24 horas (código do IP), **sujeitos à revisão final de
privacidade**. Os demais campos das sugestões decididas estão na proposta abaixo, ainda não aprovada
nem implementada. Vale só quando o formulário for ligado. Mudar um prazo exige nova migration.

| Dado | Prazo | Como é apagado |
| --- | --- | --- |
| Sugestão pendente (inclui o e-mail) | 90 dias após o envio | linha apagada |
| E-mail de sugestão decidida | 30 dias após a decisão | campo esvaziado, com data do expurgo |
| Restante da sugestão decidida | mantido (histórico de moderação, imutável) | não é apagado |
| Código derivado do IP (HMAC) | 24 horas | linha apagada |
| Logs da aplicação | não registram o que o visitante digitou | - |
| Logs da hospedagem e do banco | **a definir no provedor**; sugestão: até 30 dias | configuração externa |
| Sugestões recebidas por e-mail (hoje) | 30 dias após responder | manual, na caixa de e-mail |

## Exclusão automática

A função `public_submission_retention()` aplica os prazos. Ela roda a cada envio e deve ser agendada
**uma vez por dia**, para valer também sem movimento:

```
pnpm db:retention
```

Usa apenas `SUBMISSIONS_DATABASE_URL` (papel restrito). Ainda **não há agendamento**: criar o cron na
Hostinger (ou outro) faz parte de ligar o formulário, e a disponibilidade dele não foi verificada.

## Exclusão a pedido

1. Confirmar que o pedido veio do próprio endereço.
2. Na máquina do operador, com a conexão do dono do banco, rodar e digitar o endereço na entrada
   padrão (Enter e depois Ctrl+Z no Windows):

```
pnpm db:retention --erase
```

Com banco remoto, o comando exige `DATABASE_ALLOW_REMOTE=true` e `sslmode=verify-full` na URL.

Apaga as pendentes daquele endereço e esvazia o e-mail das decididas. O comando imprime só contagens.

Limites: título, descrição e link de uma sugestão decidida não mudam, mesmo que a pessoa tenha
escrito dados pessoais neles; backups só perdem o dado quando expiram (definir o prazo do backup,
sugestão: 30 dias). Denúncias têm política própria e não passam por este formulário.

## Proposta: demais campos das sugestões decididas (pendente de aprovação)

Título, descrição e link são texto livre ou identificam uma conta, e podem conter dados pessoais.
A linha não é apagada: a trilha de auditoria a referencia (`ON DELETE RESTRICT`). A proposta é
**anonimizar** os campos.

| Campo | Aprovada | Recusada, duplicada ou spam |
| --- | --- | --- |
| `description`, `suggested_category_name` | esvaziar em 30 dias | esvaziar em 30 dias |
| `title` | trocar por `(removido)` em 30 dias | idem |
| `raw_telegram_url` (pode ter parâmetros) | trocar pelo link normalizado em 30 dias | idem |
| `telegram_username`, `normalized_telegram_url` | manter enquanto a ficha existir (o mesmo dado é público) | manter 180 dias, para reconhecer reenvio, e depois trocar por `removido_<id>` |
| status, motivo, datas, revisor, categoria etária, eventos de moderação | manter | manter |

Os eventos de moderação guardam códigos e estados, sem texto escrito pelo visitante.

**Pedido do titular:** aplica a anonimização na hora, sem esperar os prazos. Para ficha aprovada, o
pedido também é de remoção da comunidade.

**Exceção:** registro ligado a conteúdo ilegal ou a ordem de preservação não é anonimizado. Hoje não
há como marcar isso numa sugestão; precisa existir antes de o expurgo automático ser ligado, ou o
operador precisa conseguir suspendê-lo.

**Implementação necessária (outro PR):** migration que altere `submissions_guard_update` para permitir
somente essas transições em linha decidida, com coluna `anonymized_at`; passo na função de retenção,
mantendo o definer sem leitura do contato; testes dos limites e de que nenhum outro campo muda. Os
180 dias são sugestão nova e dependem da revisão de privacidade. Até lá, vale o limite descrito
acima: esses campos não mudam.
