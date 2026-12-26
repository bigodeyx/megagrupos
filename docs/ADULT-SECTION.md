# Seção adulta (+18): situação, arquitetura e impedimentos

Data: 26/12/2026. **A seção continua desativada.** Nenhum link, nome ou imagem de comunidade adulta
foi importado. Este documento não é parecer jurídico. A arquitetura decidida está em
`STAGE-2-DATABASE-PLAN.md`, seções 16.3 a 16.13; aqui está o que dela existe e o que falta.

## O que já está implementado

| Parte | Situação |
| --- | --- |
| Modelo de dados com classificação etária separada da categoria (`age_rating`, `age_scope`) | existe no banco (ainda não há banco em produção) |
| Visões públicas restritas a `general` | existe |
| Catálogo publicado e importador | sem conteúdo adulto; o importador recusa |
| Rota `/adultos` | não existe (404) |
| `ADULT_SECTION_ENABLED`, `ADULT_INDEXING_ENABLED` | **apenas nomes planejados**: o site não os lê; o verificador de autenticação recusa iniciar se estiverem definidos |

## O que falta

| Área | Falta |
| --- | --- |
| Navegação | rotas `/adultos/**`, categorias e subcategorias próprias, entrada única e neutra |
| Separação | escopo obrigatório em toda consulta, busca, relacionados, sitemap e cache, com testes |
| Interruptores | ler as duas variáveis (padrão desligado, só o valor exato `true`); com a seção desligada, 404 |
| Acesso de menores | método de aferição de idade aceito juridicamente, atrás de uma abstração `AgeGate` |
| SEO | `noindex`, fora do sitemap, rótulo `adult` só em `/adultos/**` |
| Moderação | painel (depende da S5), fila própria, suspensão imediata, aprovação individual |
| Denúncias | formulário com motivos para menores, conteúdo não consensual e exploração, com prioridade máxima |
| Remoção | procedimento escrito, prazos, responsável, preservação e comunicação a autoridades |
| Privacidade | política específica, retenção, dados de aferição de idade, encarregado |

## Arquitetura de ativação

```
ADULT_SECTION_ENABLED = false   ->  /adultos/** responde 404; nada é consultado nem gerado
ADULT_SECTION_ENABLED = true    ->  exige aferição de idade e moderação em funcionamento
  ADULT_INDEXING_ENABLED = false -> noindex, fora do sitemap (padrão)
  ADULT_INDEXING_ENABLED = true  -> somente se SITE_INDEXING_ENABLED = true e após revisão
```

Nenhuma variável liga a seção sozinha: a ativação em produção também exige o método de aferição
configurado, e o site deve falhar no build se ele faltar.

**Entrada de cada comunidade, sempre manual:** sugestão ou candidata → conferência do nome, da
descrição **e das publicações** → evidência de que os participantes são adultos e consentiram →
classificação → aprovação (de preferência por duas pessoas) → publicação → revisão periódica.
Recusa imediata: qualquer indício de menor, "vazados", conteúdo íntimo de terceiros ou famosos,
exploração, venda de acesso a material sem origem verificável.

## Procedimento de remoção (proposta)

| Situação | Ação | Prazo |
| --- | --- | --- |
| Indício de menor ou exploração | retirar na hora, não copiar nem guardar o material, comunicar autoridades conforme orientação jurídica | imediato |
| Conteúdo íntimo sem consentimento | retirar na hora a pedido da pessoa, sem exigir ordem judicial | imediato |
| Outra ilegalidade ou direito autoral | suspender e analisar | até 24 horas |
| Classificação etária errada | suspender e reclassificar | até 24 horas |

Os prazos dependem de haver alguém de plantão; sem isso, a seção não deve abrir.

## Impedimentos

1. Sem parecer jurídico sobre a Lei 15.211/2025 (ECA Digital), o Decreto 12.880/2026, as orientações
   da ANPD sobre aferição de idade, a LGPD, o Marco Civil e as regras do Telegram para divulgação.
2. Sem método de aferição de idade. Um botão "tenho 18 anos" não deve ser tratado como suficiente.
3. Sem painel, autenticação de moderadores nem banco em produção.
4. Sem moderação humana definida, responsável legal nem canal de denúncia com prioridade.
5. Sem revisão individual possível da base existente.
6. Risco de o Google tratar o domínio inteiro como explícito (registro de riscos em 16.13).

## Próximos passos, em ordem

1. Contratar a revisão jurídica (define se a seção é viável e qual aferição usar).
2. Concluir a S5 e o banco de produção.
3. Construir moderação e denúncias, que também servem ao catálogo geral.
4. Só então construir `/adultos/**`, desligada, com os testes de separação.
