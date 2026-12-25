import { MailLink } from "@/components/mail-link";
import { TextPage } from "@/components/text-page";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Contato",
  description:
    "Fale com o MegaGrupos para sugerir, corrigir, denunciar ou pedir a remoção de um grupo ou canal.",
  path: "/contato",
});

export default function Page() {
  return (
    <TextPage title="Contato" path="/contato">
      <p>
        Escreva para <MailLink />.
      </p>
      <ul>
        <li>Sugestão de grupo ou canal</li>
        <li>Correção de informações</li>
        <li>Denúncia ou pedido de remoção (informe o endereço da página no MegaGrupos)</li>
        <li>Assuntos de privacidade e dados pessoais</li>
      </ul>
    </TextPage>
  );
}
