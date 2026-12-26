# Testes que só o ambiente real permite

Nada abaixo foi executado. Fazer em um endereço de teste da Hostinger, com banco descartável e sem
indexação, antes de ligar em produção.

## Dependem da Hostinger

| Teste | Aprovado se |
| --- | --- |
| Enviar de um IP conhecido com `x-forwarded-for` forjado | o limite conta o IP real com o número de proxies configurado |
| Chegar à aplicação sem passar pela CDN | não é possível |
| `Origin` e `Host` das server actions atrás do proxy | envio do próprio site funciona; de outra origem é recusado |
| Corpo acima de 32 KB | recusado |
| TLS com o banco escolhido (`sslmode=verify-full`) | conecta; certificado errado não conecta |
| Várias instâncias ou reinícios do processo | pool dentro do limite do banco |
| Agendamento diário de `db:retention` | roda e aparece no histórico |
| Retenção de logs do provedor e do PostgreSQL | prazo conferido; parâmetros não são gravados |
| Banco fora do ar ou lento | mensagem genérica em poucos segundos |

## Dependem do widget definitivo do Turnstile

| Teste | Aprovado se |
| --- | --- |
| Envio real no domínio | aceito, com `hostname` e `action` corretos |
| Reenvio do mesmo token | recusado (`timeout-or-duplicate`) |
| Token de outro widget, domínio ou ação | recusado |
| Token expirado (mais de 5 minutos) | recusado e o widget renova |
| CSP em navegação interna até `/adicionar` | widget aparece, sem violação no console |
| Celular e leitor de tela | desafio utilizável |

As chaves públicas de teste devolvem `hostname` `example.com` e nenhuma ação, então o app as recusa:
o caminho aceito só tem teste simulado.
