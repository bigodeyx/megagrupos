# Seção +18: caminho mais curto até o lançamento

Situação em 27/12/2026. Não é parecer jurídico.

## Desenho do MVP

| Peça | Como fica | Situação |
| --- | --- | --- |
| Layout, categorias, navegação, busca | páginas em `/adultos` | pronto |
| Comunidades | `data/adult-catalog.json`, revisão individual por entrada | pronto, vazio |
| Idade | Didit (`src/lib/adult/didit.ts`): estimativa facial, documento abaixo de 25 | escrito; **não testado contra o serviço** |
| Denúncias | PostgreSQL externo, logins separados para site e moderador | testado em PostgreSQL local |
| Aviso de denúncia grave | bot do Telegram | escrito; falta criar o bot |
| Moderação | `pnpm adult:reports` (`ADULT-MODERATION.md`) | pronto |
| Cópia de segurança | cifrada, por comando | testada localmente |
| Candidatos à importação | listas privadas em `imports/`, fora do Git | pronto, nada importado |

Sem painel web. Comunidade real só aparece com aferição `verified`, banco, segredo e aviso
configurados; senão a área responde 404. Em endereço público ela continua recusada em qualquer caso.

## Decisão de 28/12/2026: sem verificação facial

O responsável suspendeu a Didit. O código fica, sem configuração. O aviso de maioridade é uma
autodeclaração, que a Lei 15.211/2025 não aceita como verificação: a seção continua fechada ao
público até um parecer definir o que se exige de um diretório de links.

## Condições conferidas pelo código

A trava de endereço público foi trocada por `src/lib/adult/launch.ts`: chave `sk_live_` e fluxo
da Didit, `ADULT_GATE_SECRET` de 32 caracteres, banco com TLS, bot de aviso e ao menos uma
comunidade revisada, além de `ADULT_SECTION_ENABLED=true`. Faltando algo, `/adultos` mostra só a
página de entrada. O código não confere parecer jurídico, contratos nem plantão.

## O que ainda impede o lançamento (28/12/2026)

| # | Impedimento | Quem |
| --- | --- | --- |
| 1 | Verificação de idade: a lei não aceita autodeclaração; falta decidir o método ou obter parecer de que um diretório de links está fora | responsável |
| 2 | Aprovar de 5 a 10 comunidades em `pnpm adult:review` | responsável |
| 3 | Ligar `Enforce SSL on incoming connections` no Supabase (conferido: ainda aceita conexão sem TLS) | responsável |
| 4 | Variáveis no hPanel e validação do cabeçalho de endereço do visitante | responsável, depois eu |

Recomendado: contrato com o fornecedor de aferição, regras e privacidade revisadas, e uma segunda
pessoa na moderação (restaurar uma ficha suspensa por motivo grave exige dois nomes).

Conferido em 28/12/2026: denúncia de teste pela página gravada no Supabase, ficha suspensa, aviso
enviado ao Telegram, denúncia encerrada e cópia cifrada gerada; 712 testes de integração em um
PostgreSQL temporário.

### Alternativa sem selfie (pesquisa de 29/12/2026)

O guia da ANPD de 9/12/2026 exige, para pornografia, verificação de alta confiabilidade (documento
oficial ou credencial digital verificável) e recusa autodeclaração, inclusive CPF apenas digitado.
Prazo de adaptação citado pela ANPD: 17/03/2027. Não encontrei opção pronta, reutilizável, sem
selfie e confirmada para este caso:

| Opção | O que achei |
| --- | --- |
| Atributo de idade pelo gov.br | não achei disponível para sites privados; a imprensa cita testes no começo de 2027 |
| AgeKey / OpenAge | credencial reutilizável (chave de acesso). Criar por documento inclui selfie na documentação lida; o método por CPF não comprova o titular. Preço e aceitação de conteúdo adulto não informados |
| Didit só com documento | a documentação mostra o fluxo só de documento, US$ 0,15 por verificação em fluxo; não testado por nós; sem conferir o rosto, documento de outra pessoa passa |
| APIs de consulta de CPF | equivalem a autodeclaração: não servem |

Próximo passo: criar o fluxo só de documento no ambiente de testes (`ADULT-SETUP.md`) e levar ao
advogado se ele atende sem comprovação do titular. A credencial reutilizável da Didit exige conferir
o rosto a cada reuso, por isso fica fora. Os termos comerciais deles não citam conteúdo adulto:
confirmar por escrito. Fontes:
[fluxos](https://docs.didit.me/console/workflows), [preços](https://docs.didit.me/getting-started/pricing),
[termos](https://didit.me/terms/business/),
[ANPD](https://www.gov.br/anpd/pt-br/assuntos/noticias/anpd-publica-guia-sobre-mecanismos-de-afericao-de-idade-e-estende-prazo-para-plataformas-se-adaptarem-a-implantacao-dessas-solucoes),
[OpenAge](https://docs.ageapi.org/verification-methods),
[Didit](https://didit.me/pt-BR/blog/brazil-digital-eca-age-verification/),
[JOTA](https://www.jota.info/executivo/com-ou-sem-ministerio-digital-tera-maior-centralidade-no-lula-4-diz-secretario-do-mgi).

## Publicar na Hostinger

Passo a passo e variáveis: `ADULT-HOSTINGER.md`.

## Cobertura de testes

Coberto: regras de ativação e separação; quem conta como adulto; sessão, exclusão e falhas do
fornecedor (com serviço simulado); revisão das entradas; denúncias, limites, concorrência, histórico
e permissões no PostgreSQL; aviso; cópia cifrada; páginas no navegador sem JavaScript com a
declaração. **Não coberto:** a Didit de verdade; o botão e o retorno da aferição no navegador; o
banco hospedado e o TLS dele; o envio real do Telegram; o cabeçalho da Hostinger.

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
  consegui ler o PDF na primeira consulta (lido depois; ver acima). Não tratar isso como licença para abrir antes sem aferição.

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

## Configurar a Didit

Passo a passo das três contas: `ADULT-SETUP.md`.

No ambiente de testes (chave `sk_test_`, gratuito, não verifica ninguém de verdade): fluxo com prova
de vida e estimativa de idade, mínimo 18, pedindo documento quando a estimativa ficar abaixo de 25
(o site recusa estimativa menor que isso sem documento); retenção no menor prazo; região e contrato
revisados. O site pede a exclusão da sessão logo após ler a decisão.

## Lista de candidatos

`pnpm adult:migrate` monta `imports/adult-base.json` com todos os registros adultos da exportação,
separando problema técnico, link inativo, duplicata e quarentena. `pnpm adult:review` abre, só neste computador (`http://127.0.0.1:3140`), uma tela com uma
comunidade por vez; aprovar exige os seis itens e o nome do revisor, e não há aprovação em lote.
`pnpm adult:import` grava as aprovadas em `data/adult-catalog.json`. O repositório é público: envie esse arquivo apenas perto da publicação.

A triagem por palavras erra nos dois sentidos: estar entre as pendentes não quer dizer que é seguro.

## Banco externo

Usar um projeto separado do outro site, no Brasil se disponível, com `sslmode=verify-full` e o
certificado do provedor se ele não for de uma autoridade conhecida. Conferir o plano: cópias
automáticas podem não estar incluídas; por isso há o comando próprio.
