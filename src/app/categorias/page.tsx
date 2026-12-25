import Link from "next/link";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { getCatalog } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";

const description =
  "Navegue pelas categorias de grupos e canais do Telegram no MegaGrupos e encontre comunidades sobre o que interessa a você.";

export const metadata = pageMetadata({
  title: "Categorias de grupos e canais do Telegram",
  description,
  path: "/categorias",
});

export default async function Page() {
  const categories = await getCatalog().categories();
  return (
    <div className="space-y-6">
      <Breadcrumbs trail={[{ name: "Categorias", path: "/categorias" }]} />
      <div className="space-y-2">
        <h1 className="text-3xl font-bold tracking-tight">Categorias</h1>
        <p className="max-w-2xl text-neutral-700">{description}</p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {categories.map((category) => (
          <li
            key={category.slug}
            className="relative rounded-xl border border-neutral-200 p-4 hover:border-emerald-700"
          >
            <h2 className="font-semibold">
              <Link
                href={`/categoria/${category.slug}`}
                prefetch={false}
                className="after:absolute after:inset-0"
              >
                {category.name}
              </Link>
            </h2>
            <p className="text-sm text-neutral-700">{category.description}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
