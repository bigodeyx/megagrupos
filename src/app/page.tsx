import type { Metadata } from "next";
import Link from "next/link";
import { CategoryGrid } from "@/components/category-grid";
import { CommunityGrid } from "@/components/community-card";
import { EmptyState } from "@/components/empty-state";
import { Icon } from "@/components/icons";
import { JsonLd } from "@/components/json-ld";
import { Container } from "@/components/page-header";
import { SearchForm } from "@/components/search-form";
import { getCatalog } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { absoluteUrl, siteConfig } from "@/lib/site";

export const metadata: Metadata = {
  ...pageMetadata({ title: siteConfig.homeTitle, description: siteConfig.description, path: "/" }),
  // The home title is complete: the "| MegaGrupos" template does not apply.
  title: { absolute: siteConfig.homeTitle },
};

const TYPES = [
  ["/grupos", "group", "Grupos", "Para conversar, perguntar e participar."],
  ["/canais", "channel", "Canais", "Para acompanhar publicações de quem você escolher."],
] as const;

const PRINCIPLES = [
  ["search", "Encontre por assunto", "Busca e categorias em português, sem cadastro."],
  ["external", "Abra no Telegram", "Cada página leva direto ao endereço público da comunidade."],
  ["shield", "Com critérios", "Sem conteúdo adulto, ilegal ou fraudulento. Denúncias são aceitas."],
] as const;

function SectionTitle({ title, href, action }: { title: string; href?: string; action?: string }) {
  return (
    <div className="flex items-end justify-between gap-4">
      <h2 className="text-ink text-2xl font-bold tracking-tight">{title}</h2>
      {href && (
        <Link
          href={href}
          prefetch={false}
          className="text-brand-700 flex shrink-0 items-center gap-1 text-sm font-semibold hover:underline"
        >
          {action}
          <Icon name="arrow" className="size-4" />
        </Link>
      )}
    </div>
  );
}

export default async function HomePage() {
  const catalog = getCatalog();
  const latest = (await catalog.list()).slice(0, 9);
  const categories = await catalog.categories();
  return (
    <>
      <section className="bg-aurora border-line border-b">
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-14 text-center sm:px-6 sm:py-20">
          <p className="border-brand-200 text-brand-700 inline-flex items-center gap-2 rounded-full border bg-white px-4 py-1.5 text-xs font-semibold">
            <Icon name="shield" className="size-4" />
            Diretório independente, feito para o Brasil
          </p>
          <h1 className="text-ink text-4xl font-extrabold tracking-tight sm:text-6xl sm:leading-[1.05]">
            Grupos e canais <span className="text-brand-600">do Telegram</span>
          </h1>
          <p className="text-muted mx-auto max-w-xl text-lg leading-relaxed">
            Encontre comunidades públicas sobre o que interessa a você, organizadas por assunto.
          </p>
          <div className="mx-auto max-w-xl">
            <SearchForm id="busca-inicial" />
          </div>
          <ul className="flex flex-wrap justify-center gap-2 text-sm">
            {categories.slice(0, 5).map((category) => (
              <li key={category.slug}>
                <Link
                  href={`/categoria/${category.slug}`}
                  prefetch={false}
                  className="border-line text-muted hover:border-brand-500 hover:text-brand-700 block rounded-full border bg-white/80 px-3.5 py-1.5"
                >
                  {category.name}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>
      <Container>
        <div className="space-y-14">
          <ul className="grid gap-4 sm:grid-cols-2">
            {TYPES.map(([href, icon, title, text]) => (
              <li
                key={href}
                className="group from-brand-600 to-brand-800 hover:shadow-lift relative flex items-center gap-4 rounded-3xl bg-linear-to-br p-6 text-white transition"
              >
                <span className="flex size-14 shrink-0 items-center justify-center rounded-2xl bg-white/15">
                  <Icon name={icon} className="size-7" />
                </span>
                <div>
                  <h2 className="text-xl font-bold">
                    <Link
                      href={href}
                      prefetch={false}
                      className="after:absolute after:inset-0 after:rounded-3xl"
                    >
                      {title} do Telegram
                    </Link>
                  </h2>
                  <p className="text-brand-100 text-sm">{text}</p>
                </div>
                <Icon
                  name="arrow"
                  className="ml-auto size-5 transition group-hover:translate-x-1"
                />
              </li>
            ))}
          </ul>
          <section className="space-y-5">
            <SectionTitle title="Categorias" href="/categorias" action="Ver todas" />
            <CategoryGrid categories={categories.slice(0, 10)} heading="h3" />
          </section>
          <section className="space-y-5">
            <SectionTitle
              title="Adicionados recentemente"
              {...(latest.length > 0 ? { href: "/grupos", action: "Ver grupos" } : {})}
            />
            {latest.length > 0 ? (
              <CommunityGrid items={latest} />
            ) : (
              <EmptyState>O catálogo está sendo preparado.</EmptyState>
            )}
          </section>
          <section className="space-y-5">
            <SectionTitle title="Como funciona" />
            <ul className="grid gap-4 md:grid-cols-3">
              {PRINCIPLES.map(([icon, title, text]) => (
                <li key={title} className="bg-surface rounded-2xl p-6">
                  <span className="text-brand-600">
                    <Icon name={icon} className="size-7" />
                  </span>
                  <h3 className="text-ink mt-3 font-semibold">{title}</h3>
                  <p className="text-muted mt-1 text-sm leading-relaxed">{text}</p>
                </li>
              ))}
            </ul>
          </section>
          <section className="bg-ink flex flex-col items-start gap-5 rounded-3xl p-8 text-white md:flex-row md:items-center md:justify-between md:p-10">
            <div>
              <h2 className="text-2xl font-bold tracking-tight">Administra uma comunidade?</h2>
              <p className="mt-1 max-w-lg text-slate-300">
                Sugira o seu grupo ou canal público para o catálogo.
              </p>
            </div>
            <Link
              href="/adicionar"
              prefetch={false}
              className="text-ink hover:bg-brand-100 rounded-full bg-white px-6 py-3 font-semibold"
            >
              Como adicionar
            </Link>
          </section>
        </div>
      </Container>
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
    </>
  );
}
