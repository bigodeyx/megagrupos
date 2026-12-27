# Checklist para liberar a indexação (27/12/2026)

`SITE_INDEXING_ENABLED` continua desligado. Substitui a lista de impedimentos de 26/12.

## Feito neste PR
- [x] Três fichas suspensas para revisão. A lista fica em arquivo local; o importador não as traz de
      volta nesta máquina.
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

## Falta, e depende do proprietário
- [ ] **Nome civil ou razão social do responsável** para Termos e Privacidade
      (`operatorName` em `src/lib/site.ts`).
- [ ] CPF/CNPJ e endereço: informar se quiser publicar; a necessidade deve ser confirmada por advogado.
- [ ] Cidade do foro, se quiser cláusula de foro.
- [ ] E-mail de contato: confirmar o atual ou informar um do domínio.
- [ ] Ler e aprovar Sobre, Termos e Privacidade (não houve revisão jurídica).
- [ ] Decidir sobre as fichas apontadas na lista privada como candidatas a suspensão.
- [ ] Autorizar o merge e o deploy deste PR.
- [ ] Autorizar, em separado, `SITE_INDEXING_ENABLED=true`.

## No dia de ligar
- [ ] Definir a variável na Hostinger, confirmar `NEXT_PUBLIC_SITE_URL=https://megagrupos.com` e fazer
      novo build.
- [ ] Conferir em produção `robots.txt`, sitemap, meta `robots` e canonical.
- [ ] Cadastrar no Google Search Console e enviar o sitemap.

## Pode ficar para depois
Cinco categorias vazias na navegação; 15 títulos acima de 65 caracteres; `/favicon.ico` 404; descrição
curta em `/categoria/culinaria`; concentração em ofertas; rotina automática de conferência de links.
