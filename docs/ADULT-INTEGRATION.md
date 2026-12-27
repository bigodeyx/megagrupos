# Seção +18: plano de integração (proposta, nada aplicado)

## PostgreSQL existente

Um banco, um esquema; nenhum serviço paralelo.

| Necessidade | Já existe | Falta |
| --- | --- | --- |
| Separar adulto de geral | `communities.age_rating`, índices e visões públicas só `general` | visão própria `adult` |
| Denúncia com retenção legal | `reports` (motivos e `legal_hold` automático) | protocolo, prioridade, marcação de suspensão, HMAC |
| Decisão autenticada e trilha | `moderation_events` encadeada, permissão `report.resolve` | usar; não duplicar |
| Duas pessoas em caso grave | funções da migration 0012 | usar no lugar da regra experimental |

Passos, cada um em PR próprio e com aprovação:

1. Migration numerada (o número 0013 já é usado pelo experimento do PR #35) com as colunas de triagem,
   uma função `SECURITY DEFINER` para o papel público registrar a denúncia com os limites, e uma
   visão com as fichas a ocultar. O papel público não ganha `UPDATE`.
2. A suspensão por denúncia continua **derivada** da denúncia aberta: não altera
   `communities.status`, que só muda por decisão humana autorizada.
3. Trocar `adult_report_history` por `moderation_events` quando houver moderador autenticado.
4. Só depois de tudo isso e da revisão jurídica: remover as travas
   `communities_adult_only_synthetic` e as do código. Nenhuma é removida agora.

A trilha oficial recusa decisão sem autorização, por isso o experimento não escreve nela.

## Painel administrativo central

Um único painel (S5), uma única sessão e o mesmo controle de papéis para os dois catálogos:

- fila única de denúncias, com filtro por catálogo e ordem por prioridade e idade;
- permissão separada para ver a área adulta, concedida a poucas pessoas;
- ficha da denúncia com código e texto, sem mídia e sem link clicável para o Telegram;
- ações: assumir, manter retirada, restaurar (duas pessoas nos casos graves), sempre com motivo;
- aviso imediato para prioridades 1 e 2, com plantão definido antes de abrir a seção.

Depende de o painel estar seguro e habilitado, o que ainda não está.

## Aferição de idade

Implementar um `AgeAssuranceProvider` com `assurance: "verified"`, escolhido com orientação jurídica
(Lei 15.211/2025 e LGPD). Exigências: o site recebe só "maior de idade" e a validade; retorno assinado
e de uso único; fornecedor sem acesso ao que a pessoa vê. Nenhum fornecedor foi avaliado.
