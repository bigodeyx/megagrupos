import Link from "next/link";
import { breadcrumbJsonLd } from "@/lib/seo";
import { JsonLd } from "./json-ld";

export function Breadcrumbs({ trail }: { trail: { name: string; path: string }[] }) {
  const all = [{ name: "Início", path: "/" }, ...trail];
  return (
    <nav aria-label="Trilha de navegação" className="text-sm text-neutral-600">
      <ol className="flex flex-wrap gap-x-2">
        {all.map((item, index) => (
          <li key={item.path} className="flex gap-x-2">
            {index < all.length - 1 ? (
              <>
                <Link href={item.path} prefetch={false} className="hover:underline">
                  {item.name}
                </Link>
                <span aria-hidden="true">/</span>
              </>
            ) : (
              <span aria-current="page">{item.name}</span>
            )}
          </li>
        ))}
      </ol>
      <JsonLd data={breadcrumbJsonLd(all)} />
    </nav>
  );
}
