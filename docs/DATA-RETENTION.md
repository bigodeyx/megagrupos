# Retenção e exclusão dos dados do formulário

Estado: **proposta, pendente de aprovação do proprietário**. Vale só quando o formulário for ligado.
Mudar um prazo exige nova migration.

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
