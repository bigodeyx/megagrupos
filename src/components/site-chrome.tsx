import Link from "next/link";
import { isAdultSectionEnabled } from "@/lib/adult/config";
import { siteConfig } from "@/lib/site";
import { Icon } from "./icons";
import { Logo } from "./logo";

const NAV = [
  ["/grupos", "Grupos", "group"],
  ["/canais", "Canais", "channel"],
  ["/categorias", "Categorias", "other"],
  ["/busca", "Buscar", "search"],
] as const;

export function SiteHeader() {
  return (
    <header className="border-line sticky top-0 z-10 border-b bg-white/90 backdrop-blur">
      <a
        href="#conteudo"
        className="sr-only focus:not-sr-only focus:absolute focus:z-20 focus:bg-white focus:p-3"
      >
        Pular para o conteúdo
      </a>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-8 px-4 sm:px-6">
        <Link
          href="/"
          className="rounded-lg py-3"
          aria-label={`${siteConfig.name}, página inicial`}
        >
          <Logo />
        </Link>
        <Link
          href="/adicionar"
          prefetch={false}
          className="bg-brand-600 hover:bg-brand-700 order-2 flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-semibold text-white md:order-3"
        >
          <Icon name="plus" className="size-4" />
          Adicionar
        </Link>
        <nav aria-label="Principal" className="order-3 w-full md:order-2 md:ml-auto md:w-auto">
          <ul className="-mx-1 grid grid-cols-4 gap-1 pb-2 text-sm font-medium md:flex md:pb-0">
            {NAV.map(([href, label, icon]) => (
              <li key={href}>
                <Link
                  href={href}
                  prefetch={false}
                  className="text-muted hover:bg-brand-50 hover:text-brand-700 flex flex-col items-center gap-0.5 rounded-xl px-2 py-1.5 text-xs md:flex-row md:gap-2 md:rounded-full md:px-3.5 md:py-2 md:text-sm"
                >
                  <Icon name={icon} className="size-5 md:size-4" />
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
  [
    "Explorar",
    [
      ["/grupos", "Grupos do Telegram"],
      ["/canais", "Canais do Telegram"],
      ["/categorias", "Todas as categorias"],
      ["/busca", "Busca"],
    ],
  ],
  [
    "MegaGrupos",
    [
      ["/sobre", "Sobre"],
      ["/adicionar", "Adicionar grupo ou canal"],
      ["/contato", "Contato"],
    ],
  ],
  [
    "Legal",
    [
      ["/termos", "Termos de uso"],
      ["/politica-de-privacidade", "Política de privacidade"],
    ],
  ],
] as const;

export function SiteFooter() {
  // One neutral entry, and only where the section is switched on.
  const adultEntry = isAdultSectionEnabled();
  return (
    <footer className="bg-ink mt-16 text-sm text-slate-300">
      <div className="mx-auto grid max-w-6xl grid-cols-2 gap-x-6 gap-y-8 px-4 py-12 sm:grid-cols-3 sm:px-6 lg:grid-cols-[2fr_1fr_1fr_1fr]">
        <div className="col-span-2 space-y-4 sm:col-span-3 lg:col-span-1">
          <Logo inverted />
          <p className="max-w-xs leading-relaxed">
            Diretório independente de grupos e canais públicos do Telegram, feito para o Brasil.
          </p>
        </div>
        {FOOTER.map(([title, links]) => (
          <nav key={title} aria-label={title}>
            <h2 className="font-semibold text-white">{title}</h2>
            <ul className="mt-3 space-y-1">
              {[
                ...links,
                ...(adultEntry && title === "Explorar" ? [["/adultos", "Área +18"] as const] : []),
              ].map(([href, label]) => (
                <li key={href}>
                  <Link href={href} prefetch={false} className="inline-block py-1 hover:text-white">
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="border-t border-white/10">
        <p className="mx-auto max-w-6xl px-4 py-6 text-xs text-slate-400 sm:px-6">
          {siteConfig.name} é independente e não tem vínculo com o Telegram. O conteúdo dos grupos e
          canais é de responsabilidade de quem os administra.
        </p>
      </div>
    </footer>
  );
}
