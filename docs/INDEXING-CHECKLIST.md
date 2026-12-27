# Checklist para liberar a indexação (27/12/2026)

`SITE_INDEXING_ENABLED` continua desligado. Substitui a lista de impedimentos de 26/12.

## Feito neste PR
- [x] Três fichas suspensas para revisão. `data/blocked.json` (só códigos, sem nomes nem motivo)
      impede que voltem: o importador as recusa em qualquer máquina e o build falha se o catálogo as
      contiver.
- [x] Descrição e nome da ficha desatualizada corrigidos.
- [x] 86 comunidades avaliadas uma a uma: **52 indexáveis, 34 fora dos buscadores** (continuam no site).
- [x] Descrições das 52 reescritas a partir do que se vê nas publicações ou no perfil público.
- [x] Sobre, Termos e Política de Privacidade atualizados.
- [x] Nenhum título ou descrição repetidos; sitemap, canonicals e `noindex` conferidos num build local
      com a indexação ligada (116 páginas, 76 URLs no sitemap).

### Critério de cada ficha
| Situação | Indexável |
| --- | --- |
| Canal de ofertas com publicações próprias nos últimos 30 dias | sim |
| Canal de receitas ou notícias com acervo que continua útil | sim |
| Grupo com perfil descrito e pessoas conectadas na conferência | sim |
| Canal sem prévia pública das publicações | não (nada a verificar) |
| Canal parado, vazio, só com autopromoção ou fora do público brasileiro | não |
| Grupo sem atividade verificável | não |
| Conteúdo que pede conferência antes de recomendar | não |

O número de membros não decidiu sozinho. Grupos não mostram mensagens publicamente: a avaliação deles
usa apenas o perfil. Vale reavaliar as fichas fora dos buscadores a cada mês.

## Falta antes de ligar a indexação
- [ ] Autorizar o merge e o deploy deste PR (`LAUNCH.md`).
- [ ] Autorizar, em separado, `SITE_INDEXING_ENABLED=true`.

## Decisão do proprietário sobre identificação
Não publicar nome civil, CPF, CNPJ nem endereço pessoal. `operatorName` fica vazio e nenhuma
identidade jurídica é inventada. **Não é requisito de busca** e não impede a indexação.

## Para revisão legal (não bloqueia a busca)
- [ ] A LGPD (art. 9º, III) prevê a identificação do controlador. Levar ao advogado se o contato por
      e-mail basta, ou que identificação é exigível.
- [ ] Ler Sobre, Termos e Privacidade (não houve revisão jurídica); decidir sobre cláusula de foro.
- [ ] Confirmar o e-mail de contato ou criar um do domínio.
- [ ] Decidir sobre as fichas apontadas na lista privada como candidatas a suspensão.

## No dia de ligar
Passos em `LAUNCH.md`.

## Pode ficar para depois
Cinco categorias vazias na navegação; 15 títulos acima de 65 caracteres; `/favicon.ico` 404; descrição
curta em `/categoria/culinaria`; concentração em ofertas; rotina automática de conferência de links.
