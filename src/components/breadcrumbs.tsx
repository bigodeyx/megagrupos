import Link from "next/link";
import { breadcrumbJsonLd } from "@/lib/seo";
import { JsonLd } from "./json-ld";

export function Breadcrumbs({ trail }: { trail: { name: string; path: string }[] }) {
  const all = [{ name: "Início", path: "/" }, ...trail];
  return (
    <nav aria-label="Trilha de navegação" className="text-muted text-sm">
      <ol className="flex flex-wrap gap-x-2">
        {all.map((item, index) => (
          <li key={item.path} className="flex min-w-0 gap-x-2">
            {index < all.length - 1 ? (
              <>
                <Link href={item.path} prefetch={false} className="hover:text-brand-700">
                  {item.name}
                </Link>
                <span aria-hidden="true" className="text-slate-400">
                  /
                </span>
              </>
            ) : (
              <span aria-current="page" className="text-ink font-medium break-words">
                {item.name}
              </span>
            )}
          </li>
        ))}
      </ol>
      <JsonLd data={breadcrumbJsonLd(all)} />
    </nav>
  );
}
