import Link from "next/link";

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
    "border-line text-ink hover:border-brand-500 hover:text-brand-700 rounded-full border bg-white px-5 py-2.5 font-semibold";
  return (
    <nav aria-label="Paginação" className="flex items-center justify-between gap-3 text-sm">
      {page > 1 ? (
        <Link href={href(page - 1)} prefetch={false} rel="prev" className={link}>
          Anterior
        </Link>
      ) : (
        <span />
      )}
      <span className="text-muted">
        Página {page} de {totalPages}
      </span>
      {page < totalPages ? (
        <Link href={href(page + 1)} prefetch={false} rel="next" className={link}>
          Próxima
        </Link>
      ) : (
        <span />
      )}
    </nav>
  );
}
