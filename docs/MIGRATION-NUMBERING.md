# Numeração das migrations

Estado: **proposta**. O Drizzle aplica uma migration só se o `when` dela for maior que o da última
aplicada. Número repetido gera conflito no git; `when` fora de ordem faz a migration ser **pulada sem
aviso**.

## Regra

1. O número e o `when` definitivos são atribuídos **na integração**, não na autoria: o próximo número
   livre da `main` e o instante atual, maior que o da anterior.
2. Quem for integrado depois renumera SQL, snapshot, entrada do diário, reversão e manifesto.
3. Migration já aplicada a um banco persistente nunca é renumerada nem editada.
4. `tests/unit/migration-order.test.ts` exige números seguidos, `when` crescente e um arquivo por
   entrada.

Não se reservam números com buracos: um `when` menor, integrado depois, seria pulado.

## Situação

| Trabalho | Hoje | Na integração |
| --- | --- | --- |
| PR 42 (envio público) | `0013`, `when` 1798290000000 | `0013`, se entrar primeiro |
| PR 35 (tentativas do TOTP, experimental) | `0013`, `when` 1798400000000, com reversão | próximo livre (`0014`), com `when` maior que o do PR 42 |
| S5.2 (leitura do painel; a proposta cita `0013`) | não escrita | próximo livre |
| S5.7 (catálogo; a proposta cita `0014`) | não escrita | próximo livre |

O PR 35 não foi alterado. Se ele entrar antes, é o PR 42 que passa a `0014` com `when` maior que
1798400000000. Bancos descartáveis em que o experimento rodou devem ser recriados, não atualizados.
