import Link from "next/link";
import { confirmAge } from "@/app/adultos/actions";
import { Container } from "@/components/page-header";

/** Shown instead of the content: nothing of the section is in the page until access is granted. */
export function AgeGate({ path }: { path: string }) {
  return (
    <Container>
      <section className="border-line shadow-card mx-auto max-w-md space-y-4 rounded-3xl border bg-white p-8 text-center">
        <h1 className="text-ink text-2xl font-bold">Área para maiores de 18 anos</h1>
        <p className="text-muted">
          Esta área trata de temas adultos. Menores de 18 anos não podem acessar.
        </p>
        <form action={confirmAge}>
          <input type="hidden" name="next" value={path} />
          <input type="hidden" name="declared" value="18" />
          <button
            type="submit"
            className="bg-brand-600 hover:bg-brand-700 w-full rounded-2xl px-5 py-3 font-semibold text-white"
          >
            Tenho 18 anos ou mais
          </button>
        </form>
        <Link href="/" className="border-line block rounded-2xl border px-5 py-3 font-semibold">
          Sair
        </Link>
        <p className="text-muted text-xs">
          Autodeclaração provisória, usada só no desenvolvimento. Não é verificação de idade.
        </p>
        <p className="text-muted text-sm">
          Precisa retirar algo?{" "}
          <Link href="/adultos/denunciar" className="text-brand-700 underline">
            Denunciar sem entrar
          </Link>
        </p>
      </section>
    </Container>
  );
}
