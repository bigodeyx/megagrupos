import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { requireAdultSection } from "@/lib/adult/gate";
import { leaveAdultSection } from "./actions";

export const dynamic = "force-dynamic";

// Never indexed, and no name, image or description of the section in shared previews.
export const metadata: Metadata = {
  title: "Área adulta (+18)",
  description: "Área restrita a maiores de 18 anos.",
  robots: { index: false, follow: false },
  other: { rating: "adult" },
};

const NAV = [
  ["/adultos", "Início +18"],
  ["/adultos/grupos", "Grupos"],
  ["/adultos/canais", "Canais"],
  ["/adultos/busca", "Buscar"],
  ["/adultos/regras", "Regras"],
  ["/adultos/denunciar", "Denunciar"],
] as const;

export default async function Layout({ children }: { children: ReactNode }) {
  await requireAdultSection();
  return (
    <>
      <p className="bg-amber-100 px-4 py-2 text-center text-sm font-semibold text-amber-950">
        Ambiente de desenvolvimento: todos os registros desta área são fictícios.
      </p>
      <div className="bg-ink text-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 sm:px-6">
          <span className="rounded-full border border-white/40 px-3 py-0.5 text-sm font-bold">
            +18
          </span>
          <nav aria-label="Área adulta">
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {NAV.map(([href, label]) => (
                <li key={href}>
                  <Link href={href} prefetch={false} className="hover:underline">
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <form action={leaveAdultSection} className="ml-auto">
            <button type="submit" className="text-sm font-semibold underline">
              Sair da área +18
            </button>
          </form>
        </div>
      </div>
      {children}
    </>
  );
}
