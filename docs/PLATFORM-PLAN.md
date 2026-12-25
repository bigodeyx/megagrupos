# Plataforma de comunidades: comparação, lacunas e caminho

Data: 25/12/2026. Referência funcional: TeleGruposBrasil (páginas públicas; o painel dele não é
visível de fora). Nada aqui ativa cadastro, autenticação, painel ou seção adulta.

## 1. Comparação

"Pronto" = no ar. "Base pronta" = existe no código/banco, sem interface ou sem ambiente.

| Funcionalidade | TeleGruposBrasil | MegaGrupos | Situação |
| --- | --- | --- | --- |
| Home, listas, categorias, ficha, busca | sim | sim | Pronto |
| Páginas de grupos e de canais separadas | juntas na prática | sim | Pronto |
| Subcategorias | não visíveis | `categories.parent_id` | Base pronta |
| Ordenar por votos, recentes, acessos | sim | só recentes | Falta |
| Votos, visitas, destaques | sim | não | Falta (exige banco e antiabuso) |
| Blog e guias | sim | não | Falta |
| Sobre, contato, termos, privacidade | parcial (sobre) | sim | Pronto |
| Cadastro pelo visitante | exige conta | `createSubmission` + tabela `submissions` | Base pronta; falta formulário, antiabuso e banco hospedado |
| Imagem da comunidade | sim | não | Falta (armazenamento, reprocessamento, moderação) |
| E-mail de contato privado | - | `submissions.contact`, com expurgo | Base pronta |
| Duplicidades | - | URL única no banco, `already_listed`, importador | Base pronta |
| Aprovar e recusar | sim | `approveSubmissionAs`, `rejectSubmissionAs` | Base pronta; falta interface |
| Publicar, suspender, restaurar, arquivar | - | serviços prontos | Base pronta; falta interface |
| Editar comunidade e categoria | sim | não | Falta (fase S5.7, migration própria) |
| Moderação em massa | - | não | Falta |
| Importação em massa | - | PR 38 | Aguarda merge |
| Metadados SEO por categoria | páginas próprias | coluna `meta_title` | Falta interface |
| Verificação de links | - | registro manual; conferência no importador | Falta rotina periódica |
| Estatísticas | contadores | não | Falta |
| Denúncias | não visível | gerais e graves, duas pessoas, preservação legal | Base pronta; hoje só e-mail |
| Autenticação do administrador | conta | passkey, TOTP, sessões, RBAC | Base pronta; telas não começaram |
| Auditoria | - | cadeia de auditoria verificável | Base pronta |
| Seção +18 | ativa | planejada, desligada | Falta (ver 4) |

Reaproveitável sem reescrever: validação de links, slugs, estados, serviços de envio, moderação e
denúncia, esquema com separação etária, RBAC, auditoria e os componentes visuais atuais.

## 2. O que falta para publicar o cadastro

1. **PostgreSQL hospedado.** O plano Node.js da Hostinger oferece MySQL (a confirmar no painel);
   será preciso um PostgreSQL gerenciado externo ou um VPS, com TLS, backup e restauração testada.
2. **Migrations aplicadas** de forma controlada nesse banco, nunca no build.
3. **Entrada pública isolada.** Hoje um teste de arquitetura proíbe o site público de alcançar
   banco e serviços. O formulário exige uma exceção única e estreita: um papel de banco que só
   consegue criar envios pendentes.
4. **Antiabuso:** verificação no servidor (Cloudflare Turnstile, sem pacote npm), campo isca,
   limite por IP (guardado só como hash, com expiração), checagem de origem, tamanho máximo e
   fila com teto. Sem eles o formulário não vai ao ar.
5. **Privacidade:** e-mail opcional, nunca exibido nem registrado em log, com prazo de expurgo;
   atualizar a política.
6. **Sem imagem na primeira versão.**

## 3. Caminho recomendado

| Etapa | Entrega | Depende de | Estimativa |
| --- | --- | --- | --- |
| A | Catálogo versionado com a importação (agora) | arquivo exportado | dias |
| B | Cadastro com pendências no PostgreSQL; **moderação por comando local**, que aprova e gera o PR do catálogo | banco escolhido, chaves do Turnstile, desenho auditado | 1 a 2 semanas |
| C | Painel: login, filas, aprovar e recusar (S5.1 a S5.3) | auditorias das PRs 34 e 35, custodiante e procedimentos | várias semanas |
| D | Site lendo do PostgreSQL; o arquivo vira reserva | C | 1 a 2 semanas |
| E | Edição, categorias, moderação em massa, SEO, verificação periódica, estatísticas | C e D | várias semanas |
| F | Imagens, votos, destaques, blog | D | a definir |

As estimativas são grosseiras e incluem revisão; não são prazo. A etapa B entrega o cadastro sem
expor nenhuma autenticação na internet. O serviço de aprovação exige um operador autenticado; a
etapa B precisa de um desenho para o comando local que respeite a auditoria, a revisar antes de
implementar.

## 4. Seção adulta (+18)

Base já decidida (`DECISIONS.md`; `STAGE-2-DATABASE-PLAN.md`, seção 16): fica em
`megagrupos.com/adultos/`, desligada e sem indexação. `ADULT_SECTION_ENABLED` e
`ADULT_INDEXING_ENABLED` estão **só na documentação**: nenhum código público as lê. O banco já
separa a faixa etária de categorias e comunidades, e a confirmação de idade da comunidade exige
duas pessoas (`age.confirm`). Publicar comunidade adulta não é permitido pelos serviços atuais.

| Tema | Plano |
| --- | --- |
| Isolamento | Rotas só em `/adultos/**`; consultas, busca, relacionados, sitemap, cache e imagem de compartilhamento separados; nada adulto na área geral |
| Idade | Aferição real atrás de uma interface trocável; "tenho 18 anos" não basta sem parecer (Lei 15.211/2025, Decreto 12.880/2026, ANPD) |
| Publicação | Só envio manual, nunca importação ou aprovação automática; duas pessoas; sem imagens nem miniaturas |
| Proibido | Qualquer conteúdo com menores ou que os sugira, íntimo não consensual, vazado, exploratório ou ilegal |
| Denúncia e remoção | Canal visível em cada ficha; motivos graves suspendem na hora; prazo de resposta; preservação legal sem guardar material ilícito |
| SEO | Começa com `noindex`, fora do sitemap, com rótulo de conteúdo adulto; avaliar o risco de o domínio inteiro ser tratado como explícito |
| Operação | Moderadores e permissões próprios, limites mais estritos, sem scripts de terceiros |

Antes de ligar: parecer jurídico, método de aferição escolhido, moderadores nomeados,
procedimento para material envolvendo menores (denúncia às autoridades), auditoria de segurança e
sua autorização expressa.

## 5. Decisões do proprietário

1. Onde hospedar o PostgreSQL.
2. Começar a etapa B já (cadastro com moderação por comando local) ou esperar o painel.
3. Cadastro aberto com antiabuso, ou exigindo conta.
4. Contratar parecer jurídico para a seção adulta.
