# Seção +18: caminho mais curto até o lançamento

Situação em 27/12/2026. Não é parecer jurídico.

## Desenho do MVP

| Peça | Como fica | Situação |
| --- | --- | --- |
| Layout, categorias, navegação, busca | as páginas em `/adultos` | pronto |
| Comunidades | `data/adult-catalog.json`, uma ficha por vez, com a revisão registrada | pronto, vazio |
| Aprovação | manual: cada entrada é um commit revisado | pronto |
| Denúncias | duas tabelas em um PostgreSQL (`db/adult/reports.sql`) | pronto, falta o banco |
| Moderação | `pnpm adult:reports`, no computador do responsável | pronto |
| Idade | fornecedor externo atrás de `AgeAssuranceProvider` | **falta escolher e contratar** |
| Aviso de denúncia grave | e-mail para o responsável | falta |

Sem painel web, sem login e sem as migrations do catálogo geral. O painel central, a permissão de
escopo adulto e a trilha encadeada ficam para depois; até lá a trilha são o Git (entradas) e
`adult_report_history` (denúncias). Quem tem a `ADULT_DATABASE_URL` é o moderador.

## O que a lei pede

- Lei 15.211/2025, art. 9º: aferição confiável a cada acesso ao conteúdo, **vedada a autodeclaração**;
  impedir conta de menor. Decreto 12.880/2026, art. 17: ocultar por padrão ou exigir verificação.
- Decreto, art. 24: coletar só o necessário sobre idade; imagem de documento apagada de imediato.
- Lei, art. 27: remover e comunicar às autoridades indício de abuso ou exploração sexual.
- Lei, art. 29: retirar a pedido da vítima ou responsável, sem ordem judicial; canal fácil de achar.
- Lei, art. 32: mecanismo contra abuso das denúncias.
- A confirmar com advogado: se um diretório só de links se enquadra (o art. 16 do Decreto alcança
  "títulos ou legendas", o que sugere que sim); representante legal (art. 40) e identificação do
  responsável; se estimativa facial basta para pornografia; o que significa "a cada acesso"; e os
  prazos. O guia da ANPD de 9/12/2026 é citado por terceiros com adaptação até 17/03/2027; não
  consegui ler o PDF. Não tratar isso como licença para abrir antes sem aferição.

Fontes: [Lei 15.211](https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2025/lei/L15211.htm),
[Decreto 12.880](https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2026/decreto/D12880.htm),
[guia da ANPD](https://www.gov.br/anpd/pt-br/centrais-de-conteudo/materiais-educativos-e-publicacoes/guia-mecanismos-de-afericao-de-idade.pdf/@@display-file/file).

## Travas

**Temporárias (saem quando o item correspondente existir):**

| Trava | Sai quando |
| --- | --- |
| Seção recusada em endereço público e em `megagrupos.com` | os itens indispensáveis abaixo estiverem prontos |
| `ADULT_INDEXING_ENABLED` sempre recusado | decisão própria, depois do lançamento |
| Registros fictícios e aviso de desenvolvimento | houver a primeira ficha revisada |
| `communities_adult_only_synthetic` e escopo `adult` proibido no banco | não bloqueiam o MVP, que não usa essas tabelas |

**Indispensáveis (não saem):** aferição verificada, nunca autodeclaração; nada no HTML antes dela;
revisão individual; categorias de risco fechadas; suspensão imediata em denúncia grave; `noindex`
até decisão; separação do catálogo geral; segredos fora do repositório.

## Passos até publicar

1. **Parecer jurídico** sobre as dúvidas acima. Pode correr em paralelo.
2. **Fornecedor de idade** (conta, contrato, chaves de teste). Escrevo o adaptador e o retorno.
   Candidatos encontrados, sem avaliação: Didit, Unico, Yoti. Preços de site de fornecedor, não
   conferidos: cerca de US$ 0,10 por estimativa facial.
3. **Banco:** a Hostinger não oferece PostgreSQL gerenciado nos planos web. Usar um externo
   (por exemplo um projeto novo no Supabase, separado do outro site), com `sslmode=require`,
   e `pnpm adult:reports init`.
4. **Plantão:** quem olha a fila, em quanto tempo, e o e-mail de aviso. Restaurar ficha com motivo
   grave exige uma segunda pessoa; sozinho, ela continua suspensa.
5. **Endereço do visitante:** validar o cabeçalho da Hostinger e definir `ADULT_CLIENT_ADDRESS`.
6. **Páginas:** regras, privacidade da aferição e canal de remoção revisados.
7. **Fichas:** revisar uma a uma. Começar com poucas.
8. Trocar a trava de endereço público por uma conferência dos itens 2 a 5, testar em endereço de
   teste protegido e, com autorização, publicar.

Depois que o PR #45 entrar na `main`: trazer a `main` para este ramo e aplicar `data/blocked.json`
também às fichas adultas.
