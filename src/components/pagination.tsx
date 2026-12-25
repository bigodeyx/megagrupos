import Link from "next/link";

/** First, last and the neighbours of the current page; "0" marks a gap. */
export function pageWindow(page: number, totalPages: number): number[] {
  const wanted = [1, page - 1, page, page + 1, totalPages].filter((n) => n >= 1 && n <= totalPages);
  const pages = [...new Set(wanted)].sort((a, b) => a - b);
  return pages.flatMap((n, i) => (i > 0 && n - pages[i - 1]! > 1 ? [0, n] : [n]));
}

/** `href` builds the address of a page; page 1 is the listing itself. */
export function Pagination({
  page,
  totalPages,
  href,
}: {
  page: number;
  totalPages: number;
  href: (page: number) => string;
}) {
  if (totalPages <= 1) return null;
  const link =
    "border-line text-ink hover:border-brand-500 hover:text-brand-700 flex h-11 min-w-11 items-center justify-center rounded-full border bg-white px-4 font-semibold";
  return (
    <nav aria-label="Paginação" className="text-sm">
      <ul className="flex flex-wrap items-center justify-center gap-2">
        {page > 1 && (
          <li>
            <Link href={href(page - 1)} prefetch={false} rel="prev" className={link}>
              Anterior
            </Link>
          </li>
        )}
        {pageWindow(page, totalPages).map((n, index) => (
          <li key={n || `gap-${index}`}>
            {n === 0 ? (
              <span aria-hidden="true" className="text-muted px-1">
                …
              </span>
            ) : n === page ? (
              <span
                aria-current="page"
                className="bg-brand-600 flex h-11 min-w-11 items-center justify-center rounded-full px-4 font-semibold text-white"
              >
                {n}
              </span>
            ) : (
              <Link href={href(n)} prefetch={false} aria-label={`Página ${n}`} className={link}>
                {n}
              </Link>
            )}
          </li>
        ))}
        {page < totalPages && (
          <li>
            <Link href={href(page + 1)} prefetch={false} rel="next" className={link}>
              Próxima
            </Link>
          </li>
        )}
      </ul>
      <p className="text-muted mt-3 text-center">
        Página {page} de {totalPages}
      </p>
    </nav>
  );
}
