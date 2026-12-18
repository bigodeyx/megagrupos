import type { Metadata } from "next";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: { url: "/" },
};

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-6 py-16">
      <p className="text-sm font-semibold tracking-wide text-emerald-800">MegaGrupos</p>
      <h1 className="text-4xl font-bold tracking-tight">Grupos e canais do Telegram</h1>
      <p className="text-lg text-neutral-700">
        Estamos construindo um buscador independente de grupos e canais públicos do Telegram para o
        Brasil. O catálogo ainda não está disponível.
      </p>
    </main>
  );
}
