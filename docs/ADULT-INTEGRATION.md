# Seção +18: plano de integração (proposta, nada aplicado)

## PostgreSQL existente

Um banco, um esquema; nenhum serviço paralelo.

| Necessidade | Já existe | Falta |
| --- | --- | --- |
| Separar adulto de geral | `communities.age_rating`, índices e visões públicas só `general` | visão própria `adult` |
| Denúncia com retenção legal | `reports` (motivos e `legal_hold` automático) | protocolo, prioridade, marcação de suspensão, HMAC |
| Decisão autenticada e trilha | `moderation_events` encadeada, só `general` | escopo adulto |
| Duas pessoas em caso grave | funções da migration 0012, só `general` | escopo adulto |

### Proposta de migration 0015

`db/proposals/0015_adult_report_triage.sql` (e a reversão ao lado). Está **fora do diário do
Drizzle**: `db:migrate` não a executa, e ela nunca rodou fora de banco de teste descartável. Cria a
tabela de triagem, a função `adult_file_report` (única porta do papel público, com os limites) e a
visão `adult_hidden_communities`. A suspensão é **derivada**: não altera `communities.status`.

**Numeração.** Os PRs #35 e #42 usam ambos o número **0013**, portanto um deles precisa virar 0014. O
primeiro a entrar fica com 0013; 0015 é provisório para esta proposta e se confirma no merge, junto
com o diário, o snapshot do Drizzle, o esquema em `src/db/schema` e o manifesto de integridade.

Antes de virar migration: revisar os privilégios e rodar com o usuário real de migração (os testes
usam superusuário). O papel público já pode inserir direto em `reports` (migration 0006): os limites
valem para quem passa pela função, e a aplicação deve usar só ela.

### A moderação oficial está fechada para o conteúdo adulto

É proposital e foi mantido: `rbac_role_scopes` proíbe o escopo `adult`
(`rbac_role_scopes_no_adult`) e as funções de decisão respondem "não encontrado" para comunidade
que não seja `general`. Um teste confirma. Hoje **ninguém consegue decidir oficialmente** uma
denúncia adulta. Abrir isso exige migration própria, revisada: escopo `adult`, permissões separadas
e as funções (fila, decisão, duas pessoas, liberação de retenção) aceitando esse escopo, sempre com
`moderation_events`. O histórico experimental (`db/experimental/`) não vira migration.

Só depois disso e da revisão jurídica se discute remover `communities_adult_only_synthetic` e as
travas do código. Nenhuma é removida agora.

## Denúncias falsas e coordenadas

| Risco | Situação | Antes de abrir ao público |
| --- | --- | --- |
| Uma denúncia falsa de menor derruba qualquer ficha | aceito: a suspensão preventiva prevalece | plantão com prazo para prioridade 1 |
| Vários endereços derrubam muitas fichas | sem limite global | alerta por volume; desafio anti-robô avaliado; nunca reativar sozinho |
| Sem endereço confiável, não há limite algum | padrão atual em hospedagem | validar o cabeçalho (abaixo) |
| Falsas graves criam retenção legal que só duas pessoas liberam | acumula trabalho e dados | procedimento e prazo de revisão das retenções |
| Fila cheia atrasa o caso real | ordem por prioridade e idade | agrupar por ficha e medir o tempo de espera |
| Concorrente denuncia para tirar o outro do ar | marcação `limit`/`burst` só por endereço | histórico por ficha; contestação do responsável |

## Endereço do visitante

O site não confia em cabeçalho algum enquanto `ADULT_CLIENT_ADDRESS` não for definido. Sem ele, não
há limite nem junção de repetidas (um balde único deixaria um visitante bloquear os demais), e as
graves continuam suspendendo.

**Ainda não validado na Hostinger**, que tem CDN (`server: hcdn`) na frente. Para validar, em ambiente
de teste hospedado e com autorização: publicar temporariamente uma resposta que devolva os cabeçalhos
recebidos; chamar de duas redes, uma delas enviando `X-Forwarded-For` falso; anotar qual cabeçalho
traz o IP real e quantos proxies acrescentam entradas; conferir que a origem não é acessível sem a
CDN; remover a resposta de diagnóstico. IPv6 é contado por /64; redes móveis podem juntar muitas
pessoas num só endereço.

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
