# Auditoria para ativar a indexação (26/12/2026)

Situação: `SITE_INDEXING_ENABLED` continua desligado em produção. Nada foi ativado nesta auditoria.

## Como foi verificado

- Build local com `SITE_INDEXING_ENABLED=true` e `NEXT_PUBLIC_SITE_URL=https://megagrupos.com`, servido apenas na máquina de desenvolvimento, com varredura das 120 páginas alcançáveis.
- Os 89 links publicados consultados em `t.me` e os nomes e descrições atuais submetidos de novo à triagem. A triagem lê o perfil público, **não as publicações**.
- Leitura das 89 descrições, das páginas institucionais, de `robots.txt` e do sitemap.
- Redirecionamentos conferidos em produção (HTTP para HTTPS, `www`, barra final).

## O que está correto

| Item | Resultado |
| --- | --- |
| `robots.txt` ligado | libera o site e aponta o sitemap |
| Sitemap | 114 URLs, todas em `https://megagrupos.com`, sem repetição, todas 200 e indexáveis |
| Canonical | autorreferente em todas as páginas; `/canais?x=1` aponta para `/canais` |
| `noindex` | só em `/busca` e nas 5 categorias vazias, fora do sitemap |
| Erros | endereço inexistente, `/adultos` e páginas fora do intervalo respondem 404 |
| H1 | exatamente um por página |
| Redirecionamentos | HTTP, `www` e barra final levam ao endereço canônico |
| Links publicados | 89 de 89 respondem como grupo ou canal público; nenhum alerta novo da triagem |
| Descrições | 89 próprias, sem repetição, de 122 a 158 caracteres |

## Impedimentos (resolver antes de ligar)

1. **Fichas com sinal de risco.** Três publicadas merecem retirada: um acervo de arquivos de jogos (possível pirataria), um canal que divulga "plataformas" para agentes (perfil comum de afiliado de apostas, não confirmado) e um que vende divulgação automática de links. Uma quarta tem descrição que não corresponde mais ao canal. A triagem automática não os apontou.
2. **Comunidades quase vazias.** 60 das 89 têm menos de 50 membros ou inscritos; 47 têm menos de 10. Indexá-las apresenta ao Google um diretório de fichas sem uso. Recomendação: marcar as de menos de 50 como `noindex` (o catálogo já suporta `indexPolicy`), o que as mantém no site, e indexar as 29 restantes. Alternativas: retirá-las ou indexar todas, assumindo o risco.
3. **`/sobre` descreve algo que não é mais verdade.** O texto diz que as comunidades são incluídas manualmente; houve uma importação em lote com triagem. Texto proposto: "As comunidades vêm de links públicos, passam por uma triagem e podem ser removidas a pedido. A presença na lista não é recomendação."
4. **Política de privacidade sem identificação do responsável.** A LGPD (art. 9º) pede a identificação e o contato do controlador. Falta o proprietário informar o nome ou a razão social a publicar e revisar os textos de `/termos` e `/politica-de-privacidade`.

Os itens 1, 2 e 4 dependem de decisão do proprietário. Nenhum é defeito técnico de SEO.

## Melhorias (podem vir depois)

- Dois grupos com o mesmo título "Amizade": diferenciar.
- 21 títulos com mais de 65 caracteres podem ser cortados nos resultados.
- Descrições curtas em `/sobre`, `/termos` e `/categoria/culinaria`.
- Cinco categorias vazias aparecem na navegação.
- `/favicon.ico` responde 404 (o ícone em SVG funciona).
- 60 das 89 comunidades são de ofertas, e 19 pertencem a dois projetos com descrições muito parecidas: diversificar o catálogo.
- Parte dos nomes publicados difere do nome atual no Telegram (edição intencional ou mudança no canal): revisar periodicamente.
- Criar rotina de conferência de links e de atividade.

## As 28 entradas retidas

| Motivo | Quantidade |
| --- | --- |
| Possível pirataria | 12 (uma parece falso positivo) |
| Apostas e sorteios | 8 |
| Promessa de ganho | 7 |
| Software ou serviço duvidoso | 1 |

Nenhuma está publicada e nenhuma impede a indexação. A recomendação é mantê-las fora. Os nomes ficam em arquivo local, fora do repositório, para não rotular terceiros publicamente.

## Sequência para ativar (quando autorizado)

1. Resolver os quatro impedimentos.
2. Na Hostinger, definir `SITE_INDEXING_ENABLED=true`, confirmar `NEXT_PUBLIC_SITE_URL=https://megagrupos.com` e fazer novo build (páginas, `robots.txt` e sitemap são gerados no build).
3. Conferir em produção `robots.txt`, sitemap, meta `robots` e canonical.
4. Cadastrar o domínio no Google Search Console e enviar o sitemap.

A indexação não garante posição nem prazo de aparecimento.
