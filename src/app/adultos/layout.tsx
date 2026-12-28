import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { hasAdultAccess, isAdultSectionOpen } from "@/lib/adult/gate";
import { SHOWING_DEMO } from "@/lib/adult/records";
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
  ["/adultos/grupos-18", "Grupos +18"],
  ["/adultos/links-grupos-18", "Links +18"],
  ["/adultos/canais", "Canais"],
  ["/adultos/busca", "Buscar"],
  ["/adultos/regras", "Regras"],
  ["/adultos/denunciar", "Denunciar"],
] as const;

export default async function Layout({ children }: { children: ReactNode }) {
  // Closed: only the entry page answers, without navigation; every other page is a 404.
  if (!(await isAdultSectionOpen())) return children;
  const entered = await hasAdultAccess();
  return (
    <>
      {SHOWING_DEMO && (
        <p className="bg-amber-100 px-4 py-2 text-center text-sm font-semibold text-amber-950">
          Ambiente de desenvolvimento: todos os registros desta área são fictícios.
        </p>
      )}
      <div className="bg-ink text-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 sm:px-6">
          <span className="rounded-full border border-white/40 px-3 py-0.5 text-sm font-bold">
            +18
          </span>
          {/* One row that scrolls on small screens, on its own line below the badge. */}
          <nav
            aria-label="Área adulta"
            className="order-last w-full overflow-x-auto sm:order-none sm:w-auto"
          >
            <ul className="flex gap-x-4 py-1 text-sm whitespace-nowrap">
              {NAV.map(([href, label]) => (
                <li key={href}>
                  <Link href={href} prefetch={false} className="hover:underline">
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          {entered && (
            <form action={leaveAdultSection} className="ml-auto">
              <button type="submit" className="text-sm font-semibold underline">
                Sair da área +18
              </button>
            </form>
          )}
        </div>
      </div>
      {children}
    </>
  );
}
