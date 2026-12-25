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
  const link = "rounded-lg border border-neutral-300 px-4 py-2 hover:bg-neutral-100";
  return (
    <nav aria-label="Paginação" className="flex items-center justify-between gap-3 text-sm">
      {page > 1 ? (
        <Link href={href(page - 1)} prefetch={false} rel="prev" className={link}>
          Anterior
        </Link>
      ) : (
        <span />
      )}
      <span>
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
