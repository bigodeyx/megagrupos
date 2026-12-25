# Importação do catálogo do TeleGruposBrasil

Decisão do proprietário (25/12/2026): as comunidades já aprovadas do TeleGruposBrasil, que também é
dele, podem ser importadas. O projeto de origem não é acessado nem alterado: o importador só lê um
arquivo exportado. (Os registros anteriores de "sem importação" em `DECISIONS.md` ficam superados.)

## 1. Exportar do Lovable Cloud

No editor SQL do banco, descubra primeiro os nomes das tabelas e colunas (só a estrutura, sem dados):

```sql
select table_name, column_name, data_type
from information_schema.columns
where table_schema = 'public'
order by table_name, ordinal_position;
```

Depois exporte **somente** estas colunas, ajustando os nomes à direita de cada `as` se necessário.
Os nomes `groups`, `name`, `link` etc. abaixo são suposições até conferirmos com a consulta acima.

```sql
select
  name        as nome,          -- obrigatória: nome real
  link        as link,          -- obrigatória: https://t.me/usuario ou @usuario
  status      as status,        -- obrigatória: approved | aprovado | published | publicado | active | ativo
  category    as categoria,     -- obrigatória: nome ou slug da categoria
  type        as tipo,          -- recomendada: grupo | canal
  description as descricao,     -- recomendada: só referência; não é publicada
  is_adult    as adulto,        -- recomendada: true | false
  created_at  as criado_em      -- opcional: AAAA-MM-DD
from groups
where status = 'approved';
```

Baixe o resultado como **CSV** (separador `,` ou `;`) ou **JSON** (lista de objetos com as mesmas
chaves). Confira se vieram todas as linhas: alguns editores limitam o resultado (use exportação
completa ou `limit`/`offset`). Uma coluna `categoria2` também é aceita.

**Não exporte** e-mail, telefone, senhas, tokens, IDs de usuário, IP ou campos administrativos: o
arquivo inteiro é recusado se uma coluna dessas aparecer. O repositório é público; guarde o arquivo
em `imports/`, que o Git ignora.

## 2. Importar

```powershell
corepack pnpm catalog:import:tgb imports/export.csv --dry-run
```

```powershell
corepack pnpm catalog:import:tgb imports/export.csv
```

`--dry-run` só gera o relatório `imports/report.json`. Cada link é conferido na prévia pública
`https://t.me/usuario` (cerca de 1 por segundo; respostas guardadas pelo dia). `--offline` pula a
conferência. `--prune` remove o que foi importado antes e deixou de vir aprovado.

## 3. Regras

| Situação                                                                                          | Resultado                        |
| ------------------------------------------------------------------------------------------------- | -------------------------------- |
| Não aprovado, convite privado, link inválido ou morto, conta de pessoa ou bot, duplicado           | rejeitado                        |
| Adulto (inclusive categorias `adulto-*`), conteúdo vazado, pirataria, fraude                      | rejeitado, sem exceção           |
| Apostas, promessa de ganho, filmes e séries, namoro, categoria sem correspondência, tipo incerto  | retido para sua revisão          |
| Aceito, sem texto próprio                                                                         | publicado com `noindex`          |
| Aceito, com texto próprio de 120 caracteres ou mais                                               | publicado e indexável            |

O filtro é por palavras e pode errar nos dois sentidos: leia o relatório antes de publicar.

- **Nomes** são preservados. **Slug** e data de publicação nunca mudam depois de criados.
- **Chave** de cada comunidade: o usuário do Telegram. Importar de novo não duplica.
- **Categorias**: `cripto` vai para Finanças, `memes` e `filmes` para Entretenimento, `receitas`
  para Culinária, `promocoes` para Ofertas e promoções; `religiao` virou categoria própria.
- **SEO**: cada página tem título com o nome e o tipo, descrição própria e canonical em
  megagrupos.com.

## 4. Textos próprios e revisão

`data/import-curation.json`, por usuário em minúsculas:

```json
{
  "usuario": {
    "description": "Texto original e factual, com 120 caracteres ou mais.",
    "approve": true,
    "type": "channel",
    "categories": ["tecnologia"]
  }
}
```

`imports/report.json` traz em `needsDescription` o material de cada comunidade sem texto. Os textos
são escritos a partir dele, sem acrescentar o que ele não diz; depois, rode a importação de novo.
Texto igual ao da origem ou repetido entre comunidades não torna a página indexável.

## 5. Publicar

Confira a diferença em `data/catalog.json`, abra um PR e, aprovado, faça o merge. A indexação
continua controlada por `SITE_INDEXING_ENABLED`.
