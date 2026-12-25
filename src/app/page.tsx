import type { Metadata } from "next";
import Link from "next/link";
import { CommunityGrid } from "@/components/community-card";
import { EmptyState } from "@/components/empty-state";
import { JsonLd } from "@/components/json-ld";
import { SearchForm } from "@/components/search-form";
import { getCatalog } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { absoluteUrl, siteConfig } from "@/lib/site";

export const metadata: Metadata = {
  ...pageMetadata({ title: siteConfig.homeTitle, description: siteConfig.description, path: "/" }),
  // The home title is complete: the "| MegaGrupos" template does not apply.
  title: { absolute: siteConfig.homeTitle },
};

export default async function HomePage() {
  const catalog = getCatalog();
  const latest = (await catalog.list()).slice(0, 12);
  const categories = await catalog.categories();
  return (
    <div className="space-y-12">
      <section className="mx-auto max-w-2xl space-y-4 py-6 text-center">
        <h1 className="text-4xl font-bold tracking-tight text-balance">
          Grupos e canais do Telegram
        </h1>
        <p className="text-lg text-neutral-700">
          Encontre comunidades públicas do Telegram por assunto. Diretório independente, feito para
          o Brasil.
        </p>
        <SearchForm id="busca-inicial" />
      </section>
      <section className="space-y-4">
        <h2 className="text-xl font-bold">Categorias</h2>
        <ul className="flex flex-wrap gap-2">
          {categories.map((category) => (
            <li key={category.slug}>
              <Link
                href={`/categoria/${category.slug}`}
                prefetch={false}
                className="block rounded-full border border-neutral-300 px-4 py-2 text-sm hover:border-emerald-700"
              >
                {category.name}
              </Link>
            </li>
          ))}
        </ul>
      </section>
      <section className="space-y-4">
        <h2 className="text-xl font-bold">Adicionados recentemente</h2>
        {latest.length > 0 ? (
          <CommunityGrid items={latest} />
        ) : (
          <EmptyState>O catálogo está sendo preparado.</EmptyState>
        )}
      </section>
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "WebSite",
              name: siteConfig.name,
              url: absoluteUrl("/"),
              inLanguage: siteConfig.locale,
            },
            {
              "@type": "Organization",
              name: siteConfig.name,
              url: absoluteUrl("/"),
              email: siteConfig.email,
            },
          ],
        }}
      />
    </div>
  );
}
