import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { getSiteUrl, isIndexingEnabled, siteConfig } from "@/lib/site";

export const metadata: Metadata = {
  metadataBase: new URL(getSiteUrl()),
  title: { default: siteConfig.homeTitle, template: `%s | ${siteConfig.name}` },
  description: siteConfig.description,
  robots: isIndexingEnabled() ? { index: true, follow: true } : { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#065f46" };

// Static pages are cached for one hour, so that a new deployment reaches visitors soon even behind
// the host's CDN.
export const revalidate = 3600;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang={siteConfig.locale}>
      <body className="flex min-h-screen flex-col bg-white text-neutral-900 antialiased">
        <SiteHeader />
        <main id="conteudo" className="mx-auto w-full max-w-5xl flex-1 px-4 py-8">
          {children}
        </main>
        <SiteFooter />
      </body>
    </html>
  );
}
