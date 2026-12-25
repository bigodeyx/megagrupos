import Link from "next/link";
import { SearchForm } from "@/components/search-form";

export const metadata = { title: "Página não encontrada" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-xl space-y-5 px-4 py-20 text-center">
      <p className="text-brand-600 font-display text-6xl font-extrabold" aria-hidden="true">
        404
      </p>
      <h1 className="text-ink text-3xl font-extrabold tracking-tight">Página não encontrada</h1>
      <p className="text-muted">O endereço não existe ou a comunidade saiu do catálogo.</p>
      <SearchForm id="busca-404" />
      <p>
        <Link href="/" className="underline">
          Voltar ao início
        </Link>
      </p>
    </div>
  );
}
