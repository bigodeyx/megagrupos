# Seção +18: estrutura em desenvolvimento

Estrutura de interface com **dados fictícios**. Não está disponível em produção e não pode ser
ligada no site público. Impedimentos legais e de moderação: `ADULT-SECTION.md`.

## Ver no computador

```
pnpm adult:dev
```

Abra `http://localhost:3130/adultos`. O servidor atende só este computador.

## Rotas

| Rota | Conteúdo | Exige declaração de idade |
| --- | --- | --- |
| `/adultos` | categorias e registros | sim |
| `/adultos/grupos`, `/adultos/canais` | listas por tipo | sim |
| `/adultos/categoria/[slug]` | lista da categoria | sim |
| `/adultos/grupo/[slug]`, `/adultos/canal/[slug]` | ficha | sim |
| `/adultos/busca` | busca só dentro da área | sim |
| `/adultos/denunciar` | denúncia e pedido de remoção | não |
| `/adultos/regras` | o que não é publicado e como se remove | não |

## Ativação

| Variável | Efeito |
| --- | --- |
| `ADULT_SECTION_ENABLED` | só o valor `true`, e só em endereço não público e sem indexação; fora disso o build falha |
| `ADULT_INDEXING_ENABLED` | `true` é sempre recusado nesta fase |

Segunda trava: pedido para `megagrupos.com` recebe 404, quaisquer que sejam as variáveis. Desligada,
toda rota `/adultos` responde 404 e o rodapé não a menciona.

## Separação

- Dados, tipo (`AdultCommunity`) e leitura próprios em `src/lib/adult/`; o catálogo geral não muda.
- Um teste barra código geral que importe qualquer coisa da área além do interruptor.
- Fora do sitemap; `noindex` no cabeçalho e na página; meta `rating=adult`; sem imagens.

## Acesso

O único método é a autodeclaração, gravada em cookie de sessão restrito a `/adultos`. **Não é
verificação de idade** (`acceptableForProduction: false`). Antes da declaração, nenhum registro vai no
HTML. Um método aprovado juridicamente substitui o `AgeVerifier` em `gate.ts`.

## Denúncias

Menor de idade, imagem íntima sem consentimento e exploração suspendem a ficha na hora; a lista de
fichas do formulário mostra só códigos. **Armazenamento apenas em memória**: some ao reiniciar, não
notifica ninguém e não tem fila de moderação. Qualquer visitante pode suspender um registro, o que
serve para demonstrar e precisa de proteção contra abuso antes de uso real.

## Categorias

Geral, casais, LGBT+ e fetiches. "Amadoras" e "vendas", que existem no site de referência, aparecem
**fechadas**: são as de maior risco de material sem consentimento.

## Falta para uso real

Banco de dados e migrations (o modelo já prevê `age_rating`), painel e fila de moderação (S5),
aferição de idade, limite de envios, política de privacidade da área, paginação e a revisão jurídica.
