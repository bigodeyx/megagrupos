import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { getSiteUrl, isIndexingEnabled, siteConfig } from "@/lib/site";

export const metadata: Metadata = {
  metadataBase: new URL(getSiteUrl()),
  title: { default: siteConfig.homeTitle, template: `%s | ${siteConfig.name}` },
  description: siteConfig.description,
  robots: isIndexingEnabled() ? { index: true, follow: true } : { index: false, follow: false },
  openGraph: {
    type: "website",
    siteName: siteConfig.name,
    locale: "pt_BR",
    title: siteConfig.homeTitle,
    description: siteConfig.description,
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang={siteConfig.locale}>
      <body className="bg-white text-neutral-900 antialiased">{children}</body>
    </html>
  );
}
