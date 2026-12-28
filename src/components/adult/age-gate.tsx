import Link from "next/link";
import { confirmAge, verifyAge } from "@/app/adultos/actions";
import { Container } from "@/components/page-header";
import { ageProvider } from "@/lib/adult/age";

/** Shown instead of the content: nothing of the section is in the page until access is granted. */
export function AgeGate({
  path,
  title = "Área para maiores de 18 anos",
  intro = "Esta área trata de temas adultos. Menores de 18 anos não podem acessar.",
}: {
  path: string;
  title?: string;
  intro?: string;
}) {
  const declared = ageProvider().assurance === "declared";
  return (
    <Container>
      <section className="border-line shadow-card mx-auto max-w-md space-y-4 rounded-3xl border bg-white p-8 text-center">
        <h1 className="text-ink text-2xl font-bold">{title}</h1>
        <p className="text-muted">{intro}</p>
        <form action={declared ? confirmAge : verifyAge}>
          <input type="hidden" name="next" value={path} />
          {declared && <input type="hidden" name="declared" value="18" />}
          <button
            type="submit"
            className="bg-brand-600 hover:bg-brand-700 w-full rounded-2xl px-5 py-3 font-semibold text-white"
          >
            {declared ? "Tenho 18 anos ou mais" : "Verificar minha idade"}
          </button>
        </form>
        <Link href="/" className="border-line block rounded-2xl border px-5 py-3 font-semibold">
          Não tenho 18 anos
        </Link>
        <p className="text-muted text-xs">
          {declared
            ? "Autodeclaração provisória, usada só no desenvolvimento. Não é verificação de idade."
            : "A verificação é feita pela Didit, fora deste site, com selfie ou documento. Guardamos só o resultado, por uma hora, e pedimos a exclusão das imagens. Se não passar, tente de novo ou saia."}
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
