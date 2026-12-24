# Registro de decisões
- Confirmado pelo proprietário: projeto independente MegaGrupos, design minimalista, grupos e canais, SEO e velocidade prioritários, desenvolvimento com Claude e ChatGPT via GitHub.
- Proposto: Next.js, TypeScript, PostgreSQL, Drizzle, busca PostgreSQL inicial. Validar versões e compatibilidade no bootstrap.
- Pendente: hospedagem, orçamento, autenticação, domínio registrado, política editorial detalhada e método autorizado de verificação.
- Repositório identificado como público: não inserir segredos ou dados privados; proprietário decide visibilidade.

## Bootstrap (branch feat/bootstrap)
Decisões aprovadas pelo proprietário (com revisão do ChatGPT):
- Stack: Next.js App Router, TypeScript strict, pnpm, Tailwind CSS, ESLint, Prettier, Vitest, Playwright, PostgreSQL + Drizzle (Drizzle e banco ficam para a etapa 2). Pasta `src/`; código em inglês, interface pública em pt-BR.
- Redis, Typesense e Elasticsearch não entram agora; reavaliar com métricas reais.
- Docker e PostgreSQL local adiados até a etapa de banco. O bootstrap não depende de banco.
- Título provisório da home: "Grupos Telegram | Encontre Grupos e Canais — MegaGrupos". Não usar "Atualizados" até existir mecanismo real de atualização e verificação.
- CSP adiada para a etapa de segurança (sugestão: iniciar em `Content-Security-Policy-Report-Only` com nonces por requisição, depois endurecer).
- Metas de CWV (LCP ≤ 2,5 s, INP ≤ 200 ms, CLS ≤ 0,1, PageSpeed mobile > 95) são objetivos, não resultados medidos.

Decisões técnicas tomadas na implementação:
- Indexação controlada por `SITE_INDEXING_ENABLED` (padrão desabilitado, só `true` habilita), nunca por `NODE_ENV`. Desabilitada: `noindex, nofollow` no HTML e em `X-Robots-Tag`, `robots.txt` com `Disallow: /` e sitemap vazio. Habilitada: exige `NEXT_PUBLIC_SITE_URL` https. Valores lidos no build (páginas estáticas); trocar o modo exige novo build.
- `robots.txt` bloqueia tudo em ambientes não públicos como defesa adicional; o controle real é autenticação mais `noindex`. Em produção, páginas a remover do índice devem usar `noindex` sem bloqueio no robots.
- TypeScript fixado em 5.9.3: `eslint-config-next` 16.5.3 exige `typescript <6.1`. ESLint 9.39.5 (a v10 foi evitada por risco de incompatibilidade com plugins do config Next; o pacote 9.x consta como deprecated no npm, reavaliar a migração). `@types/node` na linha 22, igual ao runtime.
- pnpm 11.29.1: o pnpm 12 não executa com o corepack 0.31 do ambiente local.
- Fontes: pilha de fontes do sistema, sem `next/font/google`, para o build ser reproduzível no CI sem acesso a rede externa.
- Sem JSON-LD no bootstrap: nenhum dado estruturado verdadeiro e útil a emitir ainda. Sitemap simples (somente a home) e, quando houver catálogo, evoluir para sitemaps segmentados.
- Sem Drizzle, Zod ou helpers sem uso imediato.
- Node local 22.14.0 está desatualizado (versão atual da linha 22: 22.24.0, com várias versões de segurança desde então). Recomendado atualizar para a última 22.x; o projeto aceita `>=22.12.0`.

## Ajustes após a revisão do PR #1
- Proteção contra indexação acidental: com `SITE_INDEXING_ENABLED=true` o build falha se a URL não for https, se o host for localhost, IP, nome sem ponto ou contiver rótulo de ambiente não público (dev, staging, test, qa, preview, sandbox, homolog, local, internal). É salvaguarda de melhor esforço pelo nome do host, não substitui autenticação do staging nem o noindex; o comportamento de produção (https com domínio público e a variável igual a `true`) não mudou. `next.config.ts` passou a reutilizar `isIndexingEnabled` de `src/lib/site.ts`. Há testes unitários da regra e do `.env.example` (indexação desabilitada por padrão).
- GitHub Actions fixadas por SHA de commit verificado nos repositórios oficiais (checkout v4.4.0, setup-node v4.4.0, upload-artifact v4.6.2). Atualizar por PR, conferindo o SHA da tag.
- `pnpm validate` agora é um script Node que usa o gerenciador que o iniciou, funcionando no Windows sem `corepack enable`.
- README atualizado: estado do projeto e instruções para Windows/PowerShell.

## Estado após o bootstrap
- PR #1 (feat/bootstrap) integrado na main com merge commit (cb69c15), preservando os commits; CI da main verde. Testes: 28 unitários e 10 E2E.
- Próxima etapa: banco de dados (roadmap 2). Aguarda aprovação do plano técnico; Docker/PostgreSQL ainda não instalados.

## Decisão estratégica: base de comunidades do zero
- O MegaGrupos será desenvolvido integralmente do zero, incluindo a sua base de comunidades. **Não haverá importação ou migração de dados do TeleGruposBrasil.** Os dois projetos permanecem independentes. Decisão do proprietário.
- Efeitos: sem scripts, tabelas ou campos de importação; sem deduplicação contra outro projeto; comunidades reais entram por submissão ou curadoria própria, com moderação; seeds apenas sintéticos e marcados, nunca publicados. Detalhes em `docs/STAGE-2-DATABASE-PLAN.md` (seção 0). Esta decisão reforça e supera a regra de `docs/DATABASE.md` sobre importação automática.

## Requisitos adicionais da etapa 2 (proposta, aguardando revisão)
- Categorias e subcategorias dinâmicas, comunidade em várias categorias, categoria Adultos (+18) com estrutura dedicada, classificação etária independente da categoria, separação adulto/geral, slugs estáveis, metadados por categoria e páginas por tipo preparadas. Detalhes e pontos de decisão em `docs/STAGE-2-DATABASE-PLAN.md` (seção 16). Nada implementado.
- Proposta de segurança: a seção adulta nasce desligada (`ADULT_SECTION_ENABLED=false`) e sem indexação (`ADULT_INDEXING_ENABLED=false`), até revisão jurídica (Lei 15.211/2025, Decreto 12.880/2026, orientações da ANPD) e decisão do proprietário.

## Decisão definitiva: Adultos (+18) no domínio principal
- A categoria Adultos (+18) permanece dentro de megagrupos.com, no espaço /adultos/. **Sem domínio separado e sem subdomínio.** Decisão do proprietário.
- Faz parte do planejamento permanente do MegaGrupos. A ativação pública permanece condicionada a conformidade jurídica, aferição etária adequada e moderação (`ADULT_SECTION_ENABLED=false` até lá).
- A separação técnica é mantida no banco, nas consultas, nas rotas, nos caches e nas políticas de segurança e indexação. Riscos de SafeSearch (classificação do domínio inteiro, rótulo indevido, vazamento, reputação) e mitigações registrados em `docs/STAGE-2-DATABASE-PLAN.md`, seção 16.13. Os demais ajustes do plano no PR #3 foram preservados.

## Integração do plano da etapa 2 e pendências
- PR #3 integrado na main (merge commit dca2d73); plano técnico da etapa 2 aprovado, incluindo Adultos (+18) em megagrupos.com/adultos/ sem domínio ou subdomínio separado. CI da main verde.
- `ADULT_SECTION_ENABLED=false` e `ADULT_INDEXING_ENABLED=false` permanecem como padrão; as variáveis ainda não existem no código.
- Pendências registradas: (1) consolidar as referências jurídicas (Lei 15.211/2025, Decreto 12.880/2026, ANPD, regras do Telegram) com assessoria jurídica; (2) validar durante a implementação as restrições do banco (FKs compostas deferíveis, colunas geradas com unaccent, índices parciais, drizzle-kit com SQL customizado, formato de username do Telegram); (3) reconfirmar preços e requisitos de provedores antes da etapa 8.
- Próxima entrega proposta: `docs/STAGE-2-DELIVERY-1-PLAN.md` (PostgreSQL local, conexão Drizzle e testes de integração), aguardando autorização.

## Etapa 2, entrega 1: fundação do banco (branch feat/db-foundation)
- PostgreSQL 17 local (winget `PostgreSQL.PostgreSQL.17`, instalador oficial EDB); Drizzle `drizzle-orm@0.45.4` e `drizzle-kit@0.31.11`, `pg@8.23.1`, `@types/pg@8.23.1` (versões exatas). Sem `dotenv` (usa `process.loadEnvFile`), sem `tsx` (scripts TypeScript com `node --experimental-strip-types`; `erasableSyntaxOnly` e `allowImportingTsExtensions` no tsconfig).
- Guarda: hosts não locais são recusados salvo `DATABASE_ALLOW_REMOTE=true`. Testes de migrations usam bancos `megagrupos_test_<16 hex>` e uma verificação de nome impede criar ou remover qualquer outro banco.
- Migration `0000_extensions` (pg_trgm, unaccent); nenhuma tabela de domínio. Migrations nunca rodam no build nem no start.
- Script de build do esbuild (dependência do drizzle-kit) negado explicitamente em pnpm-workspace.yaml (`allowBuilds`), pois o pnpm 11 falha a instalação se não for permitido nem negado; o drizzle-kit funciona sem ele.

## Ajustes após a revisão do PR #5
- `db:ping` falha (erro e código de saída 1) quando `listen_addresses` não é somente local (`localhost`, `127.0.0.1`, `::1`); a regra é a função testada `isLocalOnlyListenAddresses`. O CI não executa `db:ping`, pois o serviço de teste escuta em `*`.
- Limpeza dos bancos descartáveis: `drop()` idempotente que encerra todos os pools, remove o banco criado e reporta todas as falhas; falha parcial na criação limpa o que foi aberto; um banco só é removido se foi criado pela própria chamada (SQLSTATE 42P04 de nome já existente nunca leva a `DROP`). Nomes protegidos (`megagrupos_dev`, `postgres`, `template0`, `template1`) e o banco da URL de conexão são sempre recusados.
- Causa de uma falha intermitente encontrada ao testar: `DROP DATABASE ... WITH (FORCE)` recebia "permissão negada para terminar o processo" (SQLSTATE 42501) quando um processo de autovacuum, de propriedade do superusuário, se conectava ao banco novo. A remoção passou a usar `DROP DATABASE` sem FORCE, com nova tentativa curta para 55006 e 42501. Resultado: 15 execuções seguidas da suíte de integração sem falhas e sem bancos sobrando.
- Testes de migration independentes da ordem: cada teste usa seu próprio banco descartável.

## Entrega 1 da etapa 2 concluída (2026-12-19)
- PR #5 integrado na `main` por merge commit `380dea3` (head `a759ef1`); CI da `main` verde.
- Entregue: PostgreSQL 17 local só em `localhost`, Drizzle, migration `0000_extensions` (pg_trgm, unaccent), bancos descartáveis protegidos, `db:ping` com falha para configuração insegura e CI com `postgres:17`.
- Seção adulta continua desativada; nenhuma tabela de domínio, nenhum dado importado.
- Próximo: plano da entrega 2 em `docs/STAGE-2-DELIVERY-2-PLAN.md`, aguardando revisão.

## Revisão do plano da entrega 2 (PR #6)
- Sintéticos nunca publicados; adulto real impedido; exatamente uma categoria principal e `age_rating_reviewed_at` para publicar, com bloqueio de linha para concorrência; slugs vivos e históricos nunca colidem (advisory lock + `UNIQUE`).
- Username comum: 5 a 32 caracteres de a-z, 0-9 e `_` (fontes oficiais do Telegram); demais regras não são oficiais e não vão para o banco. Colecionáveis distinguidos no plano, não inferidos pelo tamanho.
- Testes de EXPLAIN com massa reproduzível e critérios mensuráveis, sem rejeitar `Seq Scan` por padrão.

## Entrega 2a: núcleo do catálogo (PR separado)
- Tabelas `communities`, `categories` e `community_categories` (migration `0001_catalog_core`, só aditiva). Sem rotas, interface, dados reais ou seeds.
- Travas no banco: adulto real impossível (`age_rating <> 'adult' OR is_synthetic`); sintético nunca publicado; publicar exige `published_at` e `age_rating_reviewed_at`; subcategoria herda o escopo etário do pai; vínculo comunidade-categoria só dentro do mesmo escopo (FKs compostas).
- **Ainda não garantido (PR 2b):** exatamente uma categoria principal para comunidade publicada, FKs adiáveis (reclassificar na mesma transação), `updated_at` por trigger, profundidade máxima de categorias, `moderation_events`, `slug_redirects` e unicidade entre slugs vivos e históricos. Nenhuma publicação pública pode ser ativada antes do PR 2b.
- Os testes encontraram um defeito real de CHECK: a regra de contagem de membros aceitava origem e data sem contagem, porque `NULL >= 0` não reprova um CHECK. Corrigido com `IS NOT NULL` explícito.

## Entrega 2a concluída (2026-12-19)
- PR #7 integrado na `main` por merge commit `3016e37` (head `2019f6f`); CI da `main` verde.
- Entregue: `communities`, `categories` e `community_categories` (migration `0001_catalog_core`), com travas de adulto real e de sintético publicado. Segue desativado: cadastro, publicação pública e seção Adultos.
- Próximo: PR 2b (integridade avançada, moderação e redirects), em `feat/catalog-integrity`.

## Entrega 2b: integridade avançada (PR separado)
- Migrations `0002_moderation_and_redirects` (gerada) e `0003_catalog_integrity` (SQL revisado, só aditivo). Sem rotas, interface, cadastro, publicação pública, dados reais ou seção Adultos.
- Chaves compostas de `community_categories` agora `DEFERRABLE INITIALLY DEFERRED`: reclassificar e trocar categorias na mesma transação; sem a troca, o commit falha (23503). A trava de adulto real continua valendo mesmo numa troca coerente.
- Comunidade publicada tem exatamente uma categoria principal: *constraint triggers* deferidos que travam a linha da comunidade (`FOR UPDATE`) antes de contar. Testado com conexões reais e coordenação por `pg_stat_activity`. Prova de sensibilidade: sem os bloqueios, 4 dos testes de concorrência falham.
- `updated_at` por trigger (só muda se a linha mudou; não pode ser forjado). Categorias com no máximo dois níveis, serializadas por um bloqueio consultivo global.
- `moderation_events` e `slug_redirects` são append-only (UPDATE, DELETE e TRUNCATE falham, SQLSTATE 23001) e RESTRICT bloqueia apagar quem tem histórico. `actor_id` ainda sem FK (usuários vêm na etapa de admin).
- Slugs: renomear grava o slug antigo automaticamente; slug histórico nunca é reutilizado, nem pelo próprio dono; comunidades e categorias têm espaços de slug separados. Colisões vivo×histórico são serializadas por bloqueio consultivo por (tipo, slug).
- Limites conhecidos: um superusuário pode desabilitar triggers (a restrição por privilégios do papel da aplicação fica para a etapa de segurança); colisão de hash de 64 bits do bloqueio apenas serializa, sem afetar a correção; deadlocks entre renomeações cruzadas são resolvidos pelo PostgreSQL (uma transação falha e pode ser repetida).
- Nenhuma funcionalidade pública de publicação deve ser ativada antes da revisão deste PR.

## Entrega 2b concluída (2026-12-19)
- PR #8 integrado na `main` por merge commit `6795d80` (head `4dec8d1`). Entregue: chaves compostas adiáveis, exatamente uma categoria principal sob concorrência, `updated_at` e profundidade por trigger, `moderation_events` e `slug_redirects` append-only e proteção contra colisão entre slugs vivos e históricos.
- Pendências obrigatórias para as próximas etapas (revisão do ChatGPT):
  1. A resolução de `slug_redirects` deve verificar o escopo etário atual da entidade e nunca redirecionar URL geral para conteúdo adulto.
  2. Antes de habilitar qualquer função de moderação: autenticação, RBAC e identificação confiável do moderador (`actor_id` nulo só nesta etapa estrutural).
  3. Na etapa de segurança: restringir os privilégios de `megagrupos_app` e impedir que a aplicação altere ou desabilite triggers e estruturas.
- Próximo: plano da entrega 3 em `docs/STAGE-2-DELIVERY-3-PLAN.md`, aguardando revisão.

## Revisão do plano da entrega 3 (PR #9)
- Testes de URL em duas camadas: o normalizador decide sobre a entrada original; os `CHECK` do banco só validam valores já normalizados. Nem toda entrada rejeitada viola um `CHECK`.
- Serviços da 3c inacessíveis por rotas; nenhuma decisão real de moderação ou de classificação etária antes de autenticação, RBAC e responsável identificado. `age_rating_reviewed_at` sozinho não comprova revisão humana.
- Eventos de moderação obrigatórios e correspondentes (ação, entidade, valor anterior e novo, mesma transação via `txid`), uma mudança de estado por comunidade por transação; testes de ausência, evento incorreto, genérico e concorrência.
- Retenção: 90 dias é proposta provisória, pendente de análise jurídica; três políticas separadas (contato de submissor, contato de denunciante, evidências de apuração) e `legal_hold` para denúncias graves, que exigem procedimento específico antes de operação pública.
- Links do Telegram: aceitar só links públicos por username é decisão de produto; convites privados, mensagens e `/s/` ficam fora da v1 por política, não por invalidade. Comuns e colecionáveis permanecem distintos.
- Adultos (+18) segue exclusivamente em megagrupos.com/adultos/, desativado; P1, P2 e P3 preservadas.

## Eventos obrigatórios de moderação: desenho final do plano (PR #9)
- O índice único parcial por (comunidade, txid) não garantia uma mudança por transação. Substituído por uma tabela auxiliar transitória `community_change_pending` (`UNIQUE (community_id, kind)`): cada mudança real de `status` ou `age_rating` cria um pendente; exatamente um evento o consome (ação, entidade, valores correspondentes); no commit o pendente deve estar consumido e é apagado. Mudança seguida de reversão, segunda mudança e evento reaproveitado são recusados; rollback não deixa resíduo. Implementação só no PR 3b; nada foi implementado ainda.

## Validação experimental do mecanismo de eventos obrigatórios (PR #9)
- Experimento descartável (banco `megagrupos_test_*`, script apagado, `megagrupos_dev` idêntico antes e depois): 37 de 37 verificações aprovadas para `community_change_pending` (mudança com evento, sem evento, evento sem mudança, valores incorretos, duas mudanças e reversão na mesma transação, tipos diferentes, rollback, tabela vazia após commit, concorrência com conexões reais e comportamento do constraint trigger deferido sobre a própria linha).
- Correção de desenho: sob concorrência com o mesmo destino, o `UPDATE` da perdedora vira no-op e o evento dela é recusado (não "falha pela tabela de transições"). Falta testar `REPEATABLE READ`/`SERIALIZABLE` (erro `40001`) no PR 3b. Nada foi implementado.

## Planejamento da entrega 3 concluído (2026-12-19)
- PR #9 integrado na `main` por merge commit `5e8f989` (head `3b0588f`); CI da `main` verde. O plano da entrega 3 (`docs/STAGE-2-DELIVERY-3-PLAN.md`) está aprovado, com o mecanismo `community_change_pending` validado em experimento descartável (37 de 37 verificações).

## Entrega 3a: domínio puro (PR separado)
- `src/domain/`: `normalizeTelegramUrl` (erros tipados; `invalid` ou `outside_policy`), `generateSlug`/`slugCandidates`, tabelas de transição como dados (`states.ts`) e `resolveSlug` com isolamento entre escopos general/adult. Sem banco, sem rede, sem dependências novas e sem tabelas ou migrations.
- Testes de arquitetura: nenhuma rota, ação de servidor, middleware, `proxy`, instrumentação ou `next.config` alcança `src/domain`, `src/services` ou `src/db` (grafo de importações, direto ou transitivo, com detector validado por projetos sintéticos); regra de ESLint como segunda camada em `src/app`. A camada de domínio é verificada como pura (só irmãos e dois arquivos de dados, sem `node:` nem I/O).
- Revisões feitas pelos próprios testes: `tg://resolve?domain=` decodificava `%xx` e `+` silenciosamente (agora lê a consulta bruta e rejeita `%`); espaço interno virava `%20` e era classificado como codificação (agora `INVALID_CHARACTERS`).
- O `community_change_pending` continua só no plano; entra no PR 3b com testes permanentes no PostgreSQL real.

## Entrega 3a concluída (2026-12-19)
- PR #10 integrado na `main` por merge commit `980b152` (head `95d9bb4`); CI da `main` verde. Domínio puro em `src/domain/` (URLs, slugs, tabelas de estado, resolução de slug por escopo) e testes de arquitetura. `tg://resolve` aceita somente o parâmetro `domain`.

## Entrega 3b: submissões, denúncias, verificação e eventos obrigatórios (PR separado)
- Migrations aditivas `0004_submissions_reports_verification` (gerada) e `0005_workflow_integrity` (SQL revisado). Nenhum dado, tabela ou coluna existente foi apagado ou reescrito.
- Tabelas novas: `submissions`, `submission_categories`, `reports`, `verification_logs` e a transitória `community_change_pending`. Sem rotas, serviços (3c), interfaces, cadastro, moderação pública ou Adultos (+18).
- Transições impostas pelo banco para comunidades (que antes não eram restritas), submissões e denúncias, cruzadas nos testes, par a par, com as tabelas TypeScript da 3a. Terminais imutáveis, exceto a limpeza do contato.
- Eventos obrigatórios (seção 14.3 do plano): cada mudança real de `status` ou `age_rating` de uma comunidade cria um registro pendente por trigger; exatamente um evento de `moderation_events`, inserido depois na mesma transação, o consome e precisa corresponder em ação, comunidade, valor anterior e novo. Sem evento, o commit falha. Testes de concorrência com conexões reais (inclusive `REPEATABLE READ`, erro `40001`) e 15 corridas repetidas.
- Escolhas de implementação além do texto do plano, todas restritivas: (1) submissões nascem `received` e denúncias `open` (trigger); (2) a aprovação de uma submissão exige uma comunidade com o mesmo link normalizado; (3) `reports.reporter_contact_purged_at` espelha `submissions.contact_purged_at`; (4) o `legal_hold` de uma denúncia não pode ser liberado pelo banco nesta etapa, e uma denúncia sob retenção legal nunca tem o contato apagado; (5) a tabela pendente só aceita escrita feita por outros triggers (`pg_trigger_depth() >= 2`), o que impede escrita direta por um cliente comum, mas não por um superusuário (pendência P3); (6) eventos de categoria e as ações `change_slug`, `move_category` e `confirm_age_rating` continuam fora do mecanismo.
- Testes antigos que mudavam `status` ou `age_rating` passaram a fazer a mudança e o evento em um único comando (`WITH ... UPDATE ... INSERT`); eventos genéricos usam `confirm_age_rating`. Nenhuma asserção foi enfraquecida.
- Retenção: `purge_submission_contacts` e `purge_reporter_contacts` existem e são testadas, mas nada as agenda; os prazos continuam propostas sujeitas à análise jurídica. Evidências e histórico nunca são apagados por rotina.
- Pendências P1, P2 e P3 permanecem: nenhuma decisão real de moderação antes de autenticação, RBAC e responsável identificável; restrição dos privilégios de `megagrupos_app` e proteção contra alteração de triggers na etapa de segurança.

## Correção do mecanismo de eventos obrigatórios (revisão do PR #11)
- O ChatGPT apontou, e um teste real confirmou, que `SET CONSTRAINTS ALL IMMEDIATE` seguido de `DEFERRED` permitia uma segunda mudança da mesma comunidade na mesma transação, porque o gatilho adiado apagava o registro que garante a unicidade por transação.
- Correção: o registro ganhou `txid`, nada o apaga dentro da transação e o gatilho adiado só verifica. A tabela agora retém, inerte, o último registro correspondido de cada comunidade e tipo até a próxima mudança; a garantia é "nenhum registro aguardando evento fora de uma transação". Detalhes na seção 14.3.2 do plano. Mudou a migration 0005 (ainda não integrada nem aplicada fora de bancos descartáveis), a 0004 gerada e o schema Drizzle; nenhum teste foi removido ou enfraquecido (os 253 anteriores permanecem; 265 no total).

## Entrega 3b concluída (2026-12-19)
- PR #11 integrado na `main` por merge commit `8df63ed` (head `baf8e75`); CI da `main` verde. Migrations 0004 e 0005, transições e eventos obrigatórios por banco, com a correção do contorno por `SET CONSTRAINTS` (seção 14.3.2 do plano).

## Entrega 3c: serviços internos (PR separado)
- `src/services/`: `createSubmission`, `approveSubmission`, `rejectSubmission`, `markDuplicate`, `markSpam`, `createReport`, `resolveReport`, `recordVerification` e `findBySlug`. Cada função recebe o `Pool`, abre a própria transação, devolve um resultado tipado (`{ ok, value | error }`, com códigos de erro estáveis) e repete a transação em `40001` e `40P01`. O ator é um parâmetro reservado, sempre `null` (P2).
- **Nada é exposto:** nenhuma rota, formulário, ação de servidor ou interface; os serviços só são exercitados por testes. Os testes de arquitetura (grafo de importações e regra de ESLint) continuam impedindo que `src/app`, `middleware`, `proxy` ou `instrumentation` alcancem `src/services`, `src/domain` ou `src/db`, e agora também limitam o que os serviços podem importar (só os próprios módulos, o domínio puro, constantes e tipos do `pg`).
- Escolhas desta entrega: (1) a aprovação cria a comunidade sempre como `pending`, com a classificação definida por quem aprova (nunca copiada da proposta), sem `age_rating_reviewed_at` e sem publicar; o evento registrado é `move_category` (categoria principal), porque a criação não é mudança de estado e `confirm_age_rating` só terá valor com autor identificado (seção 14.2); (2) se o link ganhar uma comunidade antes da aprovação, a submissão é marcada `duplicate` e o serviço responde `already_listed`; (3) comunidade adulta real continua impossível, e uma sintética pode ser criada e nunca publicada; (4) uma verificação por formato (`format_check`) nunca registra `active`, porque o formato não prova que o grupo existe; (5) `resolveReport` com `actioned` pode suspender a comunidade publicada na mesma transação, com o evento obrigatório, e desfaz tudo se ela não estiver publicada; (6) `findBySlug` consulta slug vivo e histórico num único comando e delega a decisão ao `resolveSlug` (P1): entidade de outro escopo etário é sempre `not_found`, nunca redirecionamento nem `gone`.
- Nenhum dado real, nenhuma rota, cadastro público, moderação, denúncia pública ou Adultos (+18).

## Pendência para a etapa de segurança: mecanismo de `txid`
- Revisar o mecanismo de `community_change_pending` (que usa `txid_current()`) **depois de restaurações de backup, trocas de cluster e procedimentos de manutenção do banco** (por exemplo `pg_dump`/`pg_restore`, `VACUUM FREEZE`, réplicas promovidas, `pg_resetwal`): um `txid` repetido só poderia causar recusa indevida, nunca aceitação indevida, mas isso precisa ser verificado e coberto por um teste do procedimento de restauração. Junto com P1, P2 e P3.

## Correções da revisão do PR #12
- `recordVerification.appliedToCommunity` passou a refletir o que o banco **aplicou**: a comunidade é travada (`FOR UPDATE`) antes da inserção, `last_verified_at` é lido antes e depois (como texto, preservando microssegundos) e a resposta é "mudou". Um empate de `checkedAt` (mesmo ou outro `outcome`) é registrado no histórico, mas não aplicado, e responde `false`; verificações simultâneas com o mesmo instante têm exatamente uma aplicada. Nenhuma migration; o histórico continua append-only.
- Contrato de `inTransaction` documentado e testado: um callback que **retorna** um resultado de falha confirma a transação (intencional: é o caminho em que `approveSubmission` marca a submissão como `duplicate` e responde `already_listed`); um `Abort` desfaz e devolve a falha tipada; qualquer outro erro desfaz e é relançado; `40001` e `40P01` são repetidos.

## Entrega 3c concluída (2026-12-19)
- PR #12 integrado na `main` por merge commit `6e07da4` (head `68963f4`, aprovado após a correção de `appliedToCommunity` e a documentação do contrato de `inTransaction`); CI da `main` verde. Serviços internos em `src/services/`, sem rotas, formulários ou interfaces; ator sempre `null`.
- Próxima etapa: **planejamento de segurança**, somente documental, em `docs/STAGE-5-SECURITY-PLAN.md` (autenticação e sessões, RBAC e identidade do moderador, privilégios mínimos do PostgreSQL, proteção de triggers e funções, autoria verificável, revisão do `txid` após restauração, liberação gradual e preservação do isolamento geral/adulto). Nada foi implementado; as decisões D1 a D8 do plano dependem do proprietário.

## Ajustes do plano de segurança (revisão do PR #13)
- **Ator não falsificável:** `set_config`/`current_setting` não prova identidade. As funções `SECURITY DEFINER` validam, no banco, sessão (hash do token), usuário ativo, papel, escopo, permissão e reautenticação, e derivam `actor_id`/`actor_role`; nenhum parâmetro do chamador os define. A regra vale independentemente de `MODERATION_ENABLED`; eventos estruturais (`actor_kind = 'structural'`) ficam distinguíveis e nunca contam como decisão real. Testes de falsificação planejados.
- **`legal_hold`:** atribuído por trigger `BEFORE INSERT` (sem `SECURITY DEFINER`), ignorando o valor do cliente; o `CHECK` e o bloqueio de liberação permanecem.
- **Restauração:** `DELETE` direto em `community_change_pending` segue recusado pelo guarda; a limpeza de manutenção é `TRUNCATE` pelo dono com a aplicação desligada, após provar `matched = true` em todas as linhas e comprovar que `moderation_events` (e demais históricos) não mudam; testada em banco descartável.
- **Propriedade:** `megagrupos_migrator` é dono do esquema; `megagrupos_definer` (`NOLOGIN`) só das funções `SECURITY DEFINER`; a aplicação não é dona de nada nem pode alterar objetos. Somente documentação; nada implementado, nenhum banco existente alterado.

## Conclusão do planejamento de segurança e início da S1
- PR #13 integrado na `main` por merge commit `463a075` (head `ee198cb`); CI da `main` verde. `docs/STAGE-5-SECURITY-PLAN.md` é o plano aprovado.
- **S1 (PR separado, branch `feat/db-privileges`):** migration `0006`, `db:verify-integrity`, manifesto `db/schema-manifest.json`, `db:roles`, testes com logins reais. Decisões: (1) papéis da aplicação `NOLOGIN` na migration, login habilitado fora do repositório; (2) papéis são do cluster e a migration os cria só se o executor puder, senão exige `pnpm db:roles`; (3) `app_admin` não recebe escrita nem `EXECUTE`: as entradas de moderação existem, pertencem ao definer, não têm `EXECUTE` para ninguém e recusam sempre; (4) `legal_hold` por trigger; (5) `createReport` deixou de enviar `legal_hold`; (6) `TEMPORARY` revogado de `PUBLIC` no banco; (7) o manifesto grava o dono como `OWNER`.
- **Correção após auditoria do PR #14:** removidos todos os grants diretos de `app_public` em `submissions`, `submission_categories` e `reports` (o `INSERT` revelava a existência de comunidades adultas, sintéticas ou não publicadas e de categorias ocultas por chaves estrangeiras; os `SELECT` de colunas permitiam enumerar ids e estados). Os dois papéis da aplicação só leem as quatro visões públicas. Submissões e denúncias ficam bloqueadas até as funções seguras da S6. Mantidos: visões, isolamento P1 e trigger de `legal_hold`.
- Fora da S1, mantido: S2 a S4 (autenticação, RBAC, autoria), rotas, formulários, submissões e denúncias públicas, Adultos (+18), dados reais e deploy. Nenhum banco existente foi alterado; a migration só foi aplicada a bancos descartáveis.

## Conclusão da S1 (PR #14)

- **PR #14 integrado** por merge commit `fab413a` (head aprovado `69655cf`; CI de `validate` e `integration` verde; CI da `main` verde após o merge).
- Entregue: papéis `megagrupos_app_public`, `megagrupos_app_admin` e `megagrupos_definer`; quatro visões públicas; nenhum grant direto da aplicação em `submissions`, `submission_categories` e `reports`; `legal_hold` automático por trigger; entradas de moderação que recusam sempre; `db:verify-integrity` e manifesto; testes com papéis reais.
- Próximo passo: S2 (usuários, sessões, MFA). Antes de implementar, a proposta técnica em `docs/STAGE-5-S2-PROPOSAL.md` aguarda decisão do proprietário (D1, D2, D4). Nenhuma dependência foi instalada.
- **S2, revisão do ChatGPT (PR #15):** D1 aprovada em princípio (opção A); D2 aprovada (30 min, 8 h, 10 min); D4 exige procedimento fora de banda, dois responsáveis distintos e conta de emergência protegida (identidades a definir pelo proprietário antes da ativação). O **verificador separado** (`megagrupos_auth_verifier`) passa a ser obrigatório no desenho: só ele verifica WebAuthn e emite sessões; a aplicação principal valida e revoga a própria sessão, mas não cria nem eleva sessões. TOTP e códigos de recuperação nunca dão sessão privilegiada. Versões conferidas: `@simplewebauthn/server@14.2.1` (MIT, Node >= 22), árvore de 25 pacotes permissivos; nada instalado.

## S2: usuários, sessões e verificador separado (PR de implementação)

- PR #15 integrado (merge `7b1b9f0`; CI da `main` verde). Implementação da S2 em PR separado, aguardando revisão: migration `0007`, `src/auth/`, `src/auth-verifier/`, scripts `auth:verifier` e `auth:operator`, testes com papéis reais, manifesto e documentação.
- Decisões de implementação: o verificador é um papel (`megagrupos_auth_verifier`) e um processo separados, com segredos separados, e é o único que cria, reautentica e eleva sessões; a aplicação só valida e encerra. Desafios consumidos antes da verificação, em instrução própria e durável. Contador a zero tratado; regressão bloqueia a credencial. TOTP e códigos de recuperação só geram sessão limitada (nível 1). Evidência no banco é consistência e auditoria, não prova da assinatura. Dependência nova: `@simplewebauthn/server@14.2.1` (MIT, árvore de 25 pacotes permissivos, `pnpm audit` sem alertas novos: o único alerta é moderado, de `esbuild` via `drizzle-kit`, ferramenta de desenvolvimento já existente).
- Pendências do proprietário antes de ativar com dados reais: identidades dos dois responsáveis e da conta de emergência; onde roda o verificador e onde ficam os segredos; escolha de HMAC ou mTLS para o canal; `pg_hba` do verificador; alerta sobre `permission denied` em objetos `auth_*`. Nada foi ativado: sem rota, interface ou login público, sem dados reais, sem deploy, Adultos (+18) inalterado.

### S2, auditoria do ChatGPT no PR #16 (recuperação e separação operador/verificador)

- A recuperação administrativa passa a ser **exclusiva do operador** (fail-closed até a S3): removidas `auth_verifier_approve_recovery`, `auth_verifier_cancel_recovery`, `auth_verifier_complete_recovery` e `auth_revoke_user_everything`; o verificador executa 17 funções. Contas comuns, mesmo com passkeys `aal=2`, não aprovam nem concluem. `recovery_requests` e `recovery_approvals` só são acessíveis ao dono; o `megagrupos_definer` perdeu todo privilégio nelas.
- O banco impõe por trigger, inclusive contra o dono: sujeito não aprova, aprovador ativo, pedido aberto, atraso de 24 h, dois aprovadores distintos e ativos, pedido concluído imutável. Aprovações guardam `attested_by` (validação fora de banda, D4).
- `auth:operator` usa só a conexão do dono, não lê o arquivo do verificador e recusa executar com `DATABASE_URL_AUTH_VERIFIER`, `AUTH_TOTP_KEY` ou `AUTH_CHANNEL_SECRET` no ambiente; o verificador já recusava as credenciais do dono e da aplicação. A migration 0007 foi corrigida no próprio PR por não ter sido integrada nem aplicada em banco real.

### S2, segunda revisão do ChatGPT no PR #16 (independência das aprovações e prazo de 24 h)

- Novo `operator_identities`: identidades de operador registradas (tipos `responsible` e `emergency_authorizer`), com token de prova entregue fora de banda e só o SHA-256 guardado; `attested_by` em texto livre foi substituído por `validated_by` (chave estrangeira) mais prova verificada por trigger e nunca gravada.
- Procedimento normal: duas validações de duas pessoas responsáveis diferentes, nenhuma a que abriu o pedido, conferido de novo na conclusão. Procedimento emergencial: marcado no pedido, exige a prova de um autorizador de emergência, e é o único em que uma pessoa valida os dois aprovadores; mantém o atraso de 24 h e os dois aprovadores distintos.
- Prazo imutável no PostgreSQL, inclusive contra o dono: não há `opened_at` retroativo, e `opened_at`, `not_before`, sujeito, quem abriu e a marca de emergência não mudam depois de criados. Os testes simulam o tempo com fixture de superusuário (`session_replication_role = replica`), sem caminho equivalente em produção.
- Limite assumido: o dono do esquema continua a raiz de confiança (pode registrar identidades e, como superusuário, desligar triggers); isso é visível ao `db:verify-integrity` e ao registro de eventos, mas não é impedido por SQL.

## Conclusão da S2 (PR #16, merge `3e7bac9`)

- A S2 foi integrada à `main` (merge commit `3e7bac9`; CI da `main` verde: `validate` e `integration`). A migration `0007` **não foi aplicada a nenhum banco persistente**; não há conta, segredo, rota, interface, dado real nem deploy, e Adultos (+18) segue desativado.
- Condições para qualquer ativação futura (definidas pelo ChatGPT na aprovação final):
  1. Configurar os logs do PostgreSQL para não expor parâmetros sensíveis (`log_statement` diferente de `all`, `log_parameter_max_length_on_error = 0`).
  2. Definir os responsáveis reais, a custódia dos tokens de prova e a conta de emergência.
  3. Isolar processos e credenciais do operador, da aplicação e do verificador.
  4. Configurar `pg_hba` e o monitoramento de violações (`permission denied` em objetos `auth_*`, eventos `credential_clone_suspected`, `login_rejected`).
  5. Testar restauração, recuperação e procedimentos emergenciais em ambiente de ensaio.
- Próximas etapas (S3 RBAC, S4 autoria confiável, S5 interface de login) dependem de nova autorização; nenhuma foi iniciada.

## S2 integrada; proposta da S3 (RBAC) em revisão

- PR #17 (registro de conclusão da S2) integrado em `e6eb571`; CI da `main` verde. A S2 está concluída e integrada (PR #16, `3e7bac9`), sem aplicar a migration a banco persistente.
- A proposta técnica da S3 (RBAC, papéis e permissões, ator tipado) está em `docs/STAGE-5-S3-PROPOSAL.md`, **apenas documental e aguardando revisão**: sem migration, código, dependência, rota ou interface. Decisões D5 a D9 pendentes do proprietário.

### S3, revisão de arquitetura do ChatGPT (PR #18)

- **Aprovadas:** D5 (cinco papéis; `admin` sem moderação; `auditor` só leitura; permissões que dependem da S4 ficam reservadas, sem caminho de execução), D6 (concessão e revogação de papéis exclusivamente pelo operador; nenhuma função de gestão para `app_admin`), D7 (validade máxima de 180 dias, renovação explícita, dois responsáveis independentes para `admin`, `trust_safety` e `moderator_adult`), D8 (`recovery.approve` reservada, sem papel, sem alterar a recuperação da S2), D9 (autorizações adultas impossíveis até a liberação formal de Adultos).
- **Proposta revisada (revisão 2), em `docs/STAGE-5-S3-PROPOSAL.md`:** (1) via operacional por identidades de operador com prova, separada da futura via por sessão AAL2 (que não existe na S3, e o `CHECK` a impede); (2) ordem de bloqueio `users` → `sessions` → `role_assignments` → recursos, com `FOR SHARE`/`FOR UPDATE`, `clock_timestamp()` e testes de corrida com várias conexões reais; (3) permissões catalogadas nascem `reserved` e só a migration da operação correspondente (S4) as torna `enabled`, logo ninguém executa nada ao fim da S3; (4) matriz papel × escopo fechada, com duas barreiras independentes contra qualquer autorização adulta; (5) `Actor` opaco emitido só por `authorizeSession` após resposta positiva do banco, com `WeakSet` e testes de arquitetura preservados (lista de módulos de entrada vazia); (6) migration `0008` aditiva, compatível com a `0007`, sem concessão automática, com checagem prévia, manifesto e regras de integridade.
- **Pendências:** D10 (serviços mantêm `Actor | null` na S3, recomendado, ou já exigem `Actor`); confirmação da matriz; revogação por uma identidade de operador. **Nada foi implementado** e o PR #18 continua apenas documental, sem merge.

## S3 implementada (RBAC, papéis e permissões)

- Migration `0008` e código na branch `feat/rbac-roles-permissions`, **em revisão** (sem merge). Implementa D5 a D9 conforme a proposta aprovada (PR #18).
- **D10 (premissa registrada):** não houve resposta explícita; adotada a opção recomendada, serviços mantêm `Actor | null`. A S4 torna o ator obrigatório nas decisões humanas.
- Todas as permissões nascem `reserved`: nenhum `Actor` pode ser emitido em produção ao fim da S3. Sem rota, interface, dado real, deploy ou migration persistente; Adultos (+18) continua desativado.

## S3 integrada

- PR #19 integrado por merge commit `b2f7399` (head verificado `9769e39`); CI da `main` verde. A migration `0008` **não foi aplicada a nenhum banco persistente**.
- Estado ao fim da S3: catálogo de papéis e permissões imutável; nenhuma permissão habilitada (todas `reserved`); nenhum usuário, operador ou atribuição de papel real; concessão e revogação exclusivamente pelo operador; sem rotas administrativas, interface ou deploy; Adultos (+18) desativado, sem qualquer autorização adulta possível.
- Condições antes de qualquer ativação real (somam-se às da S2): custódia dos tokens de prova dos operadores e pessoas responsáveis definidas; `db:verify-integrity` rodado após cada migration e restauração; uma permissão só é habilitada por migration revisada, junto com a operação correspondente da S4.
- Próxima etapa: proposta técnica da S4 (autoria confiável, moderação protegida no banco e cadeia de auditoria), apenas documental, para revisão. Nada da S4 ou S5 foi iniciado.

## S4 fase 0009 implementada (autoria e cadeia, só estrutura)

- Migration `0009` e código na branch `feat/s4-0009-authorship-chain`, **em revisão** (sem merge). Implementa D11 (fase 0009 sem habilitar permissões), D12 (cadeia global com linha de cabeça) e D13 (âncoras externas assinadas, verificadas separadamente). D14 (segunda aprovação) fica para a 0012; D15 (autoria preservada) está coberta pelas FKs e pela preservação dos campos de autor.
- Todas as permissões continuam `reserved`; nenhuma função de moderação, usuário, operador ou credencial real; nenhuma migration aplicada a banco persistente; Adultos continua desativado.

## S4 fase 0009 integrada

- PR #22 integrado por merge commit `27314f0` (head verificado `894b6fb`); CI da `main` verde. A migration `0009` **não foi aplicada a nenhum banco persistente**. Entregou só estrutura: autorizações de uso único, cadeia global, verificadores (`db:verify-integrity`, `db:verify-anchors` fail-closed, `db:export-anchor`), papel exportador; nenhuma permissão habilitada, nenhuma função de moderação, nenhum usuário/operador/credencial real, Adultos desativado.
- Limites herdados *(resolvidos depois)*: a verificação de categoria primária (S1) rodava como o login que comita (corrigida na 0010); a 0009 só suportava `target_kind = 'community'` (a 0010 acrescentou `submission`); âncoras só em diretório local nesta fase.
- Próximo passo na época: proposta da 0010 (aprovada no PR #23).

## S4 fase 0010 integrada (submissões e leitura de auditoria)

- PR #24 integrado por merge commit `f938a53` (head verificado `97648df`, auditoria independente e CI verdes; CI da `main` verde). Migration `0010` (**não aplicada a nenhum banco persistente**): habilita `submission.review`, `submission.approve` e `audit.read`, cria as cinco funções de moderação, cadeia versão 2 com `submission_id`, leitura de auditoria registrada em `auth_events` e verificações de categoria primária como definidor.
- Mantidas: `approve`/`reject` de comunidade sem caminho humano; publicação para a 0011; `audit.read` com `reauth_seconds = 0` (D17 pendente antes da ativação real); Adultos (+18) desativado; nenhuma dependência nova.
- Correções da auditoria do PR #24: bloqueio explícito de categorias (`FOR SHARE`), decisão presa à transição real (`submission_change_pending`), helpers estruturais movidos para `tests/fixtures/` com trava de banco descartável e testes de concorrência, rollback/savepoint e falsificação.
- Desvios e limites listados em `docs/DATABASE.md` (seção da 0010).
- Próximo passo: proposta técnica da 0011 (`docs/STAGE-5-S4-0011-PROPOSAL.md`, só documento, sem implementação).
- Proposta da 0011, revisão 2 (PR #25, em auditoria): D18 a D23 ratificadas (cadeia v3 com `report_id`, `community.publish`, graves fora da 0011, `restore` só `suspended → published`, `reject` de comunidade sem caminho humano, seis permissões na mesma migration, sem ativação real). **D24 aprovada** (a 0011 não preenche `age_rating_reviewed_at`; publicação sem confirmação etária recusa `MG014` e depende da 0012; a aprovação por duas pessoas não é contornada) e **D25 aprovada** (publicar/restaurar aceitam `unknown`/`active`; `invalid` recusa `MG015`). Revisão 3 acrescenta o protocolo transacional contra a corrida entre publicação/restauração e denúncia grave (lock da FK: `FOR UPDATE` × `KEY SHARE`, `READ COMMITTED` obrigatório, trigger de defesa no `COMMIT`). Nada implementado.

## S4 fase 0011 implementada (decisões de catálogo, denúncias gerais e verificações)

- Implementação em PR próprio (sem merge até a auditoria). Migration `0011` (**não aplicada a nenhum banco persistente**): habilita seis permissões (D23), cria `community.publish` (D19), operações de publicar, restaurar, suspender, arquivar, verificar e resolver denúncia geral, cadeia v3 com `report_id` (D18), protocolo transacional da corrida denúncia × publicação, `report_change_pending`, privilégios mínimos por coluna do definidor.
- D24 cumprida: nada preenche `age_rating_reviewed_at`; publicar/restaurar sem confirmação recusa `MG014`. D25 cumprida: `invalid` recusa `MG015`. D20: graves fora, suspensão preventiva intacta. D21/D22 mantidas.
- Limites e desvios em `docs/DATABASE.md` (seção da 0011). Próximo passo: auditoria independente; 0012 (`age.confirm`, graves, `legal_hold`) só depois de aprovação.
- **Alteração formal de D19 (auditoria do PR #26).** `community.publish` fica `sensitive = true` com `reauth_seconds = 600`, mais conservador que a proposta original, que não fixava janela. Manter. Efeito: sem reautenticação nos últimos 600 s a publicação é recusada com `42501` e nada é gravado; a janela vale também no instante da chamada (a autorização expira com ela). Registrado na proposta (`docs/STAGE-5-S4-0011-PROPOSAL.md`) e em `docs/DATABASE.md`; coberto por teste (dentro da janela publica; 700 s e janela que se fecha durante o teste recusam).

## S4 fase 0011 integrada; proposta da 0012

- PR #26 integrado por merge commit `25ad560` (head verificado `5fa1379`, auditoria independente e CI verdes; CI da `main` verde). Migration `0011` (**não aplicada a nenhum banco persistente**): publicar, restaurar, suspender, arquivar, verificar e resolver denúncia geral, cadeia v3, protocolo da corrida denúncia × publicação, `report_change_pending`, privilégios por coluna. D19 alterada formalmente (`community.publish` sensível, 600 s). Nove permissões `enabled`; `age.confirm`, `age.reclassify`, `legal_hold.release`, `recovery.approve`, `report.resolve.grave` e as adultas seguem `reserved`. Adultos (+18) desativado.
- Proposta técnica da 0012 (`docs/STAGE-5-S4-0012-PROPOSAL.md`, só documento, **sem implementação**): mecanismo de duas pessoas, `age.confirm`, `legal_hold.release` e `report.resolve.grave`. Decisões **propostas** D26 a D32, aguardando o proprietário (cadeia v3 mantida; `age.confirm` só `general`, uma vez; liberação de retenção só de denúncia decidida, com motivo de lista fechada; resolução grave com uma pessoa, com pergunta aberta sobre duas pessoas para `minors`/`non_consensual_intimate`; reservadas mantidas; habilitação na própria migration sem ativação real).
- **Decisões do proprietário sobre a proposta da 0012 (auditoria do PR #27, head `0265db3`).** D26 aprovada (cadeia v3; abertura e cancelamento em histórico próprio). D27 aprovada (`age.confirm`, duas pessoas independentes, só `general`, sem reclassificação). D28 aprovada com condições (`legal_hold.release`: duas pessoas, denúncia terminal, motivo controlado, evidência de revisão jurídica externa sem conteúdo sensível ou dados pessoais no evento; recusa com preservação vigente ou revisão insuficiente). D28.1 aprovada (marco `max(resolved_at, legal_hold_released_at)`; **prazo de expurgo depende de política jurídica aprovada, nenhum prazo novo**). D29 aprovada com exigência (`dismissed` de `minors`/`non_consensual_intimate` com segunda aprovação; `actioned` com uma pessoa; `legal_hold` nunca liberado; sem alterar as demais decisões de `report.resolve.grave`). D30 (reservadas mantidas), D31 (habilitação na migration, sem operadores nem ativação real) e D32 (publicação ponta a ponta sem modificar a 0011) aprovadas.
- **Revisão 2 da proposta (PR #27):** propõe D33 (permissão nova `report.dismiss.grave`, duas pessoas, mecanismo não contornável do D29) e D34 (`legal_review_records` e `legal_preservation_orders`, escritas só pelo operador, com referência opaca e resumo criptográfico). Só documentação; sem implementação.
- **Decisões do proprietário sobre a revisão 2 da proposta da 0012 (auditoria do PR #27, head `8d08e9c`).** D33 aprovada (`report.dismiss.grave`: sensível, `needs_two_people`, 600 s, só `trust_safety`; único caminho humano para `dismissed` de `minors`/`non_consensual_intimate`). D34 aprovada (`legal_review_records` e `legal_preservation_orders`: registro só do operador, documentos externos, referências opacas, hash e contraassinatura).
- **Revisão 3 da proposta (PR #27):** fecha a corrida entre `legal_hold.release` e novas ordens de preservação com exclusão mútua sobre a linha da comunidade (triggers do operador `FOR UPDATE`, liberação `FOR SHARE`, releitura em comando novo, segunda linha deferida), detalha cancelamento por A × conclusão por B (`NOWAIT`, resultados permitidos, sem deadlock), define uso único, imutabilidade, queima e invalidação dos registros de revisão e torna a D33 não contornável por função futura (derivação a partir da transição real da denúncia). Só documentação; sem implementação.
- **Revisão 4 da proposta da 0012 (PR #27, após a auditoria do head `cfc0c64`; D26 a D34 permanecem aprovadas).** Acrescenta a sequência SQL concreta de `moderation_open_approval` por tipo de pedido (locks explícitos e implícitos, ordem de classes de lock, inversões descartadas), a ordem exata da conclusão (autorização → recurso → evento → registro → pedido `completed` → triggers deferidos; o pedido fica `open` durante o consumo e só vira `completed` depois do evento, sem dependência circular e com nove janelas de falsificação fechadas) e dez casos de concorrência com COMMIT/ROLLBACK e verificação de ausência de `40P01`. Só documentação; sem implementação.

## S4 fase 0012 implementada (duas pessoas, graves e preservação legal)

- Implementação em PR próprio (**sem merge até a auditoria independente**). PR #27 (proposta, revisão 4) integrado por merge commit `5458b2e` (head verificado `c1301ec`; CI da `main` verde). Migration `0012` (**não aplicada a nenhum banco persistente**): mecanismo de pedido de aprovação, `age.confirm`, `legal_hold.release` com revisão jurídica e preservação, `report.resolve.grave`, `report.dismiss.grave`, guard de `reports`, rastreadores e privilégios por coluna. Treze permissões `enabled`; `age.reclassify`, `recovery.approve` e as adultas seguem `reserved`. Nenhum operador, usuário ou credencial real criado; Adultos (+18) desativado; funções da 0011 inalteradas.
- Desvios e limites listados em `docs/DATABASE.md` (seção da 0012). Condições de ativação adicionadas: custodiante legal real; procedimento escrito de revisão jurídica e levantamento de preservação; âncora imediata depois de `age.confirm` e `legal_hold.release`; política jurídica do prazo de expurgo do contato; duas pessoas reais em `trust_safety`.

## S4 fase 0012: ajustes da auditoria do PR #28

- **Bloqueio principal corrigido.** O levantamento de ordem de preservação exige duas provas novas de responsáveis distintos, verificadas pelo banco no próprio `UPDATE`, registra apenas os ids e descarta as provas; revisão vigente, posterior à ordem e da mesma denúncia/comunidade; comunidade `FOR UPDATE` (exclusão mútua com `legal_hold.release` preservada). Contrato alterado: quatro colunas novas em `legal_preservation_orders` e nova assinatura de `liftPreservationOrder`.
- **Guarda da confirmação etária revista.** Passa a valer para todo papel não superusuário (inclusive o dono/migrator e o definidor fora do fluxo), em `INSERT` e `UPDATE`; isenção única do superusuário (já capaz de contornar qualquer trigger; papéis do aplicativo com superusuário são recusados pelo verificador). Demonstrado em `tests/integration/two-person-lifting.test.ts`. D26–D34 e a cadeia v3 inalteradas.
- **Ajuste final de concorrência (auditoria do PR #28).** `legal_operators_checked` trava as duas identidades de operador `FOR SHARE`, em ordem crescente de id, antes de lê-las e antes de qualquer outro lock do ato (a comunidade vem depois): revogação confirmada antes impede o ato; revogação posterior espera o COMMIT/ROLLBACK do ato. Vale para registro de revisão, registro de ordem e levantamento (mesma função). `liftPreservationOrder` falha quando nenhuma ordem é atualizada (`rowCount !== 1`). Testes: `tests/integration/two-person-lifting.test.ts` (revogação × cada ato, nos dois sentidos, COMMIT e ROLLBACK, sem `40P01`; assinantes em ordem trocada sem deadlock).

## S4 fase 0012 integrada; encerramento técnico da S4

- PR #28 integrado por merge commit `a6d947f` (head verificado `ecf1b94`, auditoria independente aprovada, `validate` e `integration` verdes; CI da `main` verde). Migration `0012` (**não aplicada a nenhum banco persistente**): mecanismo de duas pessoas, `age.confirm`, `legal_hold.release` com revisão jurídica e preservação (levantamento com duas provas), `report.resolve.grave`, `report.dismiss.grave`. Treze permissões `enabled`; `age.reclassify`, `recovery.approve` e as adultas seguem `reserved`. Adultos (+18) desativado.
- **Estado da S4:** fases 0009 a 0012 integradas; todo o código e as migrations existem, **nada foi aplicado a banco persistente, nenhum operador, usuário ou credencial real existe, nenhuma rota ou interface de moderação foi criada**. S5 não iniciada; depende de aprovação separada.
- **Pendências para a próxima fase e para a ativação real:** custodiante legal real; procedimento escrito de revisão jurídica e de levantamento de preservação; âncora imediata da cadeia depois de `age.confirm` e `legal_hold.release`; política jurídica do prazo de expurgo do contato; duas pessoas reais em `trust_safety`; aplicação controlada das migrations (`db:migrate` explícito) com backup; o superusuário continua isento dos gatilhos (limite conhecido).

## S5: proposta técnica integrada; decisões D36, D42 e D43 aprovadas; S5.0 implementada

- PR #30 (`docs/STAGE-5-S5-PROPOSAL.md`, revisão 2) integrado por merge commit `3794568` (head verificado `8f93ea0`, auditoria independente aprovada, CI da `main` verde). **Nada foi aplicado a banco persistente.**
- **Decisões do proprietário (autorização da S5.0, base `3794568`).** **D36 aprovada:** segundo aplicativo Next.js no mesmo repositório, com processo, host, build e credenciais separados; staging privado, protegido por autenticação do provedor e acesso restrito; nenhum deploy nesta fase. **D42 aprovada:** CSP estrita com nonce por requisição, cabeçalhos da seção 8.1 da proposta, HSTS **sem** `preload` inicialmente, `noindex` incondicional e nenhum cache de dado administrativo; todos os testes bloqueantes aplicáveis devem passar. **D43 aprovada:** host futuro `admin.megagrupos.com`; `ADMIN_AREA_ENABLED=false` por padrão; variáveis e credenciais exclusivas do painel; `AUTH_CHANNEL_SECRET` compartilhado **exclusivamente** entre painel e verificador; nenhum segredo administrativo no ambiente público.
- **Continuam pendentes** (sem aprovação): D35 (escopo e ordem das fases, gestão de usuários fora), D37 (`catalog.read`), D38 (estado da integridade), D39 (auditoria de leituras sensíveis), D40 (migration `0014`), D41 (cerimônia WebAuthn e matriz de navegadores). Nenhuma fase, migration, permissão ou dependência que dependa delas foi iniciada.
- **S5.0 implementada em PR próprio (sem merge até a auditoria independente).** Somente a fundação isolada, **sem nenhuma funcionalidade administrativa**: `admin/` (segundo app Next.js: `admin/app`, `admin/lib`, `proxy.ts`, `instrumentation.ts`, `next.config.ts`, `tsconfig.json` próprio), scripts `admin:dev`/`admin:build`/`admin:start`, `distDir` próprio (`.next-admin`), portas próprias (3200 em desenvolvimento; 3201 e 3202 no E2E). Sem login, filas, ações de moderação, migration, dependência nova, credencial ou usuário real; D26–D34 e a cadeia v3 intactas; Adultos (+18) desativado; o código e a configuração do site público não mudaram.
- **Comportamento.** `ADMIN_AREA_ENABLED` só liga com o valor exato `true`; qualquer outro valor, ausência ou vazio deixa **tudo** em 404 (o corpo é idêntico para todos os caminhos) e sem consulta a banco ou verificador. Ligada, exige `ADMIN_ENVIRONMENT` (`local`/`staging`/`production`), `ADMIN_HOST`, `AUTH_CHANNEL_SECRET` e `ADMIN_CSRF_SECRET` (64 hexadecimais, distintos) e `DATABASE_URL_APP_ADMIN` do papel `megagrupos_app_admin`; a presença de `DATABASE_URL`, `DATABASE_URL_APP`, `DATABASE_URL_AUTH_VERIFIER`, `DATABASE_ADMIN_URL` ou `AUTH_TOTP_KEY` **recusa a partida** (`instrumentation.ts` e `scripts/admin-next.mjs start`); as mensagens trazem só nomes de variáveis.
- **Desvios da proposta, para a auditoria.** (1) O `proxy` do Next.js não enxerga o endereço do par, então a lista `ADMIN_TRUSTED_PROXIES` **não** é aplicável nesta fase; a regra implementada é mais estrita: `X-Forwarded-Host` e `X-Forwarded-Proto` só podem **confirmar** o que a requisição já diz (qualquer divergência, lista ou duplicidade é 404) e fora de `local` a requisição precisa vir marcada como `https`. (2) Com a área desligada, `robots.txt` responde `Disallow: /` (única exceção ao 404 geral). (3) Existe uma página `/sonda` (404 em produção) apenas para provar, de ponta a ponta, a CSP com nonce em página dinâmica; não mostra dado nem exige sessão. (4) `admin/` fica fora do `tsconfig.json` raiz (o build público não verifica o painel); `pnpm typecheck` roda os dois projetos. (5) `server-only` é resolvido pelo Next.js; os testes usam um *stub*. (6) `allowedOrigins` de Server Actions **não** foi configurado (não há Server Action; a verificação de origem própria já cobre toda mutação no `proxy`).
- **Testes de arquitetura.** `tests/unit/admin-architecture.test.ts`: nada público (`src/**`, `next.config.ts`, `proxy`, `middleware`, `instrumentation`) alcança `admin/`, e nada em `admin/` alcança `src/` (lista de exceções **vazia** e explícita, direta e transitiva, com projetos sintéticos que provam o detector); só `admin/lib/data` poderá importar `pg`/`drizzle-orm`; só quatro arquivos leem `process.env`. A regra de ESLint de `src/app` passa a recusar `admin/`, e uma regra nova recusa `src/**`, `@/*` e `pg` em `admin/` fora de `admin/lib/data`.
- **Revisão 2 da S5.0 (auditoria do PR #31, head `334435d`).** (a) `'unsafe-eval'` na CSP só com `NODE_ENV=development` **e** `ADMIN_ENVIRONMENT=local` com a área ligada (`allowsUnsafeEval`); staging, produção, ambiente ausente e área desligada ou inválida usam sempre a CSP estrita, qualquer que seja o `NODE_ENV`. (b) `ADMIN_ENVIRONMENT=local` só aceita `localhost`, `127.0.0.1` e `[::1]` (com porta opcional); hosts públicos, inclusive `admin.megagrupos.com`, são recusados nesse ambiente, com testes negativos. (c) Novo E2E `admin-production`: ambiente `production` com área ligada e configuração sintética: `/sonda` responde 404 e todos os cabeçalhos de segurança e a CSP estrita estão presentes em todas as respostas. (d) **Esclarecimento sobre a validação:** `pnpm validate` só executa `test:integration` quando `DATABASE_URL` está definida (com o aviso de que foi pulada) e o banco precisa ter os papéis do cluster (`db:roles`); **a integração é obrigatória no CI, em job próprio (`integration`)**, que roda sempre. Relatórios devem dizer qual dos dois foi executado.
- Condições de ativação inalteradas (custodiante legal, procedimentos, duas pessoas reais em `trust_safety`, política de expurgo, âncora imediata, aplicação controlada das migrations com backup) e acrescidas as da S5: teste de alcance externo do staging (8.4), rotação do `AUTH_CHANNEL_SECRET` e limites de uso do verificador antes de qualquer login (S5.1).

## S5: endurecimento do verificador (proposta; D44 a D51 pendentes)

- Documentação apenas, em PR próprio, sem código, migration, dependência, credencial ou deploy; a S5.1 e os PRs técnicos T1 a T7 não foram iniciados. Plano em `docs/STAGE-5-S5-VERIFIER-HARDENING.md`.
- **Pendentes de aprovação definitiva:** D44 (instância única e atomicidade em processo), D45 (rotação do `AUTH_CHANNEL_SECRET` por janela de manutenção), D46 (valores de orçamentos, tetos e quarentena), D47 (falha fechada e contadores não persistidos), D48 (nenhuma confiança em IP), D49 (acesso ao socket e sistema alvo), D50 (crescimento de desafios e eventos, sem expurgo), D51 (emendas à seção 13.4). Nenhuma está aprovada.
- **Os critérios da seção 13.4 da proposta S5 continuam em vigor** até autorização expressa. D35 e D37 a D41 continuam pendentes; `@simplewebauthn/browser` não está autorizado.
- **Risco aberto, não aceito:** falhas de autenticação que não puderam ser gravadas deixam de contar depois de um reinício do verificador (D47).

## S5: T1 integrado e T2 autorizado (D46 aprovada apenas em parte)

- **T1 integrado** (PR #33, merge `8dda39b`): o verificador recusa variáveis do operador, do painel, das âncoras e do site público, e segredos iguais.
- **D46, aprovação parcial do proprietário, só os valores do T2** (`docs/STAGE-5-S5-VERIFIER-HARDENING.md`, seção 3.1): corpo de 64 KiB, 64 conexões, cabeçalhos 3 s, requisição 5 s, 8 vagas e fila de 32 com espera de 2 s, 2 vagas e 4 posições para rotas de segredo e de `totp_rejected`, envio de comandos até 8 s e resposta até 9 s, pool normal de 5 (3 s / 5 s / 7 s) e uma conexão reservada.
- **Correção de registro:** os limites de 20 s, 15 s e 17 s da conexão reservada **nunca foram aprovados pelo proprietário**. Foram escolhidos na implementação (o proprietário pediu limites sem fixar valores) e registrados aqui, por erro, como parte da aprovação. Esses limites foram retirados.
- **Exceção autorizada pelo proprietário, limitada ao T2 (correção A):** retirar os limites de aquisição e de execução **somente para o registro de falhas `totp_rejected`**, porque o limite cancelava a gravação sob bloqueio de linha e a tentativa não era contada. A conexão reservada continua única e as rotas que dependem dela continuam nas 2 vagas compartilhadas. **Não é solução definitiva de segurança, nem aprovação integral da D46, nem aprovação da D47.**
- **PENDENTE DE APROVAÇÃO ESPECÍFICA, não autorizado: retirar limites do `accept_totp`.** O proprietário pediu para *avaliar* o uso da conexão reservada pelo `accept_totp`, não autorizou retirar os limites dele. O PR #34 implementa a mesma conexão e, com isso, o `accept_totp` perde o limite de aquisição da conexão (era 3 s), o de execução do comando (5 s) e o de espera pela resposta (7 s). **Mantém** o prazo monotônico de 8 s para envio, conferido antes de pedir a conexão e depois de obtê-la. Consequência: um comando enviado antes dos 8 s pode criar uma sessão depois do 504 (o *token* é descartado; a sessão expira 15 min após o envio). Sem essa aprovação, o PR não deve ser integrado como está.
- **Não aprovados:** o restante da D46, a D47 (inclusive a perda de falhas não gravadas, que segue como **risco aberto**) e D44, D45, D48 a D51. D35 e D37 a D41 continuam pendentes.
- Condição registrada para o T2: se preservar a segurança exigisse degradação da classe S ou outro mecanismo do T6, a implementação deveria parar. Nenhum mecanismo desses foi introduzido.
