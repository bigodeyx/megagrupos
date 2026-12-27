# Moderação manual da seção +18

Sem painel. Comandos no computador do responsável, com o `.env.local` preenchido.

## Aviso

Denúncia de prioridade 1 a 3 (menor, imagem íntima, exploração, ilegal) suspende a ficha e envia na
hora uma mensagem do bot do Telegram, com protocolo e código da ficha, sem o texto da denúncia.
Se o envio falhar, a fila mostra `[SEM AVISO]`. Por isso: **rodar `pnpm adult:reports list` ao menos
uma vez por dia**, mesmo sem aviso.

## Prazos (proposta; o responsável confirma)

| Prioridade | Olhar em |
| --- | --- |
| 1 e 2 | até 2 horas, todos os dias |
| 3 | no mesmo dia |
| 4 a 6 | 3 dias úteis |

## Passos

1. `list`, depois `show <protocolo>`. O texto é de um desconhecido: não abrir links que ele traga.
2. `take <protocolo> --by <nome>`.
3. Procede: `uphold`. Não procede: `restore --note "motivo"`. Restaurar motivo grave exige uma
   segunda pessoa; sem ela, a ficha continua fora.
4. Procede: apagar também a ficha de `data/adult-catalog.json` e, depois do PR #45, incluir o usuário
   em `data/blocked.json`.
5. Responder a quem deixou contato, citando o protocolo.

## Indício de abuso ou exploração de criança ou adolescente

- **Não** abrir, baixar, copiar, capturar tela nem encaminhar o material.
- Retirar a ficha, guardar protocolo, link, data e hora.
- Comunicar: Polícia Federal (<https://comunicaPF.pf.gov.br>) e SaferNet
  (<https://new.safernet.org.br/denuncie>); no Telegram, `stopCA@telegram.org`. O Disque 100 também
  recebe. O advogado deve confirmar o canal e o prazo do Decreto 12.880/2026 (arts. 36 a 39).

## Revisão antes de publicar uma comunidade

Uma por vez, por uma pessoa, registrada em `review` (data, revisor, procedência e as seis
confirmações de `REVIEW_CHECKS` em `src/lib/adult/records.ts`): só adultos; consentimento; nada
vendido sem origem conhecida; link e publicações vistos; legalidade; classificação 18. Dúvida = não.
Refazer quando houver denúncia e a cada 90 dias. O Git guarda quem mudou o quê.

## Cópias de segurança

`pnpm adult:reports backup` grava um arquivo cifrado em `MegaGrupos-backups`, na pasta do usuário
(precisa do `pg_dump`; se não estiver no PATH, definir `PG_DUMP`). Uma vez por semana, copiar para
outro lugar e apagar o que tiver mais de 30 dias. A frase `ADULT_BACKUP_PASSPHRASE` fica também fora
do computador: sem ela a cópia não abre. Testar a restauração em um banco vazio antes do lançamento:
`decrypt <arquivo>`; em um servidor novo, criar antes os logins
(`CREATE ROLE adult_web LOGIN; CREATE ROLE adult_moderator LOGIN;`); rodar o `.sql` com
`psql -f` e apagar o arquivo aberto.

## Segredos

Só no `.env.local` e no hPanel, nunca no chat nem no repositório.

| Onde | Variáveis |
| --- | --- |
| Site (hPanel) | `ADULT_DATABASE_URL` (login `adult_web`), chaves da Didit, bot, `ADULT_GATE_SECRET` |
| Só o computador | `ADULT_MODERATOR_DATABASE_URL`, `ADULT_ADMIN_DATABASE_URL`, frase do backup |
