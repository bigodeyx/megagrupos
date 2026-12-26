# Prontidão do PR 42 (formulário público)

Data: 26/12/2026. **Veredito: não está pronto para ligar.** O formulário segue desligado; sem merge,
deploy, banco persistente ou credencial real. Autor e auditor são o mesmo: falta auditoria
independente.

## Bloqueios

Classes: **A** impede integrar o código; **B** impede ligar o formulário; **C** condição para operar.

| Classe | Bloqueio | Quem resolve |
| --- | --- | --- |
| A | Autorização do proprietário e auditoria independente | proprietário |
| A | Numeração combinada com o PR 35 (`MIGRATION-NUMBERING.md`) | decisão na integração |
| B | Revisão final de privacidade dos prazos (adotados provisoriamente) | proprietário |
| B | Decidir a anonimização dos demais campos das sugestões decididas | proprietário |
| B | Proteção contra esgotamento global da fila (risco **não aceito** para produção) | desenvolvimento |
| B | Demonstração em funcionamento: agendamento diário, TLS, backup, restauração, IP e Turnstile | ambiente |
| B | PostgreSQL hospedado, TLS, backup com prazo e restauração testada | proprietário |
| B | Testes reais de IP, CDN, TLS e Turnstile (`REAL-ENVIRONMENT-TESTS.md`) | ambiente e widget |
| B | Agendamento diário de `db:retention` | ambiente |
| B | Forma de moderar a fila (o painel depende da S5 e dos riscos dos PRs 34 e 35) | S5 |
| C | Retenção de logs do provedor; `CONNECTION LIMIT` no login | operação |

## O que foi resolvido nesta rodada

### 1. Teste instável `verifier-environment`

Causa: `scripts/auth-verifier.ts` carregava `pg`, o serviço e a biblioteca WebAuthn antes de conferir
o ambiente; cada recusa levava de 2,3 a 4,4 s, contra o limite de 5 s por teste. Sob carga, estourava.

Correção no **PR 43**, separado: os módulos pesados só são carregados depois das checagens (recusa em
menos de 0,25 s). Nenhum prazo ou verificação mudou.

| Suíte completa (661 testes) | Antes | Depois |
| --- | --- | --- |
| Sem carga extra | 1 falha em 3 rodadas | 0 em 5 |
| Com 4 processos ocupando a CPU (4 núcleos) | 1 falha em 3 rodadas | 0 em 5 |

As falhas foram todas nesse arquivo. O PR 42 não inclui a correção: até o 43 entrar, pode falhar.

### 2. Retenção e exclusão

Política, função automática, comando diário e exclusão a pedido, com testes dos limites (89 e 91
dias, 29 e 31 dias, 24 horas). O comando em si não foi executado de ponta a ponta, só as funções que
ele chama.

A função do definer passou a poder **apagar** sugestões e esvaziar o contato; continua sem poder ler
o contato.

### 3. Numeração

Número e `when` atribuídos na integração, com um teste que barra ordem errada ou arquivo sem entrada.
PR 35 não alterado.

### 4. Bloqueio global e teto de envios

| Risco | Mitigação |
| --- | --- |
| Quem tivesse a senha pública segurava o bloqueio consultivo e parava os envios | bloqueio de linha numa tabela sem acesso público; testado |
| Poucos endereços esgotavam o teto de 30 por hora o dia todo | máximo de 10 por endereço por dia (eram 120); esgotar o teto continuamente agora exige cerca de 72 endereços por dia, não 6 |
| Visitante legítimo barrado | a mensagem oferece o envio por e-mail |

Mantidos: 5 por hora por endereço, 30 por hora no total, 500 pendentes, Turnstile.

**Risco residual, não aceito para produção (decisão do proprietário em 26/12/2026):** um atacante com
muitos endereços e desafios resolvidos ainda esgota o teto ou enche a fila (cerca de 17 horas).
Caminhos a avaliar antes de ligar: regra de limite na CDN antes da aplicação, cota separada para
endereços que já enviaram sugestões aprovadas, alerta de fila e interruptor para desligar o
formulário. Nenhum foi implementado. Os envios são serializados, o que
basta para o volume previsto; não houve teste de carga prolongada.

### 5. Testes que dependem do ambiente

Listados em `REAL-ENVIRONMENT-TESTS.md`. Nenhum foi executado.

## Evidências

| Verificação | Resultado |
| --- | --- |
| Integração, PostgreSQL 17 descartável (apagado depois) | 716 de 716 |
| Unitários do PR 42 | 670 de 670 |
| Lint, tipos, formatação, build, `db:check` | passam |

## Lançamento público (independe deste PR)

O catálogo (89 comunidades) e o visual estão publicados; `/adicionar` continua por e-mail. Para
indexar faltam: decidir as 28 entradas retidas na importação e revisar termos e privacidade.
