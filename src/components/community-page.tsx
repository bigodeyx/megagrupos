import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { communityPath, getCatalog, typeLabel, type CommunityType } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { siteConfig } from "@/lib/site";
import { Breadcrumbs } from "./breadcrumbs";
import { Avatar, CommunityGrid, TypeBadge } from "./community-card";
import { Icon } from "./icons";
import { Container, PageHeader } from "./page-header";

/** "2026-12-25" as "25/12/2026", without time zone surprises. */
const brazilianDate = (date: string) => date.split("-").reverse().join("/");

export async function communityParams(type: CommunityType) {
  return (await getCatalog().list({ type })).map((c) => ({ slug: c.slug }));
}

export async function communityMetadata(type: CommunityType, slug: string): Promise<Metadata> {
  const community = await getCatalog().community(type, slug);
  if (!community) return {};
  const text = community.description;
  return pageMetadata({
    title: `${community.title} – ${typeLabel[type]} no Telegram`,
    description: text.length > 160 ? `${text.slice(0, 157).trimEnd()}...` : text,
    path: communityPath(community),
    noindex: community.indexPolicy === "noindex",
  });
}

export async function CommunityView({ type, slug }: { type: CommunityType; slug: string }) {
  const catalog = getCatalog();
  const community = await catalog.community(type, slug);
  if (!community) notFound();
  const categories = (await catalog.categories()).filter((c) =>
    community.categories.includes(c.slug),
  );
  const related = (await catalog.list({ category: community.categories[0] }))
    .filter((c) => c.slug !== community.slug)
    .slice(0, 6);
  const label = typeLabel[type].toLowerCase();
  const report = `mailto:${siteConfig.email}?subject=${encodeURIComponent(`Denúncia ou remoção: ${community.slug}`)}`;
  const facts = [
    ["Tipo", typeLabel[type]],
    ["Usuário", `@${community.telegramUsername}`],
    ["Adicionado em", brazilianDate(community.publishedAt)],
    ["Atualizado em", brazilianDate(community.updatedAt)],
  ] as const;
  return (
    <article>
      <PageHeader>
        <Breadcrumbs
          trail={[
            type === "group"
              ? { name: "Grupos", path: "/grupos" }
              : { name: "Canais", path: "/canais" },
            { name: community.title, path: communityPath(community) },
          ]}
        />
        <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:gap-6">
          <Avatar title={community.title} size="size-20 text-3xl" />
          <div className="min-w-0 space-y-2">
            <h1 className="text-ink text-3xl font-extrabold tracking-tight break-words sm:text-4xl">
              {community.title}
            </h1>
            <p className="text-muted flex flex-wrap items-center gap-2">
              <TypeBadge type={type} />
              <span className="break-all">@{community.telegramUsername}</span>
            </p>
          </div>
        </header>
      </PageHeader>
      <Container>
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          {/* First in the source on small screens too: the action comes before the text. */}
          <aside className="border-line shadow-card space-y-4 rounded-3xl border bg-white p-6 lg:order-2">
            <a
              href={`https://t.me/${community.telegramUsername}`}
              rel="nofollow noopener noreferrer"
              target="_blank"
              className="bg-brand-600 hover:bg-brand-700 flex items-center justify-center gap-2 rounded-2xl px-6 py-4 font-semibold text-white"
            >
              Abrir {label} no Telegram
              <Icon name="external" />
            </a>
            <p className="text-muted flex gap-3 text-sm leading-relaxed">
              <Icon name="shield" className="text-brand-600 mt-0.5 size-5" />
              <span>
                O MegaGrupos não administra este {label}. Confira o conteúdo e não envie dinheiro
                nem dados pessoais a desconhecidos.
              </span>
            </p>
            <dl className="border-line divide-line divide-y border-y text-sm">
              {facts.map(([term, value]) => (
                <div key={term} className="flex justify-between gap-4 py-2.5">
                  <dt className="text-muted">{term}</dt>
                  <dd className="text-ink text-right font-medium break-all">{value}</dd>
                </div>
              ))}
            </dl>
            <a
              href={report}
              className="text-muted hover:text-brand-700 flex items-center gap-2 text-sm"
            >
              <Icon name="flag" className="size-4" />
              Denunciar ou pedir remoção
            </a>
          </aside>
          <div className="space-y-6 lg:order-1">
            <section className="space-y-3">
              <h2 className="text-ink text-xl font-bold">Sobre este {label}</h2>
              <p className="text-ink/90 max-w-2xl text-lg leading-relaxed whitespace-pre-line">
                {community.description}
              </p>
            </section>
            <ul className="flex flex-wrap gap-2 text-sm">
              {categories.map((category) => (
                <li key={category.slug}>
                  <Link
                    href={`/categoria/${category.slug}`}
                    prefetch={false}
                    className="bg-surface text-ink hover:bg-brand-50 hover:text-brand-700 flex items-center gap-2 rounded-full px-4 py-2 font-medium"
                  >
                    <Icon name={category.slug} className="size-4" />
                    {category.name}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
        {related.length > 0 && (
          <section className="border-line space-y-5 border-t pt-8">
            <h2 className="text-ink text-2xl font-bold tracking-tight">Veja também</h2>
            <CommunityGrid items={related} />
          </section>
        )}
      </Container>
    </article>
  );
}
