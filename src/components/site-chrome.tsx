import Link from "next/link";
import { siteConfig } from "@/lib/site";

const NAV = [
  ["/grupos", "Grupos"],
  ["/canais", "Canais"],
  ["/categorias", "Categorias"],
  ["/busca", "Buscar"],
] as const;

export function SiteHeader() {
  return (
    <header className="border-b border-neutral-200">
      <a
        href="#conteudo"
        className="sr-only focus:not-sr-only focus:absolute focus:bg-white focus:p-3"
      >
        Pular para o conteúdo
      </a>
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
        <Link href="/" className="text-lg font-bold tracking-tight text-emerald-900">
          {siteConfig.name}
        </Link>
        <nav aria-label="Principal">
          <ul className="flex gap-1 text-sm font-medium">
            {NAV.map(([href, label]) => (
              <li key={href}>
                <Link
                  href={href}
                  prefetch={false}
                  className="block rounded-md px-2.5 py-2 text-neutral-700 hover:bg-neutral-100"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </header>
  );
}

const FOOTER = [
  ["/sobre", "Sobre"],
  ["/adicionar", "Adicionar grupo ou canal"],
  ["/contato", "Contato"],
  ["/termos", "Termos de uso"],
  ["/politica-de-privacidade", "Política de privacidade"],
] as const;

export function SiteFooter() {
  return (
    <footer className="border-t border-neutral-200 bg-neutral-50">
      <div className="mx-auto max-w-5xl px-4 py-8 text-sm text-neutral-700">
        <nav aria-label="Institucional">
          <ul className="flex flex-wrap gap-x-5 gap-y-2">
            {FOOTER.map(([href, label]) => (
              <li key={href}>
                <Link href={href} prefetch={false} className="inline-block py-1 hover:underline">
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <p className="mt-4 max-w-2xl">
          {siteConfig.name} é um diretório independente, sem vínculo com o Telegram. O conteúdo dos
          grupos e canais é de responsabilidade de quem os administra.
        </p>
      </div>
    </footer>
  );
}
