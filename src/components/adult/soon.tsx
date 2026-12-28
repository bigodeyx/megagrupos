import Link from "next/link";
import { MailLink } from "@/components/mail-link";
import { Container } from "@/components/page-header";

/** The entry page while the section is closed: no community, name, image or description. */
export function AdultSoon() {
  return (
    <Container>
      <section className="border-line shadow-card mx-auto max-w-md space-y-4 rounded-3xl border bg-white p-8 text-center">
        <h1 className="text-ink text-2xl font-bold">Área +18 em preparação</h1>
        <p className="text-muted">
          Restrita a maiores de 18 anos. Ainda não há conteúdo aqui: a área abre somente com
          verificação de idade.
        </p>
        <Link href="/" className="border-line block rounded-2xl border px-5 py-3 font-semibold">
          Voltar ao início
        </Link>
        <p className="text-muted text-sm">
          Para pedir remoção ou denunciar: <MailLink subject="Área +18: remoção ou denúncia" />
        </p>
      </section>
    </Container>
  );
}
