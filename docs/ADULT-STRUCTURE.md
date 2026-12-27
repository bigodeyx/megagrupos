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

## Listas

Nove registros por página, com filtros por categoria, tipo e texto no endereço
(`?categoria=&tipo=&q=&pagina=`), sem JavaScript. Valores desconhecidos e categorias fechadas são
ignorados; página inexistente responde 404.

## Acesso e idade

`age.ts` define a interface `AgeAssuranceProvider`: um método confere a resposta e diz se é
`declared` ou `verified`. O cookie leva só o método, a validade (2 h) e uma assinatura, nunca
documento ou data de nascimento. O único método é a autodeclaração, que **não é verificação de
idade** e não pode abrir a seção ao público. `ADULT_AGE_PROVIDER` desconhecido é erro.

## Denúncias, fila e proteção contra abuso

| Motivo | Prioridade | Suspende na hora |
| --- | --- | --- |
| Menor de idade | 1 | sim, sempre |
| Imagem íntima sem consentimento, exploração | 2 | sim |
| Outro conteúdo ilegal | 3 | sim |
| Classificação errada, direitos autorais, outro | 4 a 6 | não |

Só quando há endereço confiável (`ADULT_CLIENT_ADDRESS`, ligado no desenvolvimento; ver
`ADULT-INTEGRATION.md`). Por endereço, em 24 h (guarda-se só um HMAC dele, apagado depois):

- denúncia repetida devolve o mesmo protocolo;
- após 5 fichas suspensas, novas denúncias graves são aceitas e priorizadas, mas não suspendem
  (marcadas `limit`); denúncia de menor nunca entra no limite;
- após 10 denúncias dos demais motivos, novas são recusadas;
- três ou mais graves marcam as seguintes como `burst`.

Passos do moderador: assumir, manter a retirada ou restaurar. Restaurar ficha com motivo grave exige
duas pessoas diferentes. Cada passo fica num histórico que não aceita alteração. Não há tela: os nomes
de moderador ainda não são autenticados.

Limites conhecidos: quem troca de endereço contorna os limites, e uma única denúncia de menor derruba
qualquer ficha (escolha deliberada). O cabeçalho da hospedagem ainda não foi validado.
Sem `ADULT_GATE_SECRET`, a chave muda a cada reinício e os limites recomeçam.

## Onde as denúncias ficam

- Padrão: memória do processo, perdida ao reiniciar.
- Teste: tabela `reports` mais a proposta de migration 0015, em banco local
  `megagrupos_test_<16 hex>` já migrado e preparado (`ADULT_TEST_DATABASE_URL`). Qualquer outro
  banco é recusado. Testes: `pnpm test:integration adult-reports` (precisa dos papéis do banco).

Nada notifica a equipe.

## Categorias

Geral, casais, LGBT+ e fetiches. "Amadoras" e "vendas" ficam **fechadas**: são as de maior risco de
material sem consentimento.

## Falta para uso real

Integração descrita em `ADULT-INTEGRATION.md`, aferição de idade aceita juridicamente, aviso à
equipe, política de privacidade da área e revisão jurídica.
