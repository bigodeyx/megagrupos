import { CategoryGrid } from "@/components/category-grid";
import { CommunityGrid } from "@/components/community-card";
import { EmptyState } from "@/components/empty-state";
import { Container, PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { SearchForm } from "@/components/search-form";
import { getCatalog, paginate } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";

// Internal search results never enter the index (docs/SEO.md).
export const metadata = pageMetadata({
  title: "Buscar grupos e canais",
  description: "Busque grupos e canais públicos do Telegram no MegaGrupos.",
  path: "/busca",
  noindex: true,
});

type Props = { searchParams: Promise<{ q?: string | string[]; pagina?: string | string[] }> };

export default async function Page({ searchParams }: Props) {
  const params = await searchParams;
  const query = (typeof params.q === "string" ? params.q : "").trim().slice(0, 80);
  const found = query ? await getCatalog().search(query) : [];
  const asked = Number(params.pagina);
  const result = paginate(found, 1);
  const page = Number.isInteger(asked) && asked > 1 ? Math.min(asked, result.totalPages) : 1;
  const shown = paginate(found, page);
  return (
    <>
      <PageHeader>
        <h1 className="text-ink text-3xl font-extrabold tracking-tight sm:text-4xl">
          Buscar grupos e canais
        </h1>
        <div className="max-w-2xl">
          <SearchForm id="busca" defaultValue={query} />
        </div>
        {query && (
          <p role="status" className="text-muted">
            {found.length === 1 ? "1 resultado" : `${found.length} resultados`} para “{query}”
          </p>
        )}
      </PageHeader>
      <Container>
        {!query && <CategoryGrid categories={await getCatalog().categories()} heading="h2" />}
        {query && found.length === 0 && (
          <EmptyState>Nada encontrado. Tente outra palavra.</EmptyState>
        )}
        {shown.items.length > 0 && (
          <section>
            <h2 className="sr-only">Resultados</h2>
            <CommunityGrid items={shown.items} />
          </section>
        )}
        <Pagination
          page={page}
          totalPages={shown.totalPages}
          href={(n) => `/busca?${new URLSearchParams({ q: query, pagina: String(n) })}`}
        />
      </Container>
    </>
  );
}
