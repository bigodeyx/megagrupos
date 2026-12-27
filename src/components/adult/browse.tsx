import Link from "next/link";
import { notFound } from "next/navigation";
import { AdultGrid } from "@/components/adult/listing";
import { Pagination } from "@/components/pagination";
import { adultHref, adultList, ADULT_PAGE_SIZE, type AdultQuery } from "@/lib/adult/catalog";
import { ADULT_CATEGORIES } from "@/lib/adult/demo";

const chip = "block whitespace-nowrap rounded-full border px-4 py-2 text-sm font-medium";
const tone = (current: boolean) =>
  current
    ? "border-brand-600 bg-brand-600 text-white"
    : "border-line text-muted hover:border-brand-500 hover:text-brand-700 bg-white";

function Chips({
  label,
  items,
}: {
  label: string;
  items: { name: string; href: string; current: boolean }[];
}) {
  return (
    // Scrolls sideways on small screens instead of pushing the list down.
    <nav aria-label={label} className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <ul className="flex gap-2 pb-1 sm:flex-wrap">
        {items.map((item) => (
          <li key={item.name}>
            <Link
              href={item.href}
              prefetch={false}
              aria-current={item.current ? "page" : undefined}
              className={`${chip} ${tone(item.current)}`}
            >
              {item.name}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * Filters, list and pages of one address. `fixed` is what the path itself already says (a type or a
 * category); the rest comes from the query string.
 */
export async function AdultBrowse({
  path,
  query,
  fixed = {},
}: {
  path: string;
  query: AdultQuery;
  fixed?: Partial<Pick<AdultQuery, "type" | "category">>;
}) {
  const active = { ...query, ...fixed };
  const items = await adultList(active);
  const totalPages = Math.max(1, Math.ceil(items.length / ADULT_PAGE_SIZE));
  if (query.page > totalPages) notFound();
  const start = (query.page - 1) * ADULT_PAGE_SIZE;
  // A filter never carries the page number over, and never repeats what the path says.
  const href = (change: Partial<AdultQuery>) => {
    const next = { ...query, page: 1, ...change };
    if (fixed.type) delete next.type;
    if (fixed.category) delete next.category;
    return adultHref(path, next);
  };
  return (
    <div className="space-y-5">
      {!fixed.category && (
        <Chips
          label="Categorias"
          items={[
            { name: "Todas", href: href({ category: undefined }), current: !active.category },
            ...ADULT_CATEGORIES.filter((c) => !c.closed).map((c) => ({
              name: c.name,
              href: href({ category: c.slug }),
              current: active.category === c.slug,
            })),
          ]}
        />
      )}
      {!fixed.type && (
        <Chips
          label="Tipo"
          items={[
            { name: "Grupos e canais", href: href({ type: undefined }), current: !active.type },
            { name: "Só grupos", href: href({ type: "group" }), current: active.type === "group" },
            {
              name: "Só canais",
              href: href({ type: "channel" }),
              current: active.type === "channel",
            },
          ]}
        />
      )}
      <p className="text-muted text-sm">
        {items.length === 1 ? "1 registro" : `${items.length} registros`}
      </p>
      <AdultGrid items={items.slice(start, start + ADULT_PAGE_SIZE)} />
      <Pagination page={query.page} totalPages={totalPages} href={(page) => href({ page })} />
    </div>
  );
}
