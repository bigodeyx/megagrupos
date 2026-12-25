import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { communityPath, getCatalog, typeLabel, type CommunityType } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";
import { siteConfig } from "@/lib/site";
import { Breadcrumbs } from "./breadcrumbs";
import { Avatar, CommunityGrid } from "./community-card";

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
  return (
    <article className="space-y-8">
      <Breadcrumbs
        trail={[
          type === "group"
            ? { name: "Grupos", path: "/grupos" }
            : { name: "Canais", path: "/canais" },
          { name: community.title, path: communityPath(community) },
        ]}
      />
      <header className="flex items-start gap-4">
        <Avatar title={community.title} />
        <div className="min-w-0">
          <h1 className="text-3xl font-bold tracking-tight break-words">{community.title}</h1>
          <p className="text-neutral-700">
            {typeLabel[type]} no Telegram · @{community.telegramUsername}
          </p>
        </div>
      </header>
      <p className="max-w-2xl whitespace-pre-line">{community.description}</p>
      <ul className="flex flex-wrap gap-2 text-sm">
        {categories.map((category) => (
          <li key={category.slug}>
            <Link
              href={`/categoria/${category.slug}`}
              prefetch={false}
              className="block rounded-full bg-neutral-100 px-3 py-1.5 hover:bg-neutral-200"
            >
              {category.name}
            </Link>
          </li>
        ))}
      </ul>
      <div className="space-y-2">
        <a
          href={`https://t.me/${community.telegramUsername}`}
          rel="nofollow noopener noreferrer"
          target="_blank"
          className="inline-block rounded-lg bg-emerald-800 px-6 py-3 font-semibold text-white hover:bg-emerald-900"
        >
          Abrir {label} no Telegram
        </a>
        <p className="max-w-2xl text-sm text-neutral-600">
          O link leva ao Telegram. O MegaGrupos não administra este {label}; confira o conteúdo e
          não envie dinheiro nem dados pessoais a desconhecidos.
        </p>
        <p className="text-sm">
          <a href={report} className="text-neutral-700 underline">
            Denunciar ou pedir remoção
          </a>
        </p>
      </div>
      {related.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-xl font-bold">Veja também</h2>
          <CommunityGrid items={related} />
        </section>
      )}
    </article>
  );
}
