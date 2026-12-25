import Link from "next/link";
import { SearchForm } from "@/components/search-form";

export const metadata = { title: "Página não encontrada" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-xl space-y-4 py-12 text-center">
      <h1 className="text-3xl font-bold tracking-tight">Página não encontrada</h1>
      <p className="text-neutral-700">O endereço não existe ou a comunidade saiu do catálogo.</p>
      <SearchForm id="busca-404" />
      <p>
        <Link href="/" className="underline">
          Voltar ao início
        </Link>
      </p>
    </div>
  );
}
