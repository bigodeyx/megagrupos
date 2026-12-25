import Link from "next/link";
import type { Category } from "@/lib/catalog";
import { Icon } from "./icons";

/** `heading` keeps the outline right on each page that uses the grid. */
export function CategoryGrid({
  categories,
  heading: Heading,
}: {
  categories: (Category & { total: number })[];
  heading: "h2" | "h3";
}) {
  return (
    <ul className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
      {categories.map((category) => (
        <li
          key={category.slug}
          className="group border-line shadow-card hover:border-brand-300 hover:shadow-lift relative flex items-center gap-3 rounded-2xl border bg-white p-3 transition duration-200 motion-safe:hover:-translate-y-0.5 sm:flex-col sm:items-start sm:p-4"
        >
          <span className="bg-brand-50 text-brand-600 group-hover:bg-brand-600 flex size-10 shrink-0 items-center justify-center rounded-xl transition group-hover:text-white sm:size-11">
            <Icon name={category.slug} className="size-5 sm:size-6" />
          </span>
          <div className="min-w-0">
            <Heading className="text-ink text-sm leading-snug font-semibold break-words sm:text-base">
              <Link
                href={`/categoria/${category.slug}`}
                prefetch={false}
                className="after:absolute after:inset-0 after:rounded-2xl"
              >
                {category.name}
              </Link>
            </Heading>
            {category.total > 0 && (
              <p className="text-brand-700 mt-0.5 text-xs font-semibold">
                {category.total === 1 ? "1 comunidade" : `${category.total} comunidades`}
              </p>
            )}
            <p className="text-muted mt-1 line-clamp-2 hidden text-xs leading-relaxed sm:[display:-webkit-box]">
              {category.description}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}
