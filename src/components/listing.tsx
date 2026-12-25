import Link from "next/link";
import { notFound } from "next/navigation";
import { getCatalog, paginate, PAGE_SIZE, type CommunityType } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { Breadcrumbs } from "./breadcrumbs";
import { CommunityGrid } from "./community-card";
import { EmptyState } from "./empty-state";
import { Icon } from "./icons";
import { Container, PageHeader } from "./page-header";
import { Pagination } from "./pagination";

/** One listing (all groups, all channels or one category), shared by page 1 and the others. */
export interface Listing {
  path: string;
  heading: string;
  title: string;
  description: string;
  trail: { name: string; path: string }[];
  filter: { type?: CommunityType; category?: string };
}

export const TYPE_LISTINGS: Record<CommunityType, Listing> = {
  group: {
    path: "/grupos",
    heading: "Grupos do Telegram",
    title: "Grupos do Telegram por categoria",
    description:
      "Lista de grupos públicos do Telegram no MegaGrupos, organizados por categoria, com descrição e link direto.",
    trail: [{ name: "Grupos", path: "/grupos" }],
    filter: { type: "group" },
  },
  channel: {
    path: "/canais",
    heading: "Canais do Telegram",
    title: "Canais do Telegram por categoria",
    description:
      "Lista de canais públicos do Telegram no MegaGrupos, organizados por categoria, com descrição e link direto.",
    trail: [{ name: "Canais", path: "/canais" }],
    filter: { type: "channel" },
  },
};

export async function categoryListing(slug: string): Promise<Listing | undefined> {
  const category = await getCatalog().category(slug);
  if (!category) return undefined;
  const path = `/categoria/${category.slug}`;
  return {
    path,
    heading: `${category.name}: grupos e canais do Telegram`,
    title: `${category.name}: grupos e canais do Telegram`,
    description: `Grupos e canais do Telegram sobre ${category.name.toLowerCase()}. ${category.description}`,
    trail: [
      { name: "Categorias", path: "/categorias" },
      { name: category.name, path },
    ],
    filter: { category: category.slug },
  };
}

const pagePath = (listing: Listing, page: number) =>
  page === 1 ? listing.path : `${listing.path}/pagina/${page}`;

/** Static parameters of pages 2 and up (page 1 is the listing itself). */
export async function pageParams(filter: Listing["filter"]) {
  const total = (await getCatalog().list(filter)).length;
  return Array.from({ length: Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) }, (_, i) => ({
    numero: String(i + 2),
  }));
}

export async function listingMetadata(listing: Listing, page = 1) {
  const total = (await getCatalog().list(listing.filter)).length;
  const suffix = page > 1 ? ` (página ${page})` : "";
  return pageMetadata({
    title: listing.title + suffix,
    description: listing.description + suffix,
    path: pagePath(listing, page),
    // An empty listing is not worth a place in the index.
    noindex: total === 0,
  });
}

export async function ListingView({ listing, page }: { listing: Listing; page: number }) {
  const catalog = getCatalog();
  const result = paginate(await catalog.list(listing.filter), page);
  if (!Number.isInteger(page) || page < 1 || page > result.totalPages) notFound();
  // The current category comes first, so it is visible on small screens without scrolling.
  const categories = [...(await catalog.categories())].sort(
    (a, b) =>
      Number(b.slug === listing.filter.category) - Number(a.slug === listing.filter.category),
  );
  const chip = "block whitespace-nowrap rounded-full border px-4 py-2 text-sm font-medium";
  return (
    <>
      <PageHeader>
        <Breadcrumbs trail={listing.trail} />
        <div className="flex items-start gap-4">
          <span className="bg-brand-600 hidden size-14 shrink-0 items-center justify-center rounded-2xl text-white sm:flex">
            <Icon
              name={listing.filter.category ?? listing.filter.type ?? "other"}
              className="size-7"
            />
          </span>
          <div className="space-y-2">
            <h1 className="text-ink text-3xl font-extrabold tracking-tight sm:text-4xl">
              {listing.heading}
            </h1>
            <p className="text-muted max-w-2xl leading-relaxed">{listing.description}</p>
          </div>
        </div>
      </PageHeader>
      <Container>
        {/* Scrolls sideways on small screens instead of pushing the list down. */}
        <nav
          aria-label="Filtrar por categoria"
          className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0"
        >
          <ul className="flex gap-2 pb-1 sm:flex-wrap">
            {categories.map((category) => {
              const current = category.slug === listing.filter.category;
              return (
                <li key={category.slug}>
                  <Link
                    href={`/categoria/${category.slug}`}
                    prefetch={false}
                    aria-current={current ? "page" : undefined}
                    className={`${chip} ${current ? "border-brand-600 bg-brand-600 text-white" : "border-line text-muted hover:border-brand-500 hover:text-brand-700 bg-white"}`}
                  >
                    {category.name}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        {result.total === 0 ? (
          <EmptyState>Ainda não há comunidades publicadas nesta lista.</EmptyState>
        ) : (
          <section aria-label="Comunidades" className="space-y-4">
            <h2 className="sr-only">Comunidades</h2>
            <p className="text-muted text-sm">
              {result.total === 1 ? "1 comunidade" : `${result.total} comunidades`}
            </p>
            <CommunityGrid items={result.items} />
          </section>
        )}
        <Pagination page={page} totalPages={result.totalPages} href={(n) => pagePath(listing, n)} />
      </Container>
    </>
  );
}
